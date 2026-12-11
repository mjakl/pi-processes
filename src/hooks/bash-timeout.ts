/**
 * Bounds bash calls that set no timeout of their own, and turns the resulting
 * timeout into a pointer at the process tool.
 *
 * Pi's bash tool has no default timeout, so a command that turns out to be
 * long-running blocks the agent forever. Guessing which commands those are from
 * their names does not work, so this hook does not guess: every unbounded bash
 * call gets a ceiling, and hitting it tells the agent where such work belongs.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TIMEOUT_MESSAGE = /Command timed out after (\d+) seconds/;

export function setupBashTimeout(pi: ExtensionAPI, timeoutSeconds = 300) {
  const injected = new Set<string>();
  // A blocked or aborted call may never produce a tool_result.
  const forgetPending = () => injected.clear();
  pi.on("agent_end", forgetPending);
  pi.on("session_shutdown", forgetPending);

  pi.on("tool_call", async (event) => {
    if (event.toolName !== "bash") return;
    if (!pi.getActiveTools().includes("process")) return;

    const existing = event.input.timeout;
    if (typeof existing === "number" && existing > 0) return;
    event.input.timeout = timeoutSeconds;
    injected.add(event.toolCallId);
  });

  pi.on("tool_result", async (event, ctx) => {
    if (
      !injected.delete(event.toolCallId) ||
      event.toolName !== "bash" ||
      !event.isError
    )
      return;
    if (!pi.getActiveTools().includes("process")) return;

    const content = event.content;
    const last = content.at(-1);
    if (last?.type !== "text" || !TIMEOUT_MESSAGE.test(last.text)) return;

    const nextStep =
      ctx.mode === "print" || ctx.mode === "json"
        ? "Then use process wait for required results before ending this run; a wait timeout leaves the process running."
        : "The managed process continues across turns and notifies the agent automatically. Normally, do independent work or end your turn; use process wait instead for explicit run-to-completion work or required results before this run ends.";

    return {
      content: [
        ...content.slice(0, -1),
        {
          ...last,
          text: `${last.text}\n\nIf this command is meant to keep running, or needs longer, start it with the process tool instead; bash blocks the conversation. ${nextStep} process({ action: "start", name: "<name>", command: "<command>" })`,
        },
      ],
    };
  });
}
