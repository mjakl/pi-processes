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
    logFile: "/tmp/proc_1.log",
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
    const env = manager.start.mock.calls[0][4];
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
          logFile: `/tmp/${"🔥".repeat(1000)}`,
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
