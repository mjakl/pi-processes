import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ProcessManager } from "../manager";
import { setupAgentGuidance } from "./agent-guidance";
import { setupBashTimeout } from "./bash-timeout";
import { setupCleanupHook } from "./cleanup";
import { setupMessageRenderer } from "./message-renderer";
import { setupProcessEndHook } from "./process-end";
import { setupProcessStatus } from "./process-status";

export function setupProcessesHooks(
  pi: ExtensionAPI,
  manager: ProcessManager,
): void {
  setupCleanupHook(pi, manager);
  setupProcessEndHook(pi, manager);
  setupProcessStatus(pi, manager);
  setupAgentGuidance(pi);

  setupBashTimeout(pi);
  setupMessageRenderer(pi);
}
