import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import type {
  KillResult,
  ManagerEvent,
  ProcessInfo,
  ResolveProcessResult,
  WaitOutcome,
  WaitUntil,
} from "./constants";
import { isProcessAlive, isProcessGroupAlive, killProcessGroup } from "./utils";
import { spawnCommand } from "./utils/command-executor";
import { ProcessLog, readTail } from "./utils/log-files";

interface ManagedProcess extends ProcessInfo {
  lastSignalSent: NodeJS.Signals | null;
  triggerAgentTurnOnEnd: boolean;
  completionSummaryFile?: string;
  activeWaits: number;
  retired: boolean;
  leaderExited: boolean;
  leaderClosed: boolean;
  leaderExitCode: number | null;
  leaderExitSignal: NodeJS.Signals | null;
  logError: boolean;
  endWaiters: Set<() => void>;
  outputWaiters: Set<(chunk: string) => void>;
}

type WaitEvent = "exited" | "timeout" | "cancelled" | { line: string };

const MAX_LIVE_PROCESSES = 16;
const MAX_RETAINED_PROCESSES = 32;
export class ProcessManager {
  private processes: Map<string, ManagedProcess> = new Map();
  private counter = 0;
  private logDir: string | null = null;
  private events = new EventEmitter();
  private watcher: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  private cleanupAbortController = new AbortController();
  private killOperations = new Map<string, Promise<KillResult>>();
  constructor(private readonly options: { killGraceMs?: number } = {}) {}

  private ensureLogDir(): string {
    if (this.disposed) {
      throw new Error("Process manager has been disposed");
    }
    this.logDir ??= mkdtempSync(join(tmpdir(), "pi-processes-"));
    return this.logDir;
  }

  onEvent(listener: (event: ManagerEvent) => void): () => void {
    if (this.disposed) return () => {};
    this.events.on("event", listener);
    return () => this.events.off("event", listener);
  }

  private emit(event: ManagerEvent): void {
    if (this.disposed) return;
    for (const listener of this.events.listeners("event")) {
      try {
        (listener as (event: ManagerEvent) => void)(event);
      } catch {
        // One UI/integration listener must not corrupt process state or prevent
        // other listeners from observing the event.
      }
    }
  }

  private startWatcher(): void {
    if (this.watcher || this.disposed) return;
    // A shell may exit before descendants that closed their inherited pipes.
    this.watcher = setInterval(() => {
      for (const managed of this.processes.values())
        this.finalizeIfGroupEnded(managed);
    }, 5000);
  }

  private isManagedGroupAlive(managed: ManagedProcess): boolean {
    // Once Node has reaped the original leader, a live process with the same
    // numeric PID proves that the old PGID was released and reused. Never
    // signal that unrelated replacement group.
    if (managed.leaderExited && isProcessAlive(managed.pid)) return false;
    return isProcessGroupAlive(managed.pid);
  }

  private finalizeIfGroupEnded(managed: ManagedProcess): void {
    if (
      managed.status !== "running" ||
      !managed.leaderClosed ||
      this.isManagedGroupAlive(managed)
    )
      return;
    const killed = Boolean(managed.lastSignalSent || managed.leaderExitSignal);
    managed.endTime = Date.now();
    managed.exitCode = killed ? null : managed.leaderExitCode;
    managed.success = !killed && managed.leaderExitCode === 0;
    managed.status = killed ? "killed" : "exited";
    const triggerAgentTurn =
      managed.triggerAgentTurnOnEnd && managed.activeWaits === 0;
    // Capture the report before UI listeners can clear the finished record.
    const event: ManagerEvent = {
      type: "process_ended",
      info: this.toProcessInfo(managed),
      triggerAgentTurn,
      recentOutput: triggerAgentTurn
        ? (this.tail(managed, 20)?.lines ?? null)
        : null,
      completionSummaryFile: managed.completionSummaryFile,
    };
    for (const waiter of managed.endWaiters) waiter();
    if (![...this.processes.values()].some((p) => p.status === "running"))
      this.stopWatcher();
    this.emit({ type: "processes_changed" });
    this.emit(event);
  }

