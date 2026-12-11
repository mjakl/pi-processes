import { describe, expect, it, vi } from "vitest";
import type { ProcessManager } from "../manager";
import { setupProcessesTools } from "./index";

interface CapturedTool {
  description: string;
  executionMode: string;
  promptGuidelines: string[];
  parameters: {
    properties: Record<string, unknown> & {
      action: { type: string; enum: string[]; anyOf?: unknown };
    };
  };
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: { cwd: string },
  ) => Promise<unknown>;
  renderResult: (
    result: Record<string, unknown>,
    options: { expanded: boolean; isPartial: boolean },
    theme: { fg: (_color: string, text: string) => string },
  ) => { render: (width: number) => string[] };
}

function captureTool(
  manager: ProcessManager,
  defaultWait = false,
): CapturedTool {
  let captured: CapturedTool | undefined;
  setupProcessesTools(
    {
      registerTool: (tool: CapturedTool) => {
        captured = tool;
      },
    } as never,
    manager,
    { defaultWait },
  );
  if (!captured) throw new Error("Tool was not registered");
  return captured;
}

describe("process tool contract", () => {
  it("uses a Google-compatible string enum for actions", () => {
    const tool = captureTool({} as ProcessManager);
    const action = tool.parameters.properties.action;

    expect(action.type).toBe("string");
    expect(action.enum).toEqual(["start", "wait", "output", "kill"]);
    expect(Object.keys(tool.parameters.properties).sort()).toEqual(
      [
        "action",
        "command",
        "name",
        "completionSummaryFile",
        "id",
        "until",
        "pattern",
        "timeoutSeconds",
      ].sort(),
    );
    expect(action.anyOf).toBeUndefined();
    expect(tool.executionMode).toBe("sequential");
  });

  it("exposes the same four-action schema in every mode", () => {
    const interactive = captureTool({} as ProcessManager);
    const noninteractive = captureTool({} as ProcessManager, true);

    expect(interactive.parameters.properties.action.enum).toContain("wait");
    expect(noninteractive.parameters.properties.action.enum).toContain("wait");
    expect("until" in interactive.parameters.properties).toBe(true);
    expect("until" in noninteractive.parameters.properties).toBe(true);
    expect("completionSummaryFile" in interactive.parameters.properties).toBe(
      true,
    );
    expect(
      "completionSummaryFile" in noninteractive.parameters.properties,
    ).toBe(true);
    expect(interactive.parameters).toEqual(noninteractive.parameters);
    expect(noninteractive.description).toContain("before ending this run");
    expect(interactive.promptGuidelines).toEqual(
      noninteractive.promptGuidelines,
    );
  });

  it("keeps the static contract compact", () => {
    const tool = captureTool({} as ProcessManager);
    expect(tool.promptGuidelines).toHaveLength(1);
    expect(tool.promptGuidelines[0].length).toBeLessThanOrEqual(360);
    expect(tool.description.length).toBeLessThanOrEqual(680);
  });

  it.each([
    [{ action: "start", name: "tests" }, "Missing required parameter: command"],
    [
      {
        action: "start",
        name: "tests",
        command: "pnpm test",
        timeoutSeconds: 30,
      },
      'Parameter "timeoutSeconds" is not valid for start; use it only with wait',
    ],
    [
      { action: "wait", id: "tests", completionSummaryFile: "summary.txt" },
      'Parameter "completionSummaryFile" is not valid for wait; use it only with start',
    ],
  ] as const)("reports how to correct %o", async (params, error) => {
    const tool = captureTool({} as ProcessManager);
    await expect(
      tool.execute("call", params, undefined, undefined, {
        cwd: process.cwd(),
      }),
    ).rejects.toThrow(error);
  });

  it.each([
    false,
    true,
  ])("accepts completion summaries with defaultWait=%s", async (defaultWait) => {
    const interactiveManager = {
      start: vi.fn(() => ({
        id: "proc_1",
        name: "tests",
        pid: 123,
        command: "pnpm test",
        cwd: process.cwd(),
        startTime: Date.now(),
        endTime: null,
        status: "running",
        exitCode: null,
        success: null,
        logFile: "/tmp/proc_1.log",
      })),
    } as unknown as ProcessManager;
    const interactive = captureTool(interactiveManager, defaultWait);
    const params = {
      action: "start",
      name: "tests",
      command: "pnpm test",
      completionSummaryFile: "summary.txt",
    };

    await interactive.execute("call", params, undefined, undefined, {
      cwd: "/work/project",
    });
    expect(interactiveManager.start).toHaveBeenCalledWith(
      "tests",
      "pnpm test",
      "/work/project",
      "/work/project/summary.txt",
      expect.any(Object),
    );
  });

  it("rejects blank required and action-irrelevant parameters", async () => {
    const manager = {
      start: vi.fn(),
      list: vi.fn(),
    } as unknown as ProcessManager;
    const tool = captureTool(manager);

    await expect(
      tool.execute(
        "call-1",
        { action: "start", name: " ", command: "pnpm dev" },
        undefined,
        undefined,
        { cwd: process.cwd() },
      ),
    ).rejects.toThrow("Missing required parameter: name");
    await expect(
      tool.execute(
        "call-2",
        { action: "output", command: "irrelevant" },
        undefined,
        undefined,
        { cwd: process.cwd() },
      ),
    ).rejects.toThrow('Parameter "command" is not valid for output');
    await expect(
      tool.execute(
        "call-3",
        { action: "output", injected: true },
        undefined,
        undefined,
        { cwd: process.cwd() },
      ),
    ).rejects.toThrow("Unknown process parameter: injected");
    expect(manager.start).not.toHaveBeenCalled();
    expect(manager.list).not.toHaveBeenCalled();
  });

  it("keeps wait parameters consistent with the requested condition", async () => {
    const manager = {
      resolve: vi.fn(() => ({ ok: true, info: { id: "proc_1" } })),
      waitFor: vi.fn(async () => ({
        reason: "timeout",
        info: {
          id: "proc_1",
          name: "server",
          command: "pnpm dev",
          status: "running",
          startTime: Date.now(),
          endTime: null,
          exitCode: null,
          success: null,
        },
        recentOutput: [],
      })),
    } as unknown as ProcessManager;
    const tool = captureTool(manager, true);
    const call = (params: Record<string, unknown>) =>
      tool.execute("call", params, undefined, undefined, {
        cwd: process.cwd(),
      });

    await expect(call({ action: "wait" })).rejects.toThrow(
      "Missing required parameter: id",
    );
    await expect(
      call({ action: "wait", id: "server", until: "output" }),
    ).rejects.toThrow("Missing required parameter: pattern");
    await expect(
      call({ action: "wait", id: "server", pattern: "ready" }),
    ).rejects.toThrow('Parameter "pattern" requires until="output"');
    await expect(
      call({ action: "wait", id: "server", timeoutSeconds: 4000 }),
    ).rejects.toThrow('Parameter "timeoutSeconds"');
    await expect(call({ action: "output", pattern: "ready" })).rejects.toThrow(
      'Parameter "pattern" is not valid for output',
    );
    expect(manager.waitFor).not.toHaveBeenCalled();

    await call({ action: "wait", id: "server", timeoutSeconds: 5 });
    expect(manager.waitFor).toHaveBeenCalledWith(
      "proc_1",
      expect.objectContaining({ until: "exit", timeoutMs: 5000 }),
    );
  });

  it("throws for operational failures so Pi marks the result as an error", async () => {
    const manager = {
      resolve: vi.fn(() => ({ ok: false, reason: "not_found" })),
      list: vi.fn(() => []),
    } as unknown as ProcessManager;
    const tool = captureTool(manager);

    await expect(
      tool.execute(
        "call-1",
        { action: "kill", id: "missing" },
        undefined,
        undefined,
        { cwd: process.cwd() },
      ),
    ).rejects.toThrow("Process not found: missing");
  });

  it("renders Pi-generated operational errors from text content", () => {
    const tool = captureTool({} as ProcessManager);
    const rendered = tool
      .renderResult(
        {
          content: [{ type: "text", text: "Process not found: missing" }],
          details: {},
        },
        { expanded: true, isPartial: false },
        { fg: (_color: string, text: string) => text },
      )
      .render(80)
      .join("\n");

    expect(rendered).toContain("Process not found: missing");
    expect(rendered).not.toContain("undefined");
  });

  it("does not dispatch an already-aborted action", async () => {
    const manager = { list: vi.fn() } as unknown as ProcessManager;
    const tool = captureTool(manager);
    const controller = new AbortController();
    controller.abort();

    await expect(
      tool.execute(
        "call-1",
        { action: "output" },
        controller.signal,
        undefined,
        {
          cwd: process.cwd(),
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(manager.list).not.toHaveBeenCalled();
  });
});
