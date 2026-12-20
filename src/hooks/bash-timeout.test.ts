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

  it.each([300, 1200])("keeps an explicit %is timeout", async (timeout) => {
    const { call } = setupHarness(300);
    const event = {
      toolCallId: "injected",
      toolName: "bash",
      input: { command: "pnpm build", timeout },
    };

    await call("tool_call", event);

    expect(event.input.timeout).toBe(timeout);
    expect(await call("tool_result", timedOut(timeout))).toBeUndefined();
  });

  it("ignores other tools", async () => {
    const { call } = setupHarness(300);
    const event = { toolName: "read", input: { path: "a.ts" } };

    await call("tool_call", event);

    expect(event.input).not.toHaveProperty("timeout");
  });

  it.each([
    "tui",
    "rpc",
    "print",
    "json",
  ] as const)("routes a timed-out command to the process tool in %s", async (mode) => {
    const { call } = setupHarness(300);

    await call("tool_call", {
      toolCallId: "injected",
      toolName: "bash",
      input: {},
    });
    const result = (await call("tool_result", timedOut(300), mode)) as {
      content: Array<{ type: string; text: string }>;
    };

    expect(result.content[0].text).toContain("Command timed out after 300");
    expect(result.content[0].text).toContain('action: "start"');
    expect(result.content[0].text).toContain("automatic exit report");
  });

  async function injectedResult(
    text: string,
    structuredContent?: unknown,
    timeout = 300,
  ) {
    const { call } = setupHarness(timeout);
    await call("tool_call", {
      toolCallId: "injected",
      toolName: "bash",
      input: {},
    });
    return call("tool_result", {
      toolCallId: "injected",
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text }],
      structuredContent,
    });
  }

  const status = "Command timed out after 300 seconds";
  const descendantNote =
    ". The shell exited with code 7 after 0.2 seconds, but background processes it started kept writing output until the timeout.";

  it.each([
    [1, "Command timed out after 1 seconds"],
    [300, `output\n\n${status}${descendantNote}`],
  ] as const)("recognizes Pi's %is timeout footer", async (timeout, text) => {
    const result = await injectedResult(text, undefined, timeout);
    expect(result).toMatchObject({
      content: [
        { text: expect.stringContaining(`${text}\n\nIf this command`) },
      ],
    });
  });

  it("leaves a completed command's structured exit intact even with a printed timeout footer", async () => {
    const result = await injectedResult(status, {
      exit_code: 7,
      output: status,
      truncated: false,
      wall_time_seconds: 0.1,
    });
    // Pi discards structuredContent if a hook returns replacement content alone.
    expect(result).toBeUndefined();
  });

  it.each([
    "Command exited with code 1",
    `${status}\nordinary output\n\nCommand exited with code 7`,
    `${status}\n\nCommand aborted`,
    `log: ${status}`,
    `${status}. The shell exited unexpectedly.`,
    "Command timed out after 1 seconds",
  ])("ignores non-injected status or logged text: %s", async (text) => {
    expect(await injectedResult(text)).toBeUndefined();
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