  private retire(managed: ManagedProcess): void {
    this.processes.delete(managed.id);
    managed.retired = true;
    if (managed.activeWaits === 0) removeLog(managed.logFile);
  }

  start(
    name: string,
    command: string,
    cwd: string,
    completionSummaryFile?: string,
    env?: NodeJS.ProcessEnv,
  ): ProcessInfo {
    if (/^proc_\d+$/i.test(name.trim())) {
      throw new Error(
        'Names matching proc_<digits> (ignoring case and surrounding spaces) are reserved for process IDs; choose a friendly name such as "backend-dev".',
      );
    }
    const live = [...this.processes.values()].filter(
      (process) => process.status === "running",
    );
    if (live.length >= MAX_LIVE_PROCESSES) {
      throw new Error(
        `Live process limit reached (${MAX_LIVE_PROCESSES}); stop a process before starting another`,
      );
    }
    // Two live processes with one name make every later lookup by name
    // ambiguous, so the agent would lose the handle it just chose.
    const nameClash = live.find(
      (process) => process.name.toLowerCase() === name.toLowerCase(),
    );
    if (nameClash) {
      throw new Error(
        `A live process is already named "${name}" (${nameClash.id}); stop it first or choose a different name`,
      );
    }

    // Map iteration is insertion order. The live limit guarantees a finished
    // candidate at capacity. Retire it only after the new spawn succeeds.
    const oldestFinished =
      this.processes.size >= MAX_RETAINED_PROCESSES
        ? [...this.processes.values()].find((p) => p.status !== "running")
        : undefined;

    const id = `proc_${++this.counter}`;
    const logDir = this.ensureLogDir();
    const log = new ProcessLog(join(logDir, `${id}.log`));
    let child: ReturnType<typeof spawnCommand>;
    try {
      child = spawnCommand(command, cwd, env);
      if (!child.pid) {
        child.on("error", () => {}); // Node reports spawn failure asynchronously too.
        throw new Error("Failed to spawn process: no process ID was assigned");
      }
    } catch (error) {
      removeLog(log.path);
      throw error;
    }

    const managed: ManagedProcess = {
      id,
      name,
      pid: child.pid,
      command,
      cwd,
      startTime: Date.now(),
      endTime: null,
      status: "running",
      exitCode: null,
      success: null,
      logFile: log.path,
      lastSignalSent: null,
      triggerAgentTurnOnEnd: true,
      completionSummaryFile,
      activeWaits: 0,
      retired: false,
      leaderExited: false,
      leaderClosed: false,
      leaderExitCode: null,
      leaderExitSignal: null,
      logError: false,
      endWaiters: new Set(),
      outputWaiters: new Set(),
    };

    const append = (text: string) => {
      if (this.disposed || !text) return;
      try {
        if (!managed.logError) log.append(text);
      } catch {
        managed.logError = true;
      }
      for (const waiter of managed.outputWaiters) waiter(text);
    };
    for (const stream of [child.stdout, child.stderr]) {
      const decoder = new StringDecoder("utf8");
      stream?.on("data", (data: Buffer) => append(decoder.write(data)));
      stream?.on("end", () => append(decoder.end()));
    }
    child.on("error", (error) => {
      append(`Process error: ${error.message}\n`);
      managed.leaderExitCode = -1;
    });
    child.on("exit", () => {
      managed.leaderExited = true;
    });
    child.on("close", (code, signal) => {
      if (this.disposed) return;
      managed.leaderClosed = true;
      managed.leaderExited = true;
      managed.leaderExitCode = code ?? managed.leaderExitCode;
      managed.leaderExitSignal = signal;
      this.finalizeIfGroupEnded(managed);
    });
    child.unref();
    if (oldestFinished) this.retire(oldestFinished);
    this.processes.set(id, managed);
    this.emit({ type: "process_started", info: this.toProcessInfo(managed) });
    this.startWatcher();

    return this.toProcessInfo(managed);
  }

