import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagerEvent, ProcessInfo } from "../constants";

const fsMocks = vi.hoisted(() => ({ open: vi.fn() }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  fsMocks.open.mockImplementation(actual.open);
  return { ...actual, open: fsMocks.open };
});

import type { ProcessManager } from "../manager";
import { setupProcessEndHook } from "./process-end";

function endedProcess(overrides: Partial<ProcessInfo> = {}): ProcessInfo {
  return {
    id: "proc_1",
    name: "tests",
    pid: 1234,
    command: "pnpm test",
    cwd: process.cwd(),
    startTime: 1_000,
    endTime: 2_500,
    status: "exited",
    exitCode: 1,
    success: false,
    logFile: "/tmp/proc_1.log",
    ...overrides,
  };
}

function setupHarness(
  combinedOutput: string[] | null = [
    "running tests",
    "\u001b[31mfailed\u001b[0m",
  ],
) {
  let listener: ((event: ManagerEvent) => void) | undefined;
  const jobs = new Set<string>();
  const stopAllNow = vi.fn(() => jobs.clear());
  const manager = {
    list: () => Array.from(jobs, (id) => ({ id, name: id, status: "running" })),
    stopAllNow,
    onEvent: vi.fn((nextListener: (event: ManagerEvent) => void) => {
      listener = nextListener;
      return vi.fn();
    }),
  } as unknown as ProcessManager;
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const hooks = new Map<string, Handler>();
  const pi = {
    on: (name: string, handler: Handler) => hooks.set(name, handler),
    getActiveTools: vi.fn(() => ["bash", "process"]),
    sendMessage: vi.fn(),
  } as unknown as ExtensionAPI;

  setupProcessEndHook(pi, manager);

  if (!listener) throw new Error("process-end listener was not registered");
  return { listener, pi, combinedOutput, jobs, hooks, stopAllNow };
}

async function notifyWithSummary(
  completionSummaryFile: string,
  combinedOutput: string[] | null = ["fallback output"],
) {
  const harness = setupHarness(combinedOutput);
  harness.listener({
    type: "process_ended",
    info: endedProcess(),
    triggerAgentTurn: true,
    recentOutput: combinedOutput,
    completionSummaryFile,
  });
  await vi.waitFor(() => expect(harness.pi.sendMessage).toHaveBeenCalledOnce());
  const [message] = vi.mocked(harness.pi.sendMessage).mock.calls[0] ?? [];
  const content = typeof message?.content === "string" ? message.content : "";
  // Each delivery reads the caller-owned file once; it is not cached or managed.
  expect(fsMocks.open).toHaveBeenCalledOnce();
  return { ...harness, content };
}

