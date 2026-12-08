import { resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ProcessInfo } from "../../constants";
import { executeStart } from "./start";

const START_TIME = new Date(2024, 0, 2, 3, 4, 5).getTime();

function fakeProcess(overrides: Partial<ProcessInfo> = {}): ProcessInfo {
  return {
    id: "proc_1",
    name: "server",
    pid: 1234,
    command: "pnpm dev",
    cwd: process.cwd(),
    startTime: START_TIME,
    endTime: null,
    status: "running",
    exitCode: null,
    success: null,
    stdoutFile: "/tmp/stdout.log",
    stderrFile: "/tmp/stderr.log",
    ...overrides,
  };
}

describe("executeStart", () => {
  it("keeps the turn going and points at automatic completion", () => {
    const manager = {
      start: vi.fn(() => fakeProcess()),
    } as const;

    const result = executeStart(
      { name: "server", command: "pnpm dev" },
      manager as never,
      { cwd: process.cwd() } as never,
    );

    expect(result.details.success).toBe(true);
    expect(result.details.message).toContain("Started at: 2024-01-02 03:04:05");
    expect(result.details.message).toContain("notified automatically");
    expect(result.details.message).toContain("end your turn");
    expect(result).not.toHaveProperty("terminate");
  });

  it("clears unavailable session fields without changing the parent environment", () => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv("PI_SESSION_ID", "parent");
    vi.stubEnv("PI_SESSION_FILE", "/parent/session");
    vi.stubEnv("PI_MODEL", "parent-model");
    vi.stubEnv("PI_REASONING_LEVEL", "high");
    vi.stubEnv("OTHER_VAR", "preserved");
    const manager = { start: vi.fn().mockReturnValue(fakeProcess()) };
    executeStart(
      { name: "env", command: "true" },
      manager as never,
      {
        cwd: process.cwd(),
        sessionManager: { getSessionId: () => "" },
        model: { provider: "current" },
        thinkingLevel: false,
      } as never,
    );
    const env = manager.start.mock.calls[0][5];
    expect(env).toMatchObject({
      PI_PROVIDER: "current",
      OTHER_VAR: "preserved",
    });
    expect(env).not.toHaveProperty("PI_SESSION_ID");
    expect(env).not.toHaveProperty("PI_SESSION_FILE");
    expect(env).not.toHaveProperty("PI_MODEL");
    expect(env).not.toHaveProperty("PI_REASONING_LEVEL");
    expect(process.env.PI_SESSION_ID).toBe("parent");
  });

  it("arms one-shot readiness monitoring during start", () => {
    const manager = {
      start: vi.fn(() => fakeProcess()),
    } as const;

    const result = executeStart(
      {
        name: "server",
        command: "pnpm dev",
        readyPattern: "listening on",
        readyTimeoutSeconds: 90,
      },
      manager as never,
      { cwd: process.cwd() } as never,
    );

    expect(manager.start).toHaveBeenCalledWith(
      "server",
      "pnpm dev",
      process.cwd(),
      { pattern: "listening on", timeoutMs: 90_000 },
      undefined,
      expect.any(Object),
    );
    expect(result.details.message).toContain("Readiness monitoring is armed");
    expect(result.details.message).toContain("90s");
  });

  it.each([
    ["reports/summary.txt", resolve("/work/project", "reports/summary.txt")],
    ["/tmp/../tmp/process-summary.txt", "/tmp/../tmp/process-summary.txt"],
  ])("forwards completion summary path %s as %s", (input, expected) => {
    const manager = {
      start: vi.fn(() => fakeProcess()),
    } as const;

    executeStart(
      {
        name: "tests",
        command: "pnpm test",
        completionSummaryFile: input,
      },
      manager as never,
      { cwd: "/work/project" } as never,
    );

    expect(manager.start).toHaveBeenCalledWith(
      "tests",
      "pnpm test",
      "/work/project",
      undefined,
      expected,
      expect.any(Object),
    );
  });

  it("byte-bounds structured process details", () => {
    const manager = {
      start: vi.fn(() =>
        fakeProcess({
          name: "🔥".repeat(120),
          command: '\\"'.repeat(10_000),
          cwd: `/${"🔥".repeat(1000)}`,
          stdoutFile: `/tmp/${"🔥".repeat(1000)}`,
          stderrFile: `/tmp/${"🔥".repeat(1000)}`,
        }),
      ),
    } as const;

    const result = executeStart(
      { name: "server", command: "echo ok" },
      manager as never,
      { cwd: process.cwd() } as never,
    );

    expect(Buffer.byteLength(JSON.stringify(result.details))).toBeLessThan(
      16 * 1024,
    );
    expect(
      Buffer.byteLength(result.details.process?.command ?? ""),
    ).toBeLessThanOrEqual(192);
    expect(JSON.stringify(result.details)).not.toContain("�");
  });

  it("does not report an already-exited process as started", () => {
    const manager = {
      start: vi.fn(() =>
        fakeProcess({
          pid: -1,
          status: "exited",
          endTime: START_TIME,
          exitCode: -1,
          success: false,
        }),
      ),
    } as const;

    const result = executeStart(
      { name: "server", command: "pnpm dev" },
      manager as never,
      { cwd: process.cwd() } as never,
    );

    expect(result.details.success).toBe(false);
    expect(result.details.message).toContain("exited during startup");
  });

  it("rejects commands that escape process-group supervision", () => {
    const manager = { start: vi.fn() } as const;

    const daemonResult = executeStart(
      { name: "daemon", command: "setsid sleep 600 >/dev/null 2>&1 &" },
      manager as never,
      { cwd: process.cwd() } as never,
    );
    const detachedResult = executeStart(
      { name: "compose", command: "docker compose up -d api" },
      manager as never,
      { cwd: process.cwd() } as never,
    );
    const wrappedResult = executeStart(
      { name: "compose", command: "env docker compose up -d api" },
      manager as never,
      { cwd: process.cwd() } as never,
    );
    const daemonModeResult = executeStart(
      { name: "gunicorn", command: "gunicorn --daemon app:server" },
      manager as never,
      { cwd: process.cwd() } as never,
    );
    const nestedResult = executeStart(
      { name: "escape", command: "bash -c -- 'setsid -f sleep 600'" },
      manager as never,
      { cwd: process.cwd() } as never,
    );

    expect(daemonResult.details.success).toBe(false);
    expect(daemonResult.details.message).toContain("stay in the foreground");
    expect(detachedResult.details.success).toBe(false);
    expect(wrappedResult.details.success).toBe(false);
    expect(daemonModeResult.details.success).toBe(false);
    expect(nestedResult.details.success).toBe(false);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it.each([
    "pnpm exec setsid sleep 30",
    "npm exec -- setsid sleep 30",
    "npx --no-install gunicorn --daemon app:server",
    "pnpm exec docker run -d nginx",
    "env corepack pnpm --dir 'some directory' exec docker compose up -d",
    "npm exec --package tool -- docker run --detach nginx",
    "npx --cache 'some directory' -p tool docker run -d nginx",
  ])("rejects detached package executions before spawning: %s", (command) => {
    const manager = { start: vi.fn() };
    const result = executeStart(
      { name: "test", command },
      manager as never,
      { cwd: process.cwd() } as never,
    );
    expect(result.details.success).toBe(false);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it.each([
    "pnpm exec sleep 30",
    "npm exec -- echo setsid --detach",
    "npx --package setsid echo --detach",
    "env pnpm --dir setsid exec docker run nginx",
    "pnpm exec docker run alpine echo --detach",
    "npx --no-install gunicorn app:server",
    "npm exec --package setsid -- docker compose up",
  ])("accepts foreground package executions: %s", (command) => {
    const manager = { start: vi.fn(() => fakeProcess()) };
    const result = executeStart(
      { name: "test", command },
      manager as never,
      { cwd: process.cwd() } as never,
    );
    expect(result.details.success).toBe(true);
    expect(manager.start).toHaveBeenCalledOnce();
  });

  it("surfaces a duplicate live name as an actionable failure", () => {
    const manager = {
      start: vi.fn().mockImplementation(() => {
        throw new Error(
          'A live process is already named "server" (proc_1); stop it first or choose a different name',
        );
      }),
    } as const;

    const result = executeStart(
      { name: "server", command: "pnpm dev" },
      manager as never,
      { cwd: process.cwd() } as never,
    );

    expect(result.details.success).toBe(false);
    expect(result.details.message).toContain("already named");
    expect(result.details.message).toContain("proc_1");
  });

  it("returns a friendly error when process startup throws", () => {
    const manager = {
      start: vi.fn().mockImplementation(() => {
        throw new Error("Unable to resolve shell executable");
      }),
    } as const;

    const result = executeStart(
      { name: "server", command: "pnpm dev" },
      manager as never,
      { cwd: process.cwd() } as never,
    );

    expect(result.details.success).toBe(false);
    expect(result.details.message).toContain("Failed to start process");
    expect(result.details.message).toContain("resolve shell executable");
  });
});