  list(): ProcessInfo[] {
    return Array.from(this.processes.values())
      .map((p) => this.toProcessInfo(p))
      .reverse();
  }

  get(id: string): ProcessInfo | null {
    const managed = this.processes.get(id);
    return managed ? this.toProcessInfo(managed) : null;
  }

  resolve(query: string): ResolveProcessResult {
    const byId = this.processes.get(query);
    if (byId) {
      return { ok: true, info: this.toProcessInfo(byId) };
    }

    const queryLower = query.toLowerCase();
    const matches = Array.from(this.processes.values())
      .filter((managed) => managed.name.toLowerCase() === queryLower)
      .map((managed) => this.toProcessInfo(managed));

    if (matches.length === 1) {
      return { ok: true, info: matches[0] };
    }

    if (matches.length > 1) {
      return { ok: false, reason: "ambiguous", matches };
    }

    return { ok: false, reason: "not_found" };
  }

  getOutput(id: string) {
    const managed = this.processes.get(id);
    return managed ? this.tail(managed) : null;
  }

  private tail(managed: ManagedProcess, count?: number) {
    if (managed.logError) return null;
    try {
      return readTail(managed.logFile, count);
    } catch {
      return null;
    }
  }

  async waitFor(
    id: string,
    opts: {
      until: WaitUntil;
      pattern?: string;
      timeoutMs: number;
      abortSignal?: AbortSignal;
    },
  ): Promise<WaitOutcome | null> {
    const managed = this.processes.get(id);
    if (!managed) return null;
    const signal = opts.abortSignal
      ? AbortSignal.any([opts.abortSignal, this.cleanupAbortController.signal])
      : this.cleanupAbortController.signal;
    managed.activeWaits++;
    try {
      const inspect =
        opts.until === "output" ? outputMatcher(opts.pattern ?? "") : undefined;
      // The snapshot and subscription are synchronous, just like append: a
      // child data event cannot land between this scan and installing the waiter.
      let line: string | undefined;
      if (inspect && !signal.aborted) {
        if (managed.logError) return null;
        try {
          line = inspect(readFileSync(managed.logFile, "utf8"));
        } catch {
          return null;
        }
      }
      const event =
        line !== undefined
          ? { line }
          : await this.awaitEvent(managed, opts.timeoutMs, signal, inspect);
      const info = this.toProcessInfo(managed);
      if (event === "cancelled") return { reason: event, info };
      const report = {
        info,
        recentOutput: this.tail(managed, 20)?.lines ?? null,
        completionSummaryFile: managed.completionSummaryFile,
      };
      return typeof event === "object"
        ? { reason: "matched", ...event, ...report }
        : { reason: event, ...report };
    } finally {
      managed.activeWaits--;
      if (managed.retired && !managed.activeWaits) removeLog(managed.logFile);
    }
  }

