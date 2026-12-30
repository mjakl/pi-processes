import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { assert, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ManagerEvent } from "./constants";
import { setupProcessEndHook } from "./hooks/process-end";
import { ProcessManager } from "./manager";
import { executeStart } from "./tools/actions/start";

describe("ProcessManager (real processes)", () => {
  it.each([
    {
      scenario: "current session",
      ctx: {
        sessionManager: {
          getSessionId: () => "current-id",
          getSessionFile: () => "/current session/file.jsonl",
        },
        model: { provider: "current-provider", id: "current-model" },
        thinkingLevel: "high",
      },
      expected: [
        "current-id",
        "/current session/file.jsonl",
        "current-provider",
        "current-model",
        "high",
      ],
    },
    {
      scenario: "missing session fields",
      ctx: {},
      expected: ["unset", "unset", "unset", "unset", "unset"],
    },
  ])("starts the child with $scenario instead of inherited Pi values", async ({
    ctx,
    expected,
  }) => {
    const keys = [
      "PI_SESSION_ID",
      "PI_SESSION_FILE",
      "PI_PROVIDER",
      "PI_MODEL",
      "PI_REASONING_LEVEL",
    ];
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    for (const key of keys) vi.stubEnv(key, "stale");
    const manager = new ProcessManager();
    try {
      const started = executeStart(
        {
          name: "env-probe",
          command: keys
            .map((key) => `printf '%s\\n' "\${${key}-unset}"`)
            .join("; "),
        },
        manager,
        { cwd: process.cwd(), ...ctx } as never,
      );
      const proc = started.details.process;
      assert(proc, started.details.message);
      await vi.waitFor(() => expect(manager.get(proc.id)?.success).toBe(true), {
        timeout: 5000,
      });
      expect(manager.getOutput(proc.id)?.lines).toEqual(expected);
    } finally {
      manager.cleanup();
    }
  });

  it("ignores unchanged summaries but accepts a new report at the same path on failure", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-process-summary-reuse-"));
    const path = join(cwd, "summary.txt");
    const manager = new ProcessManager();
    const reports: string[] = [];
    try {
      setupProcessEndHook(
        {
          on: vi.fn(),
          getActiveTools: () => ["process"],
          sendMessage: (message: { content: string }) =>
            reports.push(message.content),
        } as unknown as ExtensionAPI,
        manager,
      );
      writeFileSync(path, "last run passed");
      manager.start("stale", "echo current failure; exit 7", cwd, path);
      await vi.waitFor(() => expect(reports).toHaveLength(1));
      expect(reports[0]).toContain("failed with exit code 7");
      expect(reports[0]).toContain("Recent output:\ncurrent failure");
      expect(reports[0]).not.toContain("last run passed");
      expect(readFileSync(path, "utf8")).toBe("last run passed");

      manager.start(
        "fresh",
        "echo noisy; printf 'progress\\rnew findings\\r\\n' > summary.txt; exit 9",
        cwd,
        path,
      );
      await vi.waitFor(() => expect(reports).toHaveLength(2));
      expect(reports[1]).toContain("failed with exit code 9");
      expect(reports[1]).toContain("Completion summary:\nnew findings");
      expect(reports[1]).not.toContain("Recent output:");
      // Two overlapping jobs cannot reliably attribute the same report.
      manager.start(
        "writer",
        "echo fresh > summary.txt; echo first",
        cwd,
        path,
      );
      manager.start("reader", "echo second; exit 1", cwd, path);
      await vi.waitFor(() => expect(reports).toHaveLength(4));
      expect(reports.slice(2)).toEqual(
        expect.arrayContaining([
          expect.stringContaining("Recent output:\nfirst"),
          expect.stringContaining("Recent output:\nsecond"),
        ]),
      );
      manager.cleanup();
      expect(readFileSync(path, "utf8")).toBe("fresh\n");
    } finally {
      manager.cleanup();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("reads a relative completion summary after descendants and logs close", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-process-summary-integration-"));
    const manager = new ProcessManager();
    try {
      const wrapper = join(cwd, "write-summary.sh");
      writeFileSync(
        wrapper,
        [
          "#!/usr/bin/env bash",
          "printf 'too early\\n' > summary.txt",
          "(sleep 0.3; printf 'integration summary\\n' > summary.txt) &",
          "exit 0",
          "",
        ].join("\n"),
      );
      chmodSync(wrapper, 0o700);
      const notification = new Promise<string>((resolve) => {
        setupProcessEndHook(
          {
            on: vi.fn(),
            getActiveTools: () => ["bash", "process"],
            sendMessage: (message: { content: string }) =>
              resolve(message.content),
          } as unknown as ExtensionAPI,
          manager,
        );
      });
      const started = executeStart(
        {
          name: "summary-probe",
          command: "./write-summary.sh",
          completionSummaryFile: "summary.txt",
        },
        manager,
        { cwd } as never,
      );
      expect(started.details.success).toBe(true);

      const content = await notification;
      expect(content).toContain("Completion summary:\nintegration summary");
      expect(content).not.toContain("too early");
    } finally {
      manager.cleanup();
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 20000);

  it("escalates a silent tool kill when SIGTERM is ignored", async () => {
    const manager = new ProcessManager({ killGraceMs: 50 });
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    try {
      const p = manager.start(
        "stubborn",
        `exec "${process.execPath}" -e 'process.on("SIGTERM", () => console.log("ignored")); console.log("armed"); setInterval(()=>{},1000)'`,
        process.cwd(),
      );
      await vi.waitFor(
        () => expect(manager.getOutput(p.id)?.lines).toContain("armed"),
        { timeout: 5000 },
      );
      expect(await manager.kill(p.id)).toMatchObject({
        ok: true,
        info: { status: "killed", exitSignal: "SIGKILL" },
      });
      expect(manager.getOutput(p.id)?.lines).toContain("ignored");
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "process_ended",
          triggerAgentTurn: false,
        }),
      );
    } finally {
      manager.cleanup();
    }
  });
});
