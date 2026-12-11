import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { assert, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ManagerEvent } from "./constants";
import { setupProcessEndHook } from "./hooks/process-end";
import { ProcessManager } from "./manager";
import { executeStart } from "./tools/actions/start";
import { executeWait } from "./tools/actions/wait";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
      expect(
        await manager.waitFor(proc.id, { until: "exit", timeoutMs: 5000 }),
      ).toMatchObject({ reason: "exited", info: { success: true } });
      expect(manager.getOutput(proc.id)?.lines).toEqual(expected);
    } finally {
      manager.cleanup();
    }
  });

  it.each([
    "notification",
    "wait",
  ])("reads a relative completion summary through %s after descendants and logs close", async (delivery) => {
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

      const result =
        delivery === "wait"
          ? await executeWait(
              { id: "summary-probe", timeoutSeconds: 5 },
              manager,
            )
          : undefined;
      const content =
        result?.content[0]?.type === "text"
          ? result.content[0].text
          : await notification;
      expect(content).toContain("Completion summary:\nintegration summary");
      const repeated = await executeWait({ id: "summary-probe" }, manager);
      expect(
        repeated.content[0]?.type === "text" ? repeated.content[0].text : "",
      ).toBe(content.split("\n\nThis is the automatic")[0]);
      expect(content).not.toContain("too early");
    } finally {
      manager.cleanup();
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 20000);

  it("waits for temporary server readiness and required tests, then stops the server", async () => {
    const manager = new ProcessManager();
    const events: ManagerEvent[] = [];
    manager.onEvent((event) => events.push(event));
    try {
      const server = manager.start(
        "server",
        "sleep 0.2; printf 'Listen'; sleep 0.2; printf 'ing on :3000\\n'; sleep 30",
        process.cwd(),
      );
      const ready = await executeWait(
        {
          id: server.id,
          until: "output",
          pattern: "LISTENING ON",
          timeoutSeconds: 5,
        },
        manager,
      );
      expect(ready.details.wait?.reason).toBe("matched");
      const tests = manager.start(
        "tests",
        "printf 'test failed\\n'; exit 7",
        process.cwd(),
      );
      const result = await executeWait(
        { id: tests.id, timeoutSeconds: 5 },
        manager,
      );
      expect(result.details.success).toBe(true);
      expect(result.details.message).toContain("failed with exit code 7");
      expect(manager.get(server.id)?.status).toBe("running");
      expect(await manager.kill(server.id)).toMatchObject({
        ok: true,
        info: { status: "killed" },
      });
      const stopped = await executeWait({ id: server.id }, manager);
      expect(stopped.details.message).toContain("was terminated");
      expect(
        events.some(
          (event) => event.type === "process_ended" && event.triggerAgentTurn,
        ),
      ).toBe(false);
    } finally {
      manager.cleanup();
    }
  }, 20000);

  it("matches a line that was still being written when first seen", async () => {
    const manager = new ProcessManager();
    try {
      const proc = manager.start(
        "split",
        "printf 'Listen'; sleep 0.4; printf 'ing on :3000\\n'; sleep 0.4; echo done",
        process.cwd(),
      );

      // The first scan sees "Listen" without its newline; the pattern only
      // completes in a later chunk without polling.
      expect(
        await manager.waitFor(proc.id, {
          until: "output",
          pattern: "listening on",
          timeoutMs: 5000,
        }),
      ).toMatchObject({ reason: "matched", line: "Listening on :3000" });
    } finally {
      manager.cleanup();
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
      expect(
        await manager.waitFor(p.id, {
          until: "output",
          pattern: "armed",
          timeoutMs: 5000,
        }),
      ).toMatchObject({ reason: "matched" });
      expect(await manager.kill(p.id)).toMatchObject({
        ok: true,
        info: { status: "killed" },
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

  it("scans a backlog instead of only its newest lines", async () => {
    const manager = new ProcessManager();
    try {
      const proc = manager.start(
        "backlog",
        "echo 'MARKER listening on :3000'; for i in $(seq 1 3000); do echo filler-$i; done; sleep 5",
        process.cwd(),
      );
      await delay(800);

      expect(
        await manager.waitFor(proc.id, {
          until: "output",
          pattern: "MARKER listening on",
          timeoutMs: 2000,
        }),
      ).toMatchObject({ reason: "matched" });
    } finally {
      manager.cleanup();
    }
  }, 20000);

  it("times out while a process keeps running, and can be aborted", async () => {
    const manager = new ProcessManager();
    try {
      const proc = manager.start("sleeper", "sleep 30", process.cwd());

      const started = Date.now();
      const timeout = await manager.waitFor(proc.id, {
        until: "exit",
        timeoutMs: 400,
      });
      expect(timeout).toMatchObject({ reason: "timeout" });
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);

      const controller = new AbortController();
      const pending = manager.waitFor(proc.id, {
        until: "output",
        pattern: "nope",
        timeoutMs: 10_000,
        abortSignal: controller.signal,
      });
      setTimeout(() => controller.abort(), 100);
      expect(await pending).toMatchObject({ reason: "cancelled" });
    } finally {
      manager.cleanup();
    }
  }, 20000);
});