  private awaitEvent(
    managed: ManagedProcess,
    ms: number,
    signal: AbortSignal,
    inspect?: (chunk: string) => string | undefined,
  ): Promise<WaitEvent> {
    if (signal.aborted) return Promise.resolve("cancelled");
    if (managed.status !== "running") return Promise.resolve("exited");
    return new Promise((resolve) => {
      const finish = (reason: WaitEvent) => {
        clearTimeout(timer);
        managed.endWaiters.delete(end);
        managed.outputWaiters.delete(output);
        signal.removeEventListener("abort", abort);
        resolve(reason);
      };
      const end = () => finish("exited");
      const abort = () => finish("cancelled");
      const output = (chunk: string) => {
        const line = inspect?.(chunk);
        if (line !== undefined) finish({ line });
      };
      const timer = setTimeout(() => finish("timeout"), ms);
      managed.endWaiters.add(end);
      if (inspect) managed.outputWaiters.add(output);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  async kill(id: string, notifyOnEnd = false): Promise<KillResult> {
    const managed = this.processes.get(id);
    if (!managed) return { ok: false, reason: "not_found" };
    if (managed.status !== "running")
      return { ok: true, info: this.toProcessInfo(managed) };
    const pending = this.killOperations.get(id);
    if (pending) return pending;
    const operation = this.stopGroup(managed, notifyOnEnd);
    this.killOperations.set(id, operation);
    try {
      return await operation;
    } finally {
      this.killOperations.delete(id);
    }
  }

  private async stopGroup(
    managed: ManagedProcess,
    notifyOnEnd: boolean,
  ): Promise<KillResult> {
    managed.triggerAgentTurnOnEnd = notifyOnEnd;
    const shutdown = this.cleanupAbortController.signal;
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      if (shutdown.aborted) return { ok: false, reason: "cancelled" };
      if (this.isManagedGroupAlive(managed)) {
        try {
          killProcessGroup(managed.pid, signal);
          managed.lastSignalSent = signal;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            managed.triggerAgentTurnOnEnd = true;
            return { ok: false, reason: "error" };
          }
        }
      }
      this.finalizeIfGroupEnded(managed);
      await this.awaitEvent(
        managed,
        signal === "SIGTERM" ? (this.options.killGraceMs ?? 5000) : 1000,
        shutdown,
      );
      if (shutdown.aborted) return { ok: false, reason: "cancelled" };
      this.finalizeIfGroupEnded(managed);
      if (managed.status !== "running")
        return { ok: true, info: this.toProcessInfo(managed) };
    }
    return { ok: false, reason: "timeout" };
  }

  clearFinished(): number {
    let cleared = 0;
    for (const managed of this.processes.values()) {
      if (managed.status === "running") {
        continue;
      }

      this.retire(managed);
      cleared++;
    }

    if (cleared > 0) {
      this.emit({ type: "processes_changed" });
    }

    return cleared;
  }

  private shutdownKillAll(): void {
    for (const p of this.processes.values()) {
      if (p.status !== "running") continue;
      if (!this.isManagedGroupAlive(p)) continue;
      try {
        killProcessGroup(p.pid, "SIGKILL");
      } catch {
        // Ignore - process may already be dead
      }
    }
  }

  private stopWatcher(): void {
    if (this.watcher) {
      clearInterval(this.watcher);
      this.watcher = null;
    }
  }

  cleanup(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cleanupAbortController.abort();
    this.stopWatcher();
    this.events.removeAllListeners("event");
    this.shutdownKillAll();

    if (this.logDir) {
      try {
        rmSync(this.logDir, { recursive: true, force: true });
      } catch {
        // Ignore
      }
      this.logDir = null;
    }
  }

  private toProcessInfo(managed: ManagedProcess): ProcessInfo {
    return {
      id: managed.id,
      name: managed.name,
      pid: managed.pid,
      command: managed.command,
      cwd: managed.cwd,
      startTime: managed.startTime,
      endTime: managed.endTime,
      status: managed.status,
      exitCode: managed.exitCode,
      success: managed.success,
      logFile: managed.logFile,
    };
  }
}

/** Match literal text across chunk boundaries without buffering an unbounded line. */
function outputMatcher(pattern: string) {
  const literal = new RegExp(
    pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    "iu",
  );
  let suffix = "";
  return (chunk: string) => {
    const text = suffix + chunk;
    const hit = literal.exec(text);
    if (hit) {
      const start = text.lastIndexOf("\n", hit.index - 1) + 1;
      const end = text.indexOf("\n", hit.index + hit[0].length);
      return text.slice(start, end === -1 ? undefined : end);
    }
    suffix = text.slice(-Math.max(512, pattern.length));
    return undefined;
  };
}

function removeLog(path: string) {
  try {
    rmSync(path, { force: true });
  } catch {
    /* Retry with the directory at shutdown. */
  }
}
