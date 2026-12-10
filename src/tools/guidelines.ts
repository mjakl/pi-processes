/**
 * Routing rules for the process tool. Pi appends these to the default system
 * prompt, and the agent-guidance hook re-adds them when a custom system prompt
 * replaces that section.
 */
export function getPromptGuidelines(): string[] {
  return [
    "Use process for commands that must keep running while you continue: servers, watchers, Pi workers/subagents, and jobs too long to block on. Use bash for everything else, including ordinary builds, tests, and installs; bash calls are time-limited and will tell you when to switch. Never poll with list/output/logs; use automatic notifications or wait.",
  ];
}