describe("setupProcessEndHook", () => {
  beforeEach(() => {
    fsMocks.open.mockClear();
  });

  it("sends an LLM-visible process-end notification with process id and recent output", async () => {
    const { listener, pi, combinedOutput } = setupHarness();

    listener({
      type: "process_ended",
      info: endedProcess(),
      triggerAgentTurn: true,
      recentOutput: combinedOutput,
    });

    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message, options] = vi.mocked(pi.sendMessage).mock.calls[0] ?? [];

    expect(message).toMatchObject({
      customType: "pi-processes:update",
      display: true,
      details: {
        processId: "proc_1",
        processName: "tests",
        exitCode: 1,
        success: false,
      },
    });
    expect(message?.content).toContain('Process "tests" (proc_1) failed');
    expect(message?.content).toContain("Command: pnpm test");
    expect(message?.content).toContain("running tests");
    expect(message?.content).toContain("failed");
    expect(message?.content).not.toContain("\u001b");
    expect(message?.content).toBe(
      [
        'Process "tests" (proc_1) failed with exit code 1 after 1s.',
        "Command: pnpm test",
        "",
        "Recent output:",
        "running tests",
        "failed",
        "",
        "This is the automatic process-end notification, so the process is finished; use process output only if you need more of what it printed.",
      ].join("\n"),
    );
    expect(options).toEqual({ triggerTurn: true, deliverAs: "steer" });
  });

  it("does not notify when process is inactive at completion", async () => {
    const { listener, pi } = setupHarness();
    vi.mocked(pi.getActiveTools).mockReturnValue(["bash"]);
    listener({
      type: "process_ended",
      info: endedProcess(),
      triggerAgentTurn: true,
      recentOutput: [],
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    {
      status: "exited",
      success: true,
      exitCode: 0,
      ending: "completed successfully",
    },
    {
      status: "killed",
      success: false,
      exitCode: null,
      ending: "was terminated",
    },
  ] as const)("sends a bounded $status report", async ({
    ending,
    ...outcome
  }) => {
    const { listener, pi, combinedOutput } = setupHarness([
      `\u001b[31m${"x".repeat(600)}\u001b[0m`,
    ]);
    const info = endedProcess(outcome);
    listener({
      type: "process_ended",
      info,
      triggerAgentTurn: true,
      recentOutput: combinedOutput,
    });
    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledOnce());
    const content = String(
      vi.mocked(pi.sendMessage).mock.calls[0]?.[0].content,
    );
    expect(content).toContain(ending);
    expect(content).not.toContain("\u001b");
    expect(content).not.toContain("x".repeat(501));
  });

  it("reports the termination signal and last meaningful progress frame before clipping", async () => {
    const { listener, pi } = setupHarness();
    listener({
      type: "process_ended",
      info: endedProcess({
        status: "killed",
        exitCode: null,
        exitSignal: "SIGINT",
      }),
      triggerAgentTurn: true,
      recentOutput: [
        "ordinary line\r",
        `${"progress 7%\r".repeat(100)}\x1b[31mConversion failed!\x1b[0m\r\x1b[K  \r`,
      ],
    });
    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledOnce());
    const [message] = vi.mocked(pi.sendMessage).mock.calls[0];
    expect(message.details).toMatchObject({ exitSignal: "SIGINT" });
    expect(message.content).toContain("was terminated by SIGINT");
    expect(message.content).toContain(
      "Recent output:\nordinary line\nConversion failed!\n",
    );
    expect(message.content).not.toContain("progress");
  });

  it("replaces recent output with a sanitized completion summary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-process-summary-test-"));
    try {
      const summaryFile = join(dir, "summary.txt");
      writeFileSync(
        summaryFile,
        "kept first\n\u001b[31mfailed\u001b[0m\tbad\u0007\n",
      );

      const { content } = await notifyWithSummary(summaryFile);

      expect(content).toContain("Completion summary:\nkept first\nfailed  bad");
      expect(content).not.toContain("Recent output:");
      expect(content).not.toContain("\u001b");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["short report", "one read", "one read"],
    ["giant line", "x".repeat(2 * 1024 * 1024), "x".repeat(512)],
    ["split UTF-8", `result\n${"a".repeat(128 * 1024 - 9)}🔥tail`, "result"],
    ["many lines", "finding\n".repeat(100_000), "finding"],
  ])("bounds the read of the caller-owned file and marks omissions for %s", async (_case, input, firstLine) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-process-summary-test-"));
    try {
      const path = join(dir, "summary");
      writeFileSync(path, input);
      const actual =
        await vi.importActual<typeof import("node:fs/promises")>(
          "node:fs/promises",
        );
      let readSpy: ReturnType<typeof vi.spyOn> | undefined;
      fsMocks.open.mockImplementationOnce(async (path, flags) => {
        const file = await actual.open(path, flags);
        readSpy = vi.spyOn(file, "read");
        return file;
      });
      const { content } = await notifyWithSummary(path);
      expect(readSpy).toHaveBeenCalledOnce();
      const size = Buffer.byteLength(input);
      expect(readSpy?.mock.calls[0][2]).toBe(Math.min(size, 128 * 1024));
      expect(existsSync(path)).toBe(true);
      expect(content).toContain(`Completion summary:\n${firstLine}\n`);
      expect(
        content.match(/completion summary content omitted/g) ?? [],
      ).toHaveLength(size > 128 * 1024 ? 1 : 0);
      expect(content).not.toContain("�");
      expect(content).not.toContain("Recent output:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back for missing, unreadable, non-regular, invalid UTF-8, and effectively empty summaries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-process-summary-test-"));
    try {
      const permissionDenied = join(dir, "unreadable.txt");
      writeFileSync(permissionDenied, "secret");
      chmodSync(permissionDenied, 0o000);
      const unreadable = existsSync("/proc/self/mem")
        ? "/proc/self/mem"
        : permissionDenied;
      const invalid = join(dir, "invalid.txt");
      writeFileSync(invalid, Buffer.from([0xc3, 0x28]));
      const partial = join(dir, "partial.txt");
      writeFileSync(partial, Buffer.from([0x61, 0xf0, 0x9f]));
      const empty = join(dir, "empty.txt");
      writeFileSync(empty, " \t\n\u001b[31m\u001b[0m\u0007\n");

      const paths = [
        join(dir, "missing.txt"),
        unreadable,
        dir,
        invalid,
        partial,
        empty,
      ];
      for (const filePath of paths) {
        fsMocks.open.mockClear();
        const { content } = await notifyWithSummary(filePath);
        expect(content).toContain(
          "Completion summary unavailable; showing recent output.\n\nRecent output:\nfallback output",
        );
      }
    } finally {
      chmodSync(join(dir, "unreadable.txt"), 0o600);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back promptly when the summary path is a FIFO", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-process-summary-test-"));
    try {
      const fifo = join(dir, "summary.fifo");
      execFileSync("mkfifo", [fifo]);

      const { content } = await notifyWithSummary(fifo);

      expect(content).toContain(
        "Completion summary unavailable; showing recent output.",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("truncates summary lines to 512 UTF-8 bytes without an inline ellipsis", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-process-summary-test-"));
    try {
      const summaryFile = join(dir, "summary.txt");
      writeFileSync(summaryFile, `${"🔥".repeat(129)}tail`);

      const { content } = await notifyWithSummary(summaryFile);
      const payload = content
        .split("Completion summary:\n")[1]
        ?.split("\n\nThis is")[0];
      const lines = payload?.split("\n") ?? [];
      expect(Buffer.byteLength(lines[0] ?? "")).toBe(512);
      expect(lines[0]).toBe("🔥".repeat(128));
      expect(lines[0]).not.toContain("...");
      expect(lines[1]).toBe("... (completion summary content omitted)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves the first 127 lines and uses one marker when line count is omitted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-process-summary-test-"));
    try {
      const summaryFile = join(dir, "summary.txt");
      writeFileSync(
        summaryFile,
        `${Array.from({ length: 140 }, (_, index) => `line-${index + 1}`).join("\n")}\n`,
      );

      const { content } = await notifyWithSummary(summaryFile);
      const payload = content
        .split("Completion summary:\n")[1]
        ?.split("\n\nThis is")[0];
      const lines = payload?.split("\n") ?? [];
      expect(lines).toHaveLength(128);
      expect(lines[0]).toBe("line-1");
      expect(lines[126]).toBe("line-127");
      expect(lines[127]).toBe("... (completion summary content omitted)");
      expect(content.match(/completion summary content omitted/g)).toHaveLength(
        1,
      );
      expect(content).not.toContain("line-128");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports unavailable process logs in the notification", async () => {
    const { listener, pi } = setupHarness(null);

    listener({
      type: "process_ended",
      info: endedProcess(),
      triggerAgentTurn: true,
      recentOutput: null,
    });

    await vi.waitFor(() => expect(pi.sendMessage).toHaveBeenCalledTimes(1));
    const [message] = vi.mocked(pi.sendMessage).mock.calls[0] ?? [];
    expect(message?.content).toContain("process logs could not be read");
  });

  it("does not enqueue or read files for tool-triggered kills", () => {
    const { listener, pi } = setupHarness();

    listener({
      type: "process_ended",
      info: endedProcess({ status: "killed", exitCode: null }),
      triggerAgentTurn: false,
      recentOutput: null,
      completionSummaryFile: "/does/not/exist",
    });

    expect(pi.sendMessage).not.toHaveBeenCalled();
  });
});

