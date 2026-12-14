import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  setupCommands: vi.fn(),
  setupHooks: vi.fn(),
  setupTools: vi.fn(),
}));

vi.mock("./commands", () => ({
  setupProcessesCommands: mocks.setupCommands,
}));
vi.mock("./hooks", () => ({ setupProcessesHooks: mocks.setupHooks }));
vi.mock("./tools", () => ({ setupProcessesTools: mocks.setupTools }));
vi.mock("./manager", () => ({
  ProcessManager: class ProcessManager {},
}));

import extension from "./index";

describe("extension entrypoint", () => {
  it("registers the same process tool without mode-specific options", async () => {
    const pi = {} as never;
    await extension(pi);
    expect(mocks.setupTools).toHaveBeenCalledTimes(1);
    expect(mocks.setupTools).toHaveBeenCalledWith(pi, expect.anything());
  });
});
