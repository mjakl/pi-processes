/**
 * Routing rules for the process tool. Pi appends these to the default system
 * prompt, and the agent-guidance hook re-adds them when a custom system prompt
 * replaces that section.
 */
export function getPromptGuidelines(): string[] {
  return [
    "Use process instead of bash for servers, watchers, builds, test suites, installs, or if duration is unclear. Never poll with list/output/logs; use automatic notifications or wait.",
  ];
}