function session(mode = "print", depth?: string) {
  vi.stubEnv("PI_SUBAGENT_DEPTH", depth);
  const { listener, pi, jobs, hooks, stopAllNow } = setupHarness();
  const controller = new AbortController();
  const ctx = {
    mode,
    signal: controller.signal,
    hasPendingMessages: vi.fn(() => false),
  };
  const emit = (event: string, data: unknown = {}) =>
    hooks.get(event)?.(data, ctx);
  emit("session_start");
  emit("agent_start");
  jobs.add("job");
  return {
    pi,
    jobs,
    controller,
    ctx,
    hooks,
    stopAllNow,
    exit(id = "job", completionSummaryFile?: string, triggerAgentTurn = true) {
      jobs.delete(id);
      listener({
        type: "process_ended",
        info: endedProcess({ id }),
        recentOutput: ["failure"],
        completionSummaryFile,
        triggerAgentTurn,
      });
    },
    end: (stopReason = "stop") =>
      emit("agent_end", { messages: [{ role: "assistant", stopReason }] }),
    boundary: (outcome = "completed") =>
      emit("agent_before_settle", {
        outcome,
        entries: [{ type: "custom", customType: "earlier" }],
      }),
    call: (action: string) =>
      emit("tool_call", { toolName: "process", input: { action } }),
    settle: () => emit("agent_settled"),
    shutdown: () => emit("session_shutdown"),
  };
}

