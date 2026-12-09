import { EventEmitter } from "node:events";
import {
  existsSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
import { BoundedLogFile } from "./utils/log-files";

class FakeReadable extends EventEmitter {
  pause = vi.fn();
  resume = vi.fn();
}

class FakeChildProcess extends EventEmitter {
  pid: number | undefined;
  stdout = new FakeReadable();
  stderr = new FakeReadable();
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

  it("emits process updates for terminate and terminate timeout transitions", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    const events: string[] = [];
    const unsubscribe = manager.onEvent((event) => {
      events.push(event.type);
    });

    mocks.isProcessGroupAlive.mockReturnValue(true);

    const killPromise = manager.kill(proc.id, {
      signal: "SIGTERM",
      timeoutMs: 3000,
    });

    await vi.advanceTimersByTimeAsync(3000);
    const result = await killPromise;

    unsubscribe();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("timeout");
      expect(result.info.status).toBe("terminate_timeout");
    }

    expect(manager.get(proc.id)?.status).toBe("terminate_timeout");
    expect(events).toEqual(["processes_changed", "processes_changed"]);
    expect(mocks.killProcessGroup).toHaveBeenCalledWith(proc.pid, "SIGTERM");
  });

  it("restores the prior status when signaling fails", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    mocks.killProcessGroup.mockImplementationOnce(() => {
      const error = new Error("Invalid signal") as NodeJS.ErrnoException;
      error.code = "EINVAL";
      throw error;
    });

    const result = await manager.kill(proc.id, { signal: "SIGTERM" });

    expect(result).toMatchObject({ ok: false, reason: "error" });
    expect(manager.get(proc.id)?.status).toBe("running");
  });

  it("supports cancellation before and during the grace period", async () => {
    const first = manager.start("first", "pnpm dev", process.cwd());
    const beforeStart = new AbortController();
    beforeStart.abort();

    const preCancelled = await manager.kill(first.id, {
      abortSignal: beforeStart.signal,
    });

    expect(preCancelled).toMatchObject({ ok: false, reason: "cancelled" });
    expect(manager.get(first.id)?.status).toBe("running");
    expect(mocks.killProcessGroup).not.toHaveBeenCalled();

    const second = manager.start("second", "pnpm dev", process.cwd());
    const endedEvents: ManagerEvent[] = [];
    manager.onEvent((event) => {
      if (event.type === "process_ended") endedEvents.push(event);
    });
    const duringWait = new AbortController();
    const killPromise = manager.kill(second.id, {
      signal: "SIGTERM",
      timeoutMs: 3000,
      abortSignal: duringWait.signal,
    });
    duringWait.abort();
    const cancelled = await killPromise;

    expect(cancelled).toMatchObject({
      ok: false,
      reason: "confirmation_cancelled",
      info: { status: "terminate_timeout" },
    });
    expect(manager.get(second.id)?.status).toBe("terminate_timeout");
    expect(mocks.killProcessGroup).toHaveBeenCalledTimes(1);

    children[1].emit("close", null, "SIGTERM");
    await manager.getOutput(second.id);
    expect(endedEvents).toHaveLength(1);
    expect(endedEvents[0]).toMatchObject({ triggerAgentTurn: false });
  });

  it("serializes overlapping kill operations for the same process", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    mocks.isProcessGroupAlive.mockReturnValue(true);

    const terminate = manager.kill(proc.id, {
      signal: "SIGTERM",
      timeoutMs: 100,
    });
    const force = manager.kill(proc.id, {
      signal: "SIGKILL",
      timeoutMs: 200,
    });

    expect(mocks.killProcessGroup).toHaveBeenCalledTimes(1);
    expect(mocks.killProcessGroup).toHaveBeenLastCalledWith(
      proc.pid,
      "SIGTERM",
    );

    await vi.advanceTimersByTimeAsync(100);
    expect(await terminate).toMatchObject({ ok: false, reason: "timeout" });
    expect(mocks.killProcessGroup).toHaveBeenCalledTimes(2);
    expect(mocks.killProcessGroup).toHaveBeenLastCalledWith(
      proc.pid,
      "SIGKILL",
    );

    mocks.isProcessGroupAlive.mockReturnValue(false);
    children[0].emit("close", null, "SIGKILL");
    await vi.advanceTimersByTimeAsync(200);
    expect(await force).toMatchObject({ ok: true, info: { status: "killed" } });
  });

  it("cancels pending kill waits during cleanup", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    mocks.isProcessGroupAlive.mockReturnValue(true);
    const killPromise = manager.kill(proc.id, {
      signal: "SIGTERM",
      timeoutMs: 3000,
    });

    manager.cleanup();
    const result = await killPromise;

    expect(result).toMatchObject({ ok: false, reason: "cancelled" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not claim a signal was sent when ESRCH and cancellation race", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    mocks.killProcessGroup.mockImplementationOnce(() => {
      const error = new Error("No such process") as NodeJS.ErrnoException;
      error.code = "ESRCH";
      throw error;
    });
    const controller = new AbortController();
    const killPromise = manager.kill(proc.id, {
      signal: "SIGTERM",
      abortSignal: controller.signal,
    });

    controller.abort();

    expect(await killPromise).toMatchObject({
      ok: false,
      reason: "cancelled",
    });
  });

  it("treats ESRCH during kill as an already-dead process instead of failing", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    mocks.killProcessGroup.mockImplementationOnce(() => {
      const error = new Error("No such process") as NodeJS.ErrnoException;
      error.code = "ESRCH";
      throw error;
    });
    mocks.isProcessGroupAlive.mockReturnValue(false);

    const killPromise = manager.kill(proc.id, {
      signal: "SIGTERM",
      timeoutMs: 3000,
    });

    children[0].emit("close", 0, null);
    await vi.advanceTimersByTimeAsync(3000);
    const result = await killPromise;

    expect(result.ok).toBe(true);
    expect(manager.get(proc.id)).toMatchObject({
      status: "exited",
      exitCode: 0,
      success: true,
    });
  });

  it("finishes a successful kill as soon as the process ends", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    mocks.isProcessGroupAlive.mockReturnValue(false);
    const killPromise = manager.kill(proc.id, {
      signal: "SIGTERM",
      timeoutMs: 3000,
    });

    children[0].emit("close", 0, null);
    await manager.getOutput(proc.id);

    expect(await killPromise).toMatchObject({
      ok: true,
      info: { status: "killed" },
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("suppresses the follow-up agent turn after a tool-triggered kill", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    const endedEvents: ManagerEvent[] = [];
    const unsubscribe = manager.onEvent((event) => {
      if (event.type === "process_ended") {
        endedEvents.push(event);
      }
    });

    mocks.isProcessGroupAlive.mockReturnValue(false);

    const killPromise = manager.kill(proc.id, {
      signal: "SIGTERM",
      timeoutMs: 3000,
    });

    children[0].emit("close", 0, null);
    await vi.advanceTimersByTimeAsync(3000);
    const result = await killPromise;

    unsubscribe();

    expect(result.ok).toBe(true);
    expect(endedEvents).toHaveLength(1);
    expect(endedEvents[0]).toMatchObject({
      type: "process_ended",
      triggerAgentTurn: false,
      info: {
        id: proc.id,
        status: "killed",
        exitCode: null,
        success: false,
      },
    });
  });

  it("can notify the agent after a user-initiated kill", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    const endedEvents: ManagerEvent[] = [];
    const unsubscribe = manager.onEvent((event) => {
      if (event.type === "process_ended") {
        endedEvents.push(event);
      }
    });

    mocks.isProcessGroupAlive.mockReturnValue(false);

    const killPromise = manager.kill(proc.id, {
      signal: "SIGTERM",
      timeoutMs: 3000,
      notifyOnEnd: true,
    });

    children[0].emit("close", 0, null);
    await vi.advanceTimersByTimeAsync(3000);
    const result = await killPromise;

    unsubscribe();

    expect(result.ok).toBe(true);
    expect(endedEvents).toHaveLength(1);
    expect(endedEvents[0]).toMatchObject({
      type: "process_ended",
      triggerAgentTurn: true,
      info: {
        id: proc.id,
        status: "killed",
        exitCode: null,
        success: false,
      },
    });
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

  it("does not resurrect a process that closes during cancellation", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    const controller = new AbortController();
    const killPromise = manager.kill(proc.id, {
      signal: "SIGTERM",
      timeoutMs: 100,
      abortSignal: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(100);
    controller.signal.addEventListener("abort", () => {
      children[0].emit("close", 0, null);
    });
    controller.abort();
    const result = await killPromise;

    expect(result).toMatchObject({
      ok: false,
      reason: "confirmation_cancelled",
    });
    await manager.getOutput(proc.id);
    expect(manager.get(proc.id)).toMatchObject({
      status: "killed",
      success: false,
    });
  });

  it("does not report a kill as successful before child close", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    const killPromise = manager.kill(proc.id, {
      signal: "SIGTERM",
      timeoutMs: 100,
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(manager.get(proc.id)?.status).toBe("terminating");
    await vi.advanceTimersByTimeAsync(500);
    const result = await killPromise;

    expect(result).toMatchObject({ ok: false, reason: "error" });
    expect(manager.get(proc.id)?.status).toBe("terminate_timeout");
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
    await manager.getOutput(laterFinished.id);
    await vi.advanceTimersByTimeAsync(10);
    children[1].emit("close", 0, null);
    await manager.getOutput(oldestFinished.id);

    for (let index = 3; index < 32; index++) {
      const proc = manager.start(`process-${index}`, "true", process.cwd());
      children[index].emit("close", 0, null);
      await manager.getOutput(proc.id);
    }

    const evictedLogs = manager.getLogFiles(oldestFinished.id);
    expect(evictedLogs).not.toBeNull();
    const replacement = manager.start("replacement", "true", process.cwd());

    expect(manager.list()).toHaveLength(32);
    expect(manager.get(live.id)?.status).toBe("running");
    expect(manager.get(oldestFinished.id)).toBeNull();
    expect(manager.get(laterFinished.id)?.status).toBe("exited");
    expect(manager.get(replacement.id)?.status).toBe("running");
    expect(
      Object.values(evictedLogs ?? {}).every((path) => !existsSync(path)),
    ).toBe(true);
    expect(children).toHaveLength(33);
  });

  it("preserves retained records and logs when a start fails at capacity", async () => {
    for (let index = 0; index < 32; index++) {
      const proc = manager.start(`process-${index}`, "true", process.cwd());
      children[index].emit("close", 0, null);
      await manager.getOutput(proc.id);
    }

    const before = manager.list();
    const logDir = dirname(before[0].stdoutFile);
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
    await manager.getOutput(finished.id);
    const finishedLogs = manager.getLogFiles(finished.id);
    const changed = vi.fn();
    manager.onEvent((event) => {
      if (event.type === "processes_changed") changed();
    });

    expect(manager.clearFinished()).toBe(1);

    expect(manager.get(live.id)?.status).toBe("running");
    expect(manager.get(finished.id)).toBeNull();
    expect(changed).toHaveBeenCalledOnce();
    expect(
      Object.values(finishedLogs ?? {}).every((path) => !existsSync(path)),
    ).toBe(true);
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
      const firstDir = dirname(first.stdoutFile);
      const secondDir = dirname(second.stdoutFile);

      expect(firstDir).not.toBe(secondDir);
      expect(statSync(firstDir).mode & 0o077).toBe(0);
      expect(statSync(first.stdoutFile).mode & 0o177).toBe(0);

      manager.cleanup();
      expect(existsSync(firstDir)).toBe(false);
      expect(existsSync(second.stdoutFile)).toBe(true);
    } finally {
      otherManager.cleanup();
    }
  });

  it("reports missing log files instead of treating them as empty", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    rmSync(proc.stdoutFile);

    expect(await manager.getOutput(proc.id)).toBeNull();
    expect(manager.get(proc.id)?.logReadError).toMatch(/ENOENT/);

    writeFileSync(proc.stdoutFile, "back\n");
    expect((await manager.getOutput(proc.id))?.stdout).toEqual(["back"]);
    expect(manager.get(proc.id)?.logReadError).toBeUndefined();
  });

  it("keeps logs readable after a failed write and reports the write", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    children[0].stdout.emit("data", Buffer.from("before\n"));
    children[0].stdout.emit("end");
    children[0].stderr.emit("end");
    children[0].emit("close", 0, null);
    await manager.getOutput(proc.id);

    // Output arriving after the logs closed cannot be written.
    children[0].stdout.emit("data", Buffer.from("after\n"));

    expect((await manager.getOutput(proc.id))?.stdout).toEqual(["before"]);
    expect(await manager.getCombinedOutput(proc.id)).toEqual([
      { type: "stdout", text: "before" },
    ]);
    expect(manager.get(proc.id)?.logWriteError).toMatch(/closed/);
  });

  it("preserves combined lines and UTF-8 across stream chunks", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    const emoji = Buffer.from("🔥");

    children[0].stdout.emit("data", Buffer.from("hel"));
    children[0].stderr.emit("data", Buffer.from("warn\n"));
    children[0].stdout.emit("data", Buffer.from("lo\npartial"));
    children[0].stdout.emit("data", emoji.subarray(0, 2));
    children[0].stdout.emit("data", emoji.subarray(2));
    children[0].stdout.emit("end");
    children[0].stderr.emit("end");

    expect(children[0].stdout.pause).toHaveBeenCalled();
    expect((await manager.getOutput(proc.id))?.stdout).toEqual([
      "hello",
      "partial🔥",
    ]);
    expect(children[0].stdout.resume).toHaveBeenCalled();
    expect(await manager.getCombinedOutput(proc.id)).toEqual([
      { type: "stderr", text: "warn" },
      { type: "stdout", text: "hello" },
      { type: "stdout", text: "partial🔥" },
    ]);
  });

  it("flushes pending combined output before returning it", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    children[0].stderr.emit("data", Buffer.from("queued\n"));

    expect(await manager.getCombinedOutput(proc.id)).toEqual([
      { type: "stderr", text: "queued" },
    ]);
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
    await manager.getOutput(proc.id);

    mocks.isProcessGroupAlive.mockReturnValue(false);
    vi.advanceTimersByTime(5000);

    expect(manager.get(proc.id)).toMatchObject({
      status: "exited",
      exitCode: 0,
      success: true,
    });
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("guards PID reuse as soon as the leader exit is observed", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    mocks.isProcessGroupAlive.mockReturnValue(true);
    children[0].emit("exit", 0, null);
    mocks.isProcessAlive.mockReturnValue(true);

    const result = await manager.kill(proc.id, { signal: "SIGTERM" });

    expect(result).toMatchObject({ ok: false, reason: "error" });
    expect(mocks.killProcessGroup).not.toHaveBeenCalled();
  });

  it("never signals a process group whose leader PID was reused", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    mocks.isProcessGroupAlive.mockReturnValue(true);
    children[0].emit("close", 0, null);
    await manager.getOutput(proc.id);
    mocks.isProcessAlive.mockReturnValue(true);

    const result = await manager.kill(proc.id, { signal: "SIGTERM" });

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
    await manager.getOutput(proc.id);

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
    await manager.getOutput(proc.id);
    expect(await manager.getCombinedOutput(proc.id)).toEqual([
      { type: "stderr", text: "Process error: process error" },
    ]);

    children[0].emit("close", null, null);
    await manager.getOutput(proc.id);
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
    await manager.getOutput("proc_1");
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
    const before = readdirSync(dirname(database.stdoutFile));
    expect(() => manager.start(name, "sleep 30", process.cwd())).toThrow(
      /proc_<digits>.*reserved for process IDs.*choose a friendly name/i,
    );
    expect(mocks.spawnCommand).toHaveBeenCalledTimes(1);
    expect(readdirSync(dirname(database.stdoutFile))).toEqual(before);
    expect(manager.resolve(database.id)).toMatchObject({
      ok: true,
      info: database,
    });
    const next = manager.start("ordinary", "sleep 30", process.cwd());
    expect(next.id).toBe("proc_2");
  });

  it.each([
    17, 24, 31, 65,
  ])("reads retained new output after %s 64 KiB appends across rotations", async (count) => {
    const proc = manager.start("logs", "fake", process.cwd());
    const chunk = Buffer.from(`${"x".repeat(63)}\n`.repeat(1024));
    for (let i = 0; i < 64; i++) children[0].stdout.emit("data", chunk);
    await manager.readAgentOutput(proc.id, 100);
    for (let i = 0; i < count - 1; i++) children[0].stdout.emit("data", chunk);
    const marked = Buffer.from(chunk);
    marked.write("retained stdout marker\n", marked.length - 64);
    children[0].stdout.emit("data", marked);
    children[0].stderr.emit("data", Buffer.from("independent stderr\n"));
    const result = await manager.readAgentOutput(proc.id, 100);
    expect(result?.stdout).toContain("retained stdout marker");
    expect(result?.stderr).toEqual(["independent stderr"]);
    expect(result?.hasNewOutput).toBe(true);
    expect(await manager.readAgentOutput(proc.id, 100)).toMatchObject({
      stdout: [],
      stderr: [],
    });
  });

  it.each([
    ["stdout", 17],
    ["stderr", 17],
    ["stdout", 97],
    ["stderr", 97],
  ] as const)("output waits find retained markers after independent %s rotations (%s chunks)", async (stream, count) => {
    const proc = manager.start("logs", "fake", process.cwd());
    const chunk = Buffer.from(`${"x".repeat(63)}\n`.repeat(1024));
    for (let i = 0; i < 64; i++) children[0][stream].emit("data", chunk);
    await manager.getOutput(proc.id, 1);
    const pending = manager.waitFor(proc.id, {
      until: "output",
      pattern: "READY",
      timeoutMs: 1000,
    });
    await vi.advanceTimersByTimeAsync(200);
    for (let i = 0; i < count - 1; i++) children[0][stream].emit("data", chunk);
    const marked = Buffer.from(chunk);
    marked.write("READY\n", marked.length - 64);
    children[0][stream].emit("data", marked);
    await manager.getOutput(proc.id, 1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({
      reason: "matched",
      line: "READY",
      stream,
      outputGap: count > 64,
    });
  });

  it("reports incomplete wait coverage when unread output rotated away", async () => {
    const proc = manager.start("logs", "fake", process.cwd());
    const chunk = Buffer.from(`${"x".repeat(63)}\n`.repeat(1024));
    children[0].stderr.emit("data", Buffer.from("LOST\n"));
    for (let i = 0; i < 100; i++) children[0].stderr.emit("data", chunk);
    await manager.getOutput(proc.id, 1);
    expect(
      await manager.waitFor(proc.id, {
        until: "output",
        pattern: "LOST",
        timeoutMs: 0,
      }),
    ).toMatchObject({ reason: "timeout", outputGap: true });
    const output = await manager.readAgentOutput(proc.id, 100);
    expect(output?.droppedEarlier).toBe(true);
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

  it("returns only output the agent has not read yet", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    children[0].stdout.emit("data", Buffer.from("first\nsecond\n"));

    const initial = await manager.readAgentOutput(proc.id, 100);
    expect(initial).toMatchObject({
      stdout: ["first", "second"],
      firstRead: true,
      hasNewOutput: true,
      newStdoutLines: 2,
    });

    const unchanged = await manager.readAgentOutput(proc.id, 100);
    expect(unchanged).toMatchObject({
      stdout: [],
      stderr: [],
      hasNewOutput: false,
      emptyReads: 1,
    });
    expect(unchanged?.previousReadAt).not.toBeNull();

    children[0].stderr.emit("data", Buffer.from("boom\n"));
    const afterWrite = await manager.readAgentOutput(proc.id, 100);
    expect(afterWrite).toMatchObject({
      stdout: [],
      stderr: ["boom"],
      hasNewOutput: true,
      emptyReads: 0,
    });
  });

  it("counts a trailing line without a newline as output", async () => {
    const proc = manager.start("server", "pnpm dev", process.cwd());
    children[0].stdout.emit("data", Buffer.from("waiting for input"));

    expect(await manager.readAgentOutput(proc.id, 100)).toMatchObject({
      stdout: ["waiting for input"],
      hasNewOutput: true,
    });
    expect(await manager.readAgentOutput(proc.id, 100)).toMatchObject({
      hasNewOutput: false,
    });
  });

  it("keeps completion summary metadata private until the ended event", async () => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    const proc = manager.start(
      "tests",
      "pnpm test",
      process.cwd(),
      undefined,
      "/tmp/completion-summary.txt",
    );

    expect(proc).not.toHaveProperty("completionSummaryFile");
    expect(manager.get(proc.id)).not.toHaveProperty("completionSummaryFile");
    expect(manager.list()[0]).not.toHaveProperty("completionSummaryFile");

    children[0].emit("close", 0, null);
    expect(events.some((event) => event.type === "process_ended")).toBe(false);
    await manager.getOutput(proc.id);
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

  it("delivers matching readiness through the output wait, not an event", async () => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    const proc = manager.start("server", "pnpm dev", process.cwd(), {
      pattern: "listening",
      timeoutMs: 5000,
    });
    const pending = manager.waitFor(proc.id, {
      until: "output",
      pattern: "LISTENING",
      timeoutMs: 3000,
    });
    children[0].stdout.emit("data", Buffer.from("Listen"));
    children[0].stdout.emit("data", Buffer.from("ing on :3000\n"));
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject({
      reason: "matched",
      line: "Listening on :3000",
    });
    expect(events.filter((event) => event.type === "process_ready")).toEqual(
      [],
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(
      events.some((event) => event.type === "process_readiness_timeout"),
    ).toBe(false);
  });

  it.each([
    "output",
    "exit",
  ] as const)("keeps readiness independent of a different %s wait", async (until) => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    const proc = manager.start("server", "pnpm dev", process.cwd(), {
      pattern: "listening",
      timeoutMs: 5000,
    });
    const pending = manager.waitFor(proc.id, {
      until,
      pattern: "database connected",
      timeoutMs: 1000,
    });
    children[0].stdout.emit("data", Buffer.from("listening\n"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ reason: "timeout" });
    expect(
      events.filter((event) => event.type === "process_ready"),
    ).toHaveLength(1);
  });

  it.each([
    "timeout",
    "cancel",
  ])("leaves readiness armed after wait %s before the marker", async (ending) => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    const proc = manager.start("server", "pnpm dev", process.cwd(), {
      pattern: "ready",
      timeoutMs: 5000,
    });
    const controller = new AbortController();
    const pending = manager.waitFor(proc.id, {
      until: "output",
      pattern: "ready",
      timeoutMs: 1000,
      abortSignal: controller.signal,
    });
    if (ending === "cancel") controller.abort();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({
      reason: ending === "cancel" ? "cancelled" : "timeout",
    });
    children[0].stdout.emit("data", Buffer.from("ready\n"));
    expect(
      events.filter((event) => event.type === "process_ready"),
    ).toHaveLength(1);
  });

  it("does not swallow readiness if cancellation wins before the matching result", async () => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    const proc = manager.start("server", "pnpm dev", process.cwd(), {
      pattern: "ready",
      timeoutMs: 5000,
    });
    const controller = new AbortController();
    const pending = manager.waitFor(proc.id, {
      until: "output",
      pattern: "ready",
      timeoutMs: 1000,
      abortSignal: controller.signal,
    });
    children[0].stdout.emit("data", Buffer.from("ready\n"));
    controller.abort();
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject({ reason: "cancelled" });
    expect(
      events.filter((event) => event.type === "process_ready"),
    ).toHaveLength(1);
  });

  it("releases readiness when the matching wait cannot read its logs", async () => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    const proc = manager.start("server", "pnpm dev", process.cwd(), {
      pattern: "ready",
      timeoutMs: 5000,
    });
    const pending = manager.waitFor(proc.id, {
      until: "output",
      pattern: "ready",
      timeoutMs: 1000,
    });
    children[0].stdout.emit("data", Buffer.from("ready\n"));
    rmSync(proc.stdoutFile);
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toBeNull();
    expect(
      events.filter((event) => event.type === "process_ready"),
    ).toHaveLength(1);
  });

  it("lets one delivered matching wait replace readiness even if another is cancelled", async () => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    const proc = manager.start("server", "pnpm dev", process.cwd(), {
      pattern: "ready",
      timeoutMs: 5000,
    });
    const controller = new AbortController();
    const cancelled = manager.waitFor(proc.id, {
      until: "output",
      pattern: "ready",
      timeoutMs: 1000,
      abortSignal: controller.signal,
    });
    const matched = manager.waitFor(proc.id, {
      until: "output",
      pattern: "ready",
      timeoutMs: 1000,
    });
    children[0].stderr.emit("data", Buffer.from("READY\n"));
    controller.abort();
    await vi.advanceTimersByTimeAsync(200);
    expect(await cancelled).toMatchObject({ reason: "cancelled" });
    expect(await matched).toMatchObject({
      reason: "matched",
      stream: "stderr",
    });
    expect(events.filter((event) => event.type === "process_ready")).toEqual(
      [],
    );
  });

  it("keeps the monitor's own timeout independent of a matching output wait", async () => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    const proc = manager.start("server", "pnpm dev", process.cwd(), {
      pattern: "ready",
      timeoutMs: 500,
    });
    const pending = manager.waitFor(proc.id, {
      until: "output",
      pattern: "ready",
      timeoutMs: 1000,
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(
      events.filter((event) => event.type === "process_readiness_timeout"),
    ).toHaveLength(1);
    children[0].stdout.emit("data", Buffer.from("ready\n"));
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toMatchObject({ reason: "matched" });
    expect(events.filter((event) => event.type === "process_ready")).toEqual(
      [],
    );
  });

  it("does not retract readiness already notified before a wait", async () => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    const proc = manager.start("server", "pnpm dev", process.cwd(), {
      pattern: "ready",
      timeoutMs: 5000,
    });
    children[0].stdout.emit("data", Buffer.from("ready\n"));
    expect(
      await manager.waitFor(proc.id, {
        until: "output",
        pattern: "ready",
        timeoutMs: 1000,
      }),
    ).toMatchObject({ reason: "matched" });
    expect(
      events.filter((event) => event.type === "process_ready"),
    ).toHaveLength(1);
  });

  it("emits a one-shot readiness event for matching output", async () => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    manager.start("server", "pnpm dev", process.cwd(), {
      pattern: "listening on",
      timeoutMs: 5000,
    });

    children[0].stdout.emit("data", Buffer.from("Listen"));
    await manager.getOutput("proc_1");
    await vi.advanceTimersByTimeAsync(10);
    expect(events.some((event) => event.type === "process_ready")).toBe(false);

    children[0].stdout.emit("data", Buffer.from("ing on :3000\n"));
    await manager.getOutput("proc_1");
    await vi.advanceTimersByTimeAsync(10);

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "process_ready",
        pattern: "listening on",
        line: "Listening on :3000",
        stream: "stdout",
      }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(
      events.filter((event) => event.type === "process_ready"),
    ).toHaveLength(1);
    expect(
      events.some((event) => event.type === "process_readiness_timeout"),
    ).toBe(false);
  });

  it("checks final output before reporting an immediate exit", async () => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    manager.start("probe", "echo ready", process.cwd(), {
      pattern: "ready",
      timeoutMs: 5000,
    });

    children[0].stdout.emit("data", Buffer.from("ready\n"));
    children[0].emit("close", 0, null);
    await manager.getOutput("proc_1");
    await vi.advanceTimersByTimeAsync(10);

    const lifecycle = events
      .map((event) => event.type)
      .filter((type) => type === "process_ready" || type === "process_ended");
    expect(lifecycle).toEqual(["process_ready", "process_ended"]);
  });

  it("lets exit win when close arrives after the readiness deadline", async () => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    manager.start("probe", "sleep 1", process.cwd(), {
      pattern: "ready",
      timeoutMs: 1000,
    });

    await vi.advanceTimersByTimeAsync(900);
    children[0].emit("exit", 1, null);
    await vi.advanceTimersByTimeAsync(200);
    expect(
      events.some((event) => event.type === "process_readiness_timeout"),
    ).toBe(false);

    children[0].emit("close", 1, null);
    await manager.getOutput("proc_1");
    await vi.advanceTimersByTimeAsync(10);

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "process_ended",
        readinessPattern: "ready",
      }),
    );
    expect(
      events.some((event) => event.type === "process_readiness_timeout"),
    ).toBe(false);
  });

  it("emits a readiness timeout without stopping the process", async () => {
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    const proc = manager.start("server", "pnpm dev", process.cwd(), {
      pattern: "listening on",
      timeoutMs: 1000,
    });
    mocks.isProcessGroupAlive.mockReturnValue(true);

    await vi.advanceTimersByTimeAsync(1000);

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "process_readiness_timeout",
        pattern: "listening on",
        timeoutSeconds: 1,
      }),
    );
    expect(manager.get(proc.id)?.status).toBe("running");
  });

  it("cancels readiness when the process exits first", async () => {
    const events: ManagerEvent[] = [];
    const ended = new Promise<void>((resolve) => {
      manager.onEvent((event) => {
        events.push(event);
        if (event.type === "process_ended") resolve();
      });
    });
    manager.start("server", "pnpm dev", process.cwd(), {
      pattern: "listening on",
      timeoutMs: 1000,
    });

    children[0].emit("close", 1, null);
    await vi.advanceTimersByTimeAsync(1000);
    await ended;

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "process_ended",
        readinessPattern: "listening on",
      }),
    );
    expect(
      events.some(
        (event) =>
          event.type === "process_ready" ||
          event.type === "process_readiness_timeout",
      ),
    ).toBe(false);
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
    await manager.getOutput(proc.id);
    children[0].emit("close", 0, null);
    await manager.getOutput(proc.id);
    await vi.advanceTimersByTimeAsync(10);

    expect(manager.get(proc.id)).toBeNull();
    expect(ended?.recentOutput).toEqual([
      { type: "stdout", text: "final output" },
    ]);
  });

  it("preserves an active wait while evicting its finished record", async () => {
    const oldest = manager.start("oldest", "sleep 60", process.cwd());
    for (let index = 1; index < 32; index++) {
      const proc = manager.start(`process-${index}`, "true", process.cwd());
      children[index].emit("close", 0, null);
      await manager.getOutput(proc.id);
    }
    const logs = manager.getLogFiles(oldest.id);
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
          manager.get(oldest.id) === null &&
          Object.values(logs ?? {}).every(existsSync);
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
      recentOutput: [{ type: "stdout", text: "final marker" }],
    });
    expect(manager.list()).toHaveLength(32);
    expect(Object.values(logs ?? {}).every((path) => !existsSync(path))).toBe(
      true,
    );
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
    await manager.getOutput(proc.id);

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
    await manager.getOutput(proc.id);

    expect(
      await manager.waitFor(proc.id, {
        until: "output",
        pattern: "listening on",
        timeoutMs: 5000,
      }),
    ).toMatchObject({ reason: "matched", stream: "stdout" });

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
      stream: "stderr",
      line: "compiled with warnings",
    });
  });

  it("rescans a stream that finishes while another queued read is pending", async () => {
    const proc = manager.start("last-line", "fake", process.cwd());
    const original = BoundedLogFile.prototype.readLinesFrom;
    const read = vi
      .spyOn(BoundedLogFile.prototype, "readLinesFrom")
      .mockImplementationOnce(async function (this: BoundedLogFile, ...args) {
        const result = await original.apply(this, args);
        children[0].stdout.emit("data", Buffer.from("LAST READY\n"));
        children[0].emit("close", 0, null);
        await manager.getOutput(proc.id);
        return result;
      });
    try {
      expect(
        await manager.waitFor(proc.id, {
          until: "output",
          pattern: "LAST READY",
          timeoutMs: 1000,
        }),
      ).toMatchObject({
        reason: "matched",
        line: "LAST READY",
        info: { status: "exited" },
      });
    } finally {
      read.mockRestore();
    }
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
