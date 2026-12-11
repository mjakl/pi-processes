import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ProcessInfo, WaitOutcome } from "../../constants";
import { executeWait } from "./wait";

const running: ProcessInfo = {
  id: "proc_1",
  name: "server",
  pid: 1234,
  command: "pnpm dev",
  cwd: process.cwd(),
  startTime: Date.now() - 5000,
  endTime: null,
  status: "running",
  exitCode: null,
  success: null,
  logFile: "/tmp/proc_1.log",
};

const exited: ProcessInfo = {
  ...running,
  status: "exited",
  endTime: Date.now(),
  exitCode: 1,
  success: false,
};

function fakeManager(outcome: WaitOutcome | null) {
  return {
    resolve: vi.fn(() => ({ ok: true, info: running })),
    waitFor: vi.fn(async () => outcome),
    get: vi.fn((): ProcessInfo | null => running),
    list: vi.fn(() => [running]),
  } as const;
}

function textOf(result: { content: Array<{ type: string; text?: string }> }) {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

describe("executeWait", () => {
  it("reports a matched pattern with the matching line", async () => {
    const manager = fakeManager({
      reason: "matched",
      info: running,
      line: "listening on http://localhost:3000",
      recentOutput: ["listening on http://localhost:3000"],
    });

    const result = await executeWait(
      { id: "server", until: "output", pattern: "listening on" },
      manager as never,
    );

    expect(result.details.success).toBe(true);
    expect(result.details.wait?.reason).toBe("matched");
    expect(result.details.message).toContain("listening on http://localhost");
    expect(textOf(result)).toContain("Recent output:");
  });

  it("reports when a matched process has already exited", async () => {
    const manager = fakeManager({
      reason: "matched",
      info: { ...exited, success: true, exitCode: 0 },
      line: "ready",
      recentOutput: [],
    });

    const result = await executeWait(
      { id: "server", until: "output", pattern: "ready" },
      manager as never,
    );

    expect(result.details.message).toContain("matched");
    expect(result.details.message).toContain("completed successfully");
  });

  it("reports an exit with its outcome", async () => {
    const manager = fakeManager({
      reason: "exited",
      info: exited,
      recentOutput: [],
    });

    const result = await executeWait({ id: "server" }, manager as never);

    expect(result.details.success).toBe(true);
    expect(result.details.wait?.reason).toBe("exited");
    expect(result.details.message).toContain("failed with exit code 1");
  });

  it("treats a timeout as a normal result that suggests waiting again", async () => {
    const manager = fakeManager({
      reason: "timeout",
      info: running,
      recentOutput: [],
    });

    const result = await executeWait(
      { id: "server", timeoutSeconds: 5 },
      manager as never,
    );

    expect(result.details.success).toBe(true);
    expect(result.details.wait?.reason).toBe("timeout");
    expect(result.details.message).toContain("is still running");
    expect(result.details.message).toContain(
      "keeping timeoutSeconds within your available execution time",
    );
  });

  it("says the process ended without finding the pattern", async () => {
    const manager = fakeManager({
      reason: "exited",
      info: exited,
      recentOutput: [],
    });

    const result = await executeWait(
      { id: "server", until: "output", pattern: "listening on" },
      manager as never,
    );

    expect(result.details.message).toContain('without finding "listening on"');
  });

  it.each([
    true,
    false,
  ])("bounds UTF-8 matching lines and serialized details (logs retained: %s)", async (retained) => {
    const line = `READY ${'\\"🔥'.repeat(100_000)}`;
    const manager = fakeManager({
      reason: "matched",
      info: { ...exited, name: "🔥".repeat(30_000) },
      line,
      recentOutput: [line],
    });
    if (!retained) manager.get.mockReturnValue(null);
    const result = await executeWait(
      { id: "server", until: "output", pattern: "READY" },
      manager as never,
    );
    expect(Buffer.byteLength(textOf(result))).toBeLessThanOrEqual(50 * 1024);
    expect(Buffer.byteLength(result.details.message)).toBeLessThanOrEqual(2048);
    expect(
      Buffer.byteLength(result.details.wait?.line ?? ""),
    ).toBeLessThanOrEqual(500);
    expect(Buffer.byteLength(JSON.stringify(result.details))).toBeLessThan(
      8 * 1024,
    );
    expect(JSON.stringify(result)).not.toContain("�");
    expect(textOf(result)).toContain("failed with exit code 1");
    expect(textOf(result)).toContain("matched");
    expect(textOf(result)).toContain("Wait result truncated");
    expect(textOf(result).includes("/tmp/proc_1.log")).toBe(retained);
    expect(result.details.success).toBe(true);
  });

  it("caps a completed summary including the notice without hiding termination", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wait-summary-"));
    try {
      const file = join(dir, "summary.txt");
      writeFileSync(file, `${"🔥".repeat(128)}\n`.repeat(128));
      const manager = fakeManager({
        reason: "exited",
        info: { ...exited, status: "killed" },
        completionSummaryFile: file,
        recentOutput: [],
      });
      const result = await executeWait({ id: "server" }, manager as never);
      expect(Buffer.byteLength(textOf(result))).toBeLessThanOrEqual(50 * 1024);
      expect(textOf(result)).toContain("was terminated");
      expect(textOf(result)).toContain("Wait result truncated");
      expect(textOf(result)).not.toContain("�");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("aborts when the wait is cancelled", async () => {
    const manager = fakeManager({ reason: "cancelled", info: running });

    await expect(
      executeWait({ id: "server" }, manager as never),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("names known processes when the id does not resolve", async () => {
    const manager = {
      resolve: vi.fn(() => ({ ok: false, reason: "not_found" })),
      list: vi.fn(() => [running]),
    } as const;

    const result = await executeWait({ id: "web" }, manager as never);

    expect(result.details.success).toBe(false);
    expect(result.details.message).toContain('proc_1 ("server") [running]');
  });
});