function delaySummary() {
  let release!: () => void;
  fsMocks.open.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        release = () => reject(new Error("unavailable"));
      }),
  );
  return () => release();
}

describe("one-shot settlement", () => {
  beforeEach(() => {
    fsMocks.open.mockClear();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([
    ["rpc", undefined],
    ["rpc", ""],
    ["rpc", "0"],
    ["rpc", "true"],
    ["rpc", "1x"],
    ["rpc", "1e2"],
    ["rpc", "-1"],
    ["rpc", "1.5"],
    ["tui", "1"],
    ["sdk", "1"],
  ])("keeps %s (depth %s) asynchronous", async (mode, depth) => {
    const host = session(mode, depth);
    expect(host.hooks.has("agent_before_settle")).toBe(false);
    host.controller.abort();
    await host.end();
    host.exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.pi.sendMessage).toHaveBeenCalledOnce();
    expect(host.stopAllNow).not.toHaveBeenCalled();
  });

  it("stops a worker's groups on run abort without waiting for any tool to return", () => {
    const host = session("rpc", "1");
    host.jobs.add("another");
    host.hooks.get("tool_call")?.({ toolName: "other" }, host.ctx);
    host.controller.abort();
    expect(host.stopAllNow).toHaveBeenCalledOnce();
    expect(host.jobs.size).toBe(0);
    expect(host.boundary()).toBeUndefined();
  });

  it("detaches old abort signals across continuations and settlement", () => {
    const host = session();
    const next = new AbortController();
    host.ctx.signal = next.signal;
    host.hooks.get("agent_start")?.({}, host.ctx);
    host.controller.abort();
    expect(host.stopAllNow).not.toHaveBeenCalled();
    host.settle();
    next.abort();
    expect(host.stopAllNow).toHaveBeenCalledOnce();
  });

  it.each([
    ["json", undefined],
    ["print", "0"],
    ["rpc", "1"],
    ["rpc", "2"],
  ])("resumes %s (depth %s) on the first failure, then drains simultaneous exits once", async (mode, depth) => {
    const host = session(mode, depth);
    host.jobs.add("two");
    host.jobs.add("three");
    const held = host.end();
    host.exit();
    await held;
    expect(host.boundary()).toMatchObject({
      continue: true,
      entries: [
        { customType: "earlier" },
        {
          type: "custom_message",
          content: expect.stringContaining("failed with exit code 1"),
          details: { processId: "job" },
        },
      ],
    });
    expect(host.boundary()).toBeUndefined();
    host.exit("two");
    host.exit("three");
    await vi.advanceTimersByTimeAsync(0);
    await host.end();
    expect(host.boundary()).toMatchObject({
      entries: [
        {},
        { details: { processId: "two" } },
        { details: { processId: "three" } },
      ],
    });
    await host.end();
    expect(host.boundary()).toBeUndefined();
    expect(host.pi.sendMessage).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds for a pending summary even when there are no live jobs", async () => {
    const host = session();
    const release = delaySummary();
    host.exit("job", "summary");
    const done = vi.fn();
    const held = Promise.resolve(host.end()).then(done);
    await vi.advanceTimersByTimeAsync(50);
    expect(done).not.toHaveBeenCalled();
    release();
    await held;
    expect(host.boundary()).toMatchObject({
      entries: [
        {},
        { content: expect.stringContaining("Completion summary unavailable") },
      ],
    });
  });

  it.each([
    "error",
    "length",
    "aborted",
    "toolUse",
  ])("does not hold or force a continuation after %s; retains reports across retries", async (reason) => {
    const host = session();
    await host.end(reason);
    host.exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(host.boundary()).toBeUndefined();
    await host.end();
    expect(host.boundary("error")).toBeUndefined();
    expect(host.boundary()).toMatchObject({ continue: true });
  });

  it("does not hold or deliver for an already aborted run or disabled tool", async () => {
    const aborted = session();
    aborted.controller.abort();
    await aborted.end();
    aborted.exit();
    await vi.advanceTimersByTimeAsync(0);
    expect(aborted.boundary()).toBeUndefined();

    const disabled = session();
    vi.mocked(disabled.pi.getActiveTools).mockReturnValue([]);
    await disabled.end();
    disabled.exit("job", "unused.txt");
    expect(fsMocks.open).not.toHaveBeenCalled();
    expect(disabled.boundary()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not let a slow summary delay another job or disappear between turns", async () => {
    const host = session();
    host.jobs.add("fast");
    const release = delaySummary();
    host.exit("job", "summary");
    const first = host.end();
    host.exit("fast");
    await first;
    expect(host.boundary()).toMatchObject({
      entries: [{}, { details: { processId: "fast" } }],
    });
    const second = host.end();
    release();
    await second;
    expect(host.boundary()).toMatchObject({
      entries: [{}, { details: { processId: "job" } }],
    });
    expect(host.boundary()).toBeUndefined();
  });

  it("yields to queued work before and during a hold", async () => {
    const host = session();
    host.ctx.hasPendingMessages.mockReturnValueOnce(true);
    await host.end();
    const held = host.end();
    host.ctx.hasPendingMessages.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(500);
    await held;
    expect(host.boundary()).toBeUndefined();
    host.ctx.hasPendingMessages.mockReturnValue(false);
    host.exit();
    await host.end();
    expect(host.boundary()).toMatchObject({ continue: true });
  });

  it.each([
    "abort",
    "shutdown",
    "disable",
    "silent kill",
  ])("releases on %s without sending or continuing", async (action) => {
    const host = session();
    const held = host.end();
    if (action === "abort") host.controller.abort();
    if (action === "shutdown") host.shutdown();
    if (action === "disable") {
      vi.mocked(host.pi.getActiveTools).mockReturnValue([]);
      await vi.advanceTimersByTimeAsync(500);
    }
    if (action === "silent kill") host.exit("job", undefined, false);
    await held;
    expect(vi.getTimerCount()).toBe(0);
    expect(host.boundary()).toBeUndefined();
    host.settle();
    expect(host.jobs.size).toBe(0);
    expect(host.pi.sendMessage).not.toHaveBeenCalled();
  });

  it("discards a late report on abort and does not resurrect it on another prompt", async () => {
    const host = session();
    const held = host.end();
    host.exit();
    host.controller.abort();
    await held;
    host.settle();
    await vi.advanceTimersByTimeAsync(0);
    host.ctx.signal = new AbortController().signal;
    await host.end();
    expect(host.boundary()).toBeUndefined();
  });

  it("shares one deadline across exits, stops forgotten services and reports the timeout once", async () => {
    const host = session();
    host.jobs.add("server");
    const first = host.end();
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    host.exit();
    await first;
    expect(host.boundary()).toMatchObject({ continue: true });
    const second = host.end();
    await vi.advanceTimersByTimeAsync(60_000);
    await second;
    expect(host.stopAllNow).toHaveBeenCalledOnce();
    expect(host.boundary()).toMatchObject({
      continue: true,
      entries: [
        {},
        {
          content: expect.stringMatching(
            /timeout.*server.*termination.*long-lived/,
          ),
        },
      ],
    });
    host.exit("server");
    expect(host.call("start")).toMatchObject({ block: true });
    expect(host.call("output")).toBeUndefined();
    await host.end();
    expect(host.boundary()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    host.settle();
    expect(host.call("start")).toBeUndefined();
  });
});
