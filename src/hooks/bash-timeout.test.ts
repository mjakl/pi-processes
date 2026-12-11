import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { setupBashTimeout } from "./bash-timeout";

type Handler = (event: never, ctx: unknown) => Promise<unknown>;

function setupHarness(timeoutSeconds: number) {
  const handlers = new Map<string, Handler>();
  const getActiveTools = vi.fn(() => ["bash", "process"]);
  const pi = {
    getActiveTools,
    on: vi.fn((event: string, handler: Handler) => {
      handlers.set(event, handler);
    }),
  } as unknown as ExtensionAPI;

  setupBashTimeout(pi, timeoutSeconds);

  return {
    handlers,
    getActiveTools,
    call: (
      event: string,
      payload: unknown,
      mode: "tui" | "rpc" | "json" | "print" = "tui",
    ) => handlers.get(event)?.(payload as never, { mode }),
  };
}

const timedOut = (seconds: number) => ({
  toolCallId: "injected",
  toolName: "bash",
  isError: true,
  content: [
    {
      type: "text",
      text: `partial output\n\nCommand timed out after ${seconds} seconds`,
    },
  ],
});

describe("setupBashTimeout", () => {
  it("bounds bash calls that set no timeout", async () => {
    const { call } = setupHarness(300);
    const event = {
      toolCallId: "injected",
      toolName: "bash",
      input: { command: "pnpm dev" },
    };

    await call("tool_call", event);

    expect(event.input).toMatchObject({ timeout: 300 });
  });

  it("does not inject a timeout while process is inactive", async () => {
    const { call, getActiveTools } = setupHarness(300);
    getActiveTools.mockReturnValue(["bash"]);
    const event = {
      toolCallId: "injected",
      toolName: "bash",
      input: { command: "pnpm dev" },
    };

    await call("tool_call", event);

    expect(event.input).not.toHaveProperty("timeout");
  });

  it("does not rewrite a timeout result while process is inactive", async () => {
    const { call, getActiveTools } = setupHarness(300);
    await call("tool_call", {
      toolCallId: "injected",
      toolName: "bash",
      input: {},
    });
    getActiveTools.mockReturnValue(["bash"]);
    const event = timedOut(300);

    expect(await call("tool_result", event)).toBeUndefined();
    expect(event).toEqual(timedOut(300));
  });

  it("keeps a timeout the agent chose itself", async () => {
    const { call } = setupHarness(300);
    const event = {
      toolCallId: "injected",
      toolName: "bash",
      input: { command: "pnpm build", timeout: 1200 },
    };

    await call("tool_call", event);

    expect(event.input.timeout).toBe(1200);
    expect(await call("tool_result", timedOut(1200))).toBeUndefined();
  });

  it("ignores other tools", async () => {
    const { call } = setupHarness(300);
    const event = { toolName: "read", input: { path: "a.ts" } };

    await call("tool_call", event);

    expect(event.input).not.toHaveProperty("timeout");
  });

  it("routes a timed-out command to the process tool", async () => {
    const { call } = setupHarness(300);

    await call("tool_call", {
      toolCallId: "injected",
      toolName: "bash",
      input: {},
    });
    const result = (await call("tool_result", timedOut(300))) as {
      content: Array<{ type: string; text: string }>;
    };

    expect(result.content[0].text).toContain("Command timed out after 300");
    expect(result.content[0].text).toContain('action: "start"');
    expect(result.content[0].text).toContain(
      "notifies the agent automatically",
    );
  });

  it("points non-interactive timeouts at process wait", async () => {
    const { call } = setupHarness(300);

    await call("tool_call", {
      toolCallId: "injected",
      toolName: "bash",
      input: {},
    });
    const result = (await call("tool_result", timedOut(300), "json")) as {
      content: Array<{ type: string; text: string }>;
    };

    expect(result.content[0].text).toContain(
      "use process wait for required results",
    );
    expect(result.content[0].text).not.toContain(
      "notifies the agent automatically",
    );
  });

  it("leaves other bash failures untouched", async () => {
    const { call } = setupHarness(300);

    const result = await call("tool_result", {
      toolCallId: "injected",
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: "Command exited with code 1" }],
    });

    expect(result).toBeUndefined();
  });

  it.each([
    "agent_end",
    "session_shutdown",
  ])("forgets pending IDs on %s", async (endEvent) => {
    const { call } = setupHarness(300);
    const event = () => ({
      toolCallId: "injected",
      toolName: "bash",
      input: {},
    });
    await call("tool_call", event());
    await call("tool_result", { ...timedOut(300), isError: false });
    expect(await call("tool_result", timedOut(300))).toBeUndefined();
    await call("tool_call", event());
    await call(endEvent, {});
    expect(await call("tool_result", timedOut(300))).toBeUndefined();
  });
});
