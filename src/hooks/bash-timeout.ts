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

// Pi emits the status alone or after a blank line. Newer hosts may also
// report that the shell exited before its descendants stopped writing.
const TIMEOUT_FOOTER =
  /(?:^|\n\n)Command timed out after (\d+(?:\.\d+)?) seconds(?:\. The shell exited with code \d+ after \d+(?:\.\d+)? seconds, but background processes it started kept writing output until the timeout\.)?$/;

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

  pi.on("tool_result", async (event) => {
    if (
      !injected.delete(event.toolCallId) ||
      event.toolName !== "bash" ||
      !event.isError
    )
      return;
    if (!pi.getActiveTools().includes("process")) return;

    // A nonzero exit is also an error. Replacing its content would discard
    // the structured result that codemode needs, even if stdout looks like a timeout.
    const { content, structuredContent } = event;
    if (
      structuredContent &&
      typeof structuredContent === "object" &&
      "exit_code" in structuredContent
    )
      return;

    const last = content.at(-1);
    if (
      last?.type !== "text" ||
      TIMEOUT_FOOTER.exec(last.text)?.[1] !== String(timeoutSeconds)
    )
      return;

    return {
      content: [
        ...content.slice(0, -1),
        {
          ...last,
          text: `${last.text}\n\nIf this command is meant to keep running, or needs longer, start it with the process tool instead; bash blocks the conversation. Do independent work, then end your turn. The agent gets an automatic exit report. process({ action: "start", name: "<name>", command: "<command>" })`,
        },
      ],
    };
  });
}
