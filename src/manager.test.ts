import { EventEmitter } from "node:events";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  spawnCommand: vi.fn(),
  isProcessAlive: vi.fn(),
  isProcessGroupAlive: vi.fn(),
  killProcessGroup: vi.fn(),
}));

vi.mock("./utils/command-executor", () => ({
  spawnCommand: mocks.spawnCommand,
}));

vi.mock("./utils", () => ({
  isProcessAlive: mocks.isProcessAlive,
  isProcessGroupAlive: mocks.isProcessGroupAlive,
  killProcessGroup: mocks.killProcessGroup,
}));

import type { ManagerEvent, ProcessInfo } from "./constants";
import { ProcessManager } from "./manager";

class FakeChildProcess extends EventEmitter {
  pid: number | undefined;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  unref = vi.fn();

  constructor(pid?: number) {
    super();
    this.pid = pid;
  }
}

describe("ProcessManager", () => {
  let manager: ProcessManager;
  let nextPid: number;
  let children: FakeChildProcess[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    nextPid = 1000;
    children = [];
    mocks.spawnCommand.mockImplementation(() => {
      const child = new FakeChildProcess(nextPid++);
      children.push(child);
      return child;
    });
    mocks.isProcessAlive.mockReturnValue(false);
    mocks.isProcessGroupAlive.mockReturnValue(false);
    manager = new ProcessManager();
  });

  afterEach(() => {
    manager.cleanup();
    vi.useRealTimers();
  });

  it("does not let listener failures corrupt process lifecycle", () => {
    const laterListener = vi.fn();
    manager.onEvent(() => {
      throw new Error("broken UI listener");
    });
    manager.onEvent(laterListener);

    const proc = manager.start("server", "pnpm dev", process.cwd());

    expect(proc.status).toBe("running");
    expect(manager.get(proc.id)?.status).toBe("running");
    expect(laterListener).toHaveBeenCalledWith(
      expect.objectContaining({ type: "process_started" }),
    );
    expect(vi.getTimerCount()).toBe(1);
  });

  it("handles PID-less spawn failures without an unhandled child error", () => {
    const child = new FakeChildProcess();
    mocks.spawnCommand.mockImplementationOnce(() => {
      children.push(child);
      return child;
    });
    const listener = vi.fn();
    manager.onEvent(listener);

    expect(() => manager.start("server", "pnpm dev", process.cwd())).toThrow(
      "no process ID was assigned",
    );
    expect(manager.list()).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
    const logDir = (manager as unknown as { logDir: string }).logDir;
    expect(readdirSync(logDir)).toEqual([]);
    expect(() => child.emit("error", new Error("spawn ENOENT"))).not.toThrow();
    expect(() => child.emit("close", null, null)).not.toThrow();
    expect(readdirSync(logDir)).toEqual([]);
    expect(manager.list()).toEqual([]);
  });

  it("removes log files after synchronous spawn failures", () => {
    mocks.spawnCommand.mockImplementationOnce(() => {
      throw new Error("shell resolution failed");
    });

    expect(() => manager.start("server", "pnpm dev", process.cwd())).toThrow(
      "shell resolution failed",
    );

    const logDir = (manager as unknown as { logDir: string }).logDir;
    expect(readdirSync(logDir)).toEqual([]);
    expect(manager.list()).toEqual([]);
  });

  it("bounds concurrently live processes", () => {
    for (let index = 0; index < 16; index++) {
      manager.start(`process-${index}`, "sleep 60", process.cwd());
    }

    expect(() =>
      manager.start("one-too-many", "sleep 60", process.cwd()),
    ).toThrow("Live process limit reached (16)");
    expect(children).toHaveLength(16);
  });

  it("evicts the oldest finished record when a start reaches the retained limit", async () => {
    const live = manager.start("live", "sleep 60", process.cwd());
    const oldestFinished = manager.start(
      "oldest-finished",
      "true",
      process.cwd(),
    );
    const laterFinished = manager.start(
      "later-finished",
      "true",
      process.cwd(),
    );

    children[2].emit("close", 0, null);

    await vi.advanceTimersByTimeAsync(10);
    children[1].emit("close", 0, null);

    for (let index = 3; index < 32; index++) {
      manager.start(`process-${index}`, "true", process.cwd());
      children[index].emit("close", 0, null);
    }

    const evictedLogs = oldestFinished.logFile;
    expect(existsSync(evictedLogs)).toBe(true);
    const replacement = manager.start("replacement", "true", process.cwd());

    expect(manager.list()).toHaveLength(32);
    expect(manager.get(live.id)?.status).toBe("running");
    expect(manager.get(oldestFinished.id)).toBeNull();
    expect(manager.get(laterFinished.id)?.status).toBe("exited");
    expect(manager.get(replacement.id)?.status).toBe("running");
    expect(!existsSync(evictedLogs)).toBe(true);
    expect(children).toHaveLength(33);
  });

  it("preserves retained records and logs when a start fails at capacity", async () => {
    for (let index = 0; index < 32; index++) {
      manager.start(`process-${index}`, "true", process.cwd());
      children[index].emit("close", 0, null);
    }

    const before = manager.list();
    const logDir = dirname(before[0].logFile);
    const filesBefore = readdirSync(logDir).sort();
    mocks.spawnCommand.mockImplementationOnce(() => {
      throw new Error("shell resolution failed");
    });

    expect(() => manager.start("failed", "true", process.cwd())).toThrow(
      "shell resolution failed",
    );

    const pidless = new FakeChildProcess();
    mocks.spawnCommand.mockImplementationOnce(() => {
      children.push(pidless);
      return pidless;
    });
    expect(() => manager.start("pidless", "true", process.cwd())).toThrow(
      "no process ID was assigned",
    );

    expect(manager.list()).toEqual(before);
    expect(readdirSync(logDir).sort()).toEqual(filesBefore);
  });

  it("clears every finished record and its logs without removing live records", async () => {
    const live = manager.start("live", "sleep 60", process.cwd());
    const finished = manager.start("finished", "true", process.cwd());
    children[1].emit("close", 0, null);

    const finishedLogs = finished.logFile;
    const changed = vi.fn();
    manager.onEvent((event) => {
      if (event.type === "processes_changed") changed();
    });

    expect(manager.clearFinished()).toBe(1);

    expect(manager.get(live.id)?.status).toBe("running");
    expect(manager.get(finished.id)).toBeNull();
    expect(changed).toHaveBeenCalledOnce();
    expect(!existsSync(finishedLogs)).toBe(true);
  });

  it("uses private, independent log directories", () => {
    const otherManager = new ProcessManager();

    try {
      const first = manager.start("server", "pnpm dev", process.cwd());
      const second = otherManager.start(
        "tests",
        "pnpm test --watch",
        process.cwd(),
      );
      const firstDir = dirname(first.logFile);
      const secondDir = dirname(second.logFile);

      expect(firstDir).not.toBe(secondDir);
      expect(statSync(firstDir).mode & 0o077).toBe(0);
      expect(statSync(first.logFile).mode & 0o177).toBe(0);

      manager.cleanup();
      expect(existsSync(firstDir)).toBe(false);
      expect(existsSync(second.logFile)).toBe(true);
    } finally {
      otherManager.cleanup();
    }
  });

  it("reports missing log files instead of treating them as empty", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    rmSync(proc.logFile);

    expect(await manager.getOutput(proc.id)).toBeNull();
  });

  it("keeps tracking descendants after the shell leader closes", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    const ended = vi.fn();
    manager.onEvent((event) => {
      if (event.type === "process_ended") ended(event.info);
    });
    mocks.isProcessGroupAlive.mockReturnValue(true);

    children[0].emit("close", 0, null);

    expect(manager.get(proc.id)).toMatchObject({
      status: "running",
      endTime: null,
    });
    expect(ended).not.toHaveBeenCalled();

    mocks.isProcessGroupAlive.mockReturnValue(false);
    vi.advanceTimersByTime(5000);

    expect(manager.get(proc.id)).toMatchObject({
      status: "exited",
      exitCode: 0,
      success: true,
    });
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("never signals a process group whose leader PID was reused", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    mocks.isProcessGroupAlive.mockReturnValue(true);
    children[0].emit("close", 0, null);
    mocks.isProcessAlive.mockReturnValue(true);

    const result = await manager.kill(proc.id);

    expect(result).toMatchObject({ ok: true, info: { status: "exited" } });
    expect(mocks.killProcessGroup).not.toHaveBeenCalled();
  });

  it("kills surviving descendants during cleanup", () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    mocks.isProcessGroupAlive.mockReturnValue(true);
    children[0].emit("close", 0, null);

    manager.cleanup();

    expect(mocks.killProcessGroup).toHaveBeenCalledWith(proc.pid, "SIGKILL");
  });

  it("waits for child close before finalizing a dead process group", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    const ended = vi.fn();
    manager.onEvent((event) => {
      if (event.type === "process_ended") ended(event.info);
    });

    vi.advanceTimersByTime(5000);
    expect(manager.get(proc.id)?.status).toBe("running");
    expect(ended).not.toHaveBeenCalled();

    children[0].emit("close", 0, null);

    expect(manager.get(proc.id)).toMatchObject({
      status: "exited",
      exitCode: 0,
      success: true,
    });
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("finalizes child errors after close flushes the streams", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());

    children[0].emit("error", new Error("process error"));
    expect(manager.get(proc.id)?.status).toBe("running");
    expect(manager.getOutput(proc.id)?.lines).toEqual([
      "Process error: process error",
    ]);

    children[0].emit("close", null, null);
    expect(manager.get(proc.id)).toMatchObject({
      status: "exited",
      exitCode: -1,
      success: false,
    });
  });

  it("does not emit or restart its watcher for delayed child events after cleanup", () => {
    manager.start("server", "pnpm dev", process.cwd());
    manager.start("tests", "pnpm test --watch", process.cwd());
    const listener = vi.fn();
    manager.onEvent(listener);
    mocks.isProcessGroupAlive.mockReturnValue(true);

    manager.cleanup();

    expect(children).toHaveLength(2);
    expect(() => children[0].emit("close", null, "SIGKILL")).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
    expect(() =>
      children[1].emit("error", new Error("late process error")),
    ).not.toThrow();
    expect(listener).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(mocks.killProcessGroup).toHaveBeenCalledTimes(2);

    manager.cleanup();
    expect(mocks.killProcessGroup).toHaveBeenCalledTimes(2);
  });

  it("resolves only exact ids or exact names and reports ambiguity", async () => {
    manager.start("server", "pnpm dev", process.cwd());
    children[0].emit("close", 0, null);

    const first = manager.get("proc_1") as ProcessInfo;
    manager.start("server", "pnpm test --watch", process.cwd());

    expect(manager.resolve(first.id)).toEqual({ ok: true, info: first });
    expect(manager.resolve("server")).toMatchObject({
      ok: false,
      reason: "ambiguous",
    });
    expect(manager.resolve("pnpm dev")).toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  it.each([
    "proc_1",
    "proc_2",
    "proc_999999",
    "PROC_1",
    " PrOc_002 ",
  ])("reserves ID-shaped names before allocating logs or spawning: %s", (name) => {
    const database = manager.start("database", "sleep 30", process.cwd());
    const before = readdirSync(dirname(database.logFile));
    expect(() => manager.start(name, "sleep 30", process.cwd())).toThrow(
      /proc_<digits>.*reserved for process IDs.*choose a friendly name/i,
    );
    expect(mocks.spawnCommand).toHaveBeenCalledTimes(1);
    expect(readdirSync(dirname(database.logFile))).toEqual(before);
    expect(manager.resolve(database.id)).toMatchObject({
      ok: true,
      info: database,
    });
    const next = manager.start("ordinary", "sleep 30", process.cwd());
    expect(next.id).toBe("proc_2");
  });

  it("rejects an ID-shaped first name without allocating a log directory", () => {
    expect(() => manager.start(" PROC_0 ", "fake", process.cwd())).toThrow(
      /reserved/,
    );
    expect(mocks.spawnCommand).not.toHaveBeenCalled();
    expect((manager as unknown as { logDir: string | null }).logDir).toBeNull();
    expect(manager.start("proc_test", "fake", process.cwd()).id).toBe("proc_1");
  });

  it("refuses a second live process with the same name", () => {
    manager.start("server", "pnpm dev", process.cwd());

    expect(() => manager.start("Server", "pnpm dev", process.cwd())).toThrow(
      /already named "Server" \(proc_1\)/,
    );
    expect(manager.list()).toHaveLength(1);
  });

  it("keeps completion summary metadata private until the ended event", async () => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    const proc = manager.start(
      "tests",
      "pnpm test",
      process.cwd(),
      "/tmp/completion-summary.txt",
    );

    expect(proc).not.toHaveProperty("completionSummaryFile");
    expect(manager.get(proc.id)).not.toHaveProperty("completionSummaryFile");
    expect(manager.list()[0]).not.toHaveProperty("completionSummaryFile");

    children[0].emit("close", 0, null);
    await vi.advanceTimersByTimeAsync(10);

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "process_ended",
        completionSummaryFile: "/tmp/completion-summary.txt",
        info: expect.not.objectContaining({
          completionSummaryFile: expect.anything(),
        }),
      }),
    );
  });

  it("captures completion output before a reentrant removal", async () => {
    const proc = manager.start("tests", "pnpm test", process.cwd());
    let ended: Extract<ManagerEvent, { type: "process_ended" }> | undefined;
    let cleared = false;
    manager.onEvent((event) => {
      if (
        event.type === "processes_changed" &&
        manager.get(proc.id)?.status === "exited" &&
        !cleared
      ) {
        cleared = true;
        manager.clearFinished();
      }
      if (event.type === "process_ended") ended = event;
    });

    children[0].stdout.emit("data", Buffer.from("final output\n"));
    children[0].emit("close", 0, null);
    await vi.advanceTimersByTimeAsync(10);

    expect(manager.get(proc.id)).toBeNull();
    expect(ended?.recentOutput).toEqual(["final output"]);
  });

  it("preserves an active wait while evicting its finished record", async () => {
    const oldest = manager.start("oldest", "sleep 60", process.cwd());
    for (let index = 1; index < 32; index++) {
      manager.start(`process-${index}`, "true", process.cwd());
      children[index].emit("close", 0, null);
    }
    const logs = oldest.logFile;
    let logsExistedDuringEviction = false;
    let replacementStarted = false;
    manager.onEvent((event) => {
      if (
        event.type === "processes_changed" &&
        manager.get(oldest.id)?.status === "exited" &&
        !replacementStarted
      ) {
        replacementStarted = true;
        manager.start("replacement", "sleep 60", process.cwd());
        logsExistedDuringEviction =
          manager.get(oldest.id) === null && existsSync(logs);
      }
    });

    const pending = manager.waitFor(oldest.id, {
      until: "output",
      pattern: "final marker",
      timeoutMs: 5000,
    });
    await vi.advanceTimersByTimeAsync(10);
    children[0].stdout.emit("data", Buffer.from("final marker\n"));
    children[0].emit("close", 0, null);
    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;

    expect(replacementStarted).toBe(true);
    expect(logsExistedDuringEviction).toBe(true);
    expect(result).toMatchObject({
      reason: "matched",
      recentOutput: ["final marker"],
    });
    expect(manager.list()).toHaveLength(32);
    expect(!existsSync(logs)).toBe(true);
  });

  it("waits for a process to exit", async () => {
    const proc = manager.start("tests", "pnpm test", process.cwd());

    const pending = manager.waitFor(proc.id, {
      until: "exit",
      timeoutMs: 5000,
    });
    children[0].emit("close", 0, null);
    await vi.advanceTimersByTimeAsync(10);

    expect(await pending).toMatchObject({
      reason: "exited",
      info: { status: "exited", exitCode: 0 },
    });
  });

  it("suppresses duplicate end notifications while a wait is active", async () => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => {
      if (event.type === "process_ended") events.push(event);
    });
    const proc = manager.start("tests", "pnpm test", process.cwd());
    const pending = manager.waitFor(proc.id, {
      until: "exit",
      timeoutMs: 5000,
    });

    children[0].emit("close", 0, null);
    await vi.advanceTimersByTimeAsync(10);

    await expect(pending).resolves.toMatchObject({ reason: "exited" });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "process_ended",
        triggerAgentTurn: false,
      }),
    );
  });

  it("returns immediately for a process that already finished", async () => {
    const proc = manager.start("tests", "pnpm test", process.cwd());
    children[0].emit("close", 0, null);

    expect(
      await manager.waitFor(proc.id, { until: "exit", timeoutMs: 5000 }),
    ).toMatchObject({ reason: "exited" });
  });

  it("reports a timeout while the process keeps running", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    mocks.isProcessGroupAlive.mockReturnValue(true);

    const pending = manager.waitFor(proc.id, {
      until: "exit",
      timeoutMs: 1000,
    });
    await vi.advanceTimersByTimeAsync(1000);

    expect(await pending).toMatchObject({
      reason: "timeout",
      info: { status: "running" },
    });
  });

  it("matches output printed before and after the wait starts", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    children[0].stdout.emit("data", Buffer.from("Listening on :3000\n"));

    expect(
      await manager.waitFor(proc.id, {
        until: "output",
        pattern: "listening on",
        timeoutMs: 5000,
      }),
    ).toMatchObject({ reason: "matched" });

    const later = manager.waitFor(proc.id, {
      until: "output",
      pattern: "compiled",
      timeoutMs: 5000,
    });
    await vi.advanceTimersByTimeAsync(200);
    children[0].stderr.emit("data", Buffer.from("compiled with warnings\n"));
    await vi.advanceTimersByTimeAsync(200);

    expect(await later).toMatchObject({
      reason: "matched",
      line: "compiled with warnings",
    });
  });

  it("matches a literal spanning the snapshot and incoming UTF-8 chunks", async () => {
    const proc = manager.start("server", "fake", process.cwd());
    const emoji = Buffer.from("🔥");
    const stream = children[0].stderr;
    stream.emit("data", Buffer.from("almost\nListen [.*] "));
    stream.emit("data", emoji.subarray(0, 2));
    const pending = manager.waitFor(proc.id, {
      until: "output",
      pattern: "LISTEN [.*] 🔥",
      timeoutMs: 1000,
    });
    stream.emit("data", emoji.subarray(2));
    children[0].emit("close", 0, null);
    expect(await pending).toMatchObject({
      reason: "matched",
      line: "Listen [.*] 🔥",
    });
  });

  it("stops waiting for output when the process ends first", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());

    const pending = manager.waitFor(proc.id, {
      until: "output",
      pattern: "listening on",
      timeoutMs: 5000,
    });
    await vi.advanceTimersByTimeAsync(200);
    children[0].emit("close", 1, null);
    await vi.advanceTimersByTimeAsync(200);

    expect(await pending).toMatchObject({ reason: "exited" });
  });

  it("stops waiting when the caller aborts", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    mocks.isProcessGroupAlive.mockReturnValue(true);
    const controller = new AbortController();

    const pending = manager.waitFor(proc.id, {
      until: "exit",
      timeoutMs: 60_000,
      abortSignal: controller.signal,
    });
    controller.abort();
    await vi.advanceTimersByTimeAsync(10);

    expect(await pending).toMatchObject({ reason: "cancelled" });
  });

  it("cancels pending waits during cleanup", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    mocks.isProcessGroupAlive.mockReturnValue(true);
    const pending = manager.waitFor(proc.id, {
      until: "exit",
      timeoutMs: 60_000,
    });

    manager.cleanup();

    await expect(pending).resolves.toMatchObject({ reason: "cancelled" });
  });

  it("reports an unknown process instead of waiting forever", async () => {
    expect(
      await manager.waitFor("proc_404", { until: "exit", timeoutMs: 1000 }),
    ).toBeNull();
  });
});
