import type { ExecuteResult } from "../../constants";
import type { ProcessManager } from "../../manager";
import { sanitizeLine } from "../../utils";
import { lookupProcess } from "../process-details";

export async function executeKill(
  params: { id?: string },
  manager: ProcessManager,
): Promise<ExecuteResult> {
  const reply = (success: boolean, message: string): ExecuteResult => ({
    content: [{ type: "text", text: message }],
    details: { action: "kill", success, message },
  });
  const proc = lookupProcess(params.id, manager);
  if (typeof proc === "string") return reply(false, proc);
  const label = `"${sanitizeLine(proc.name)}" (${proc.id})`;
  if (proc.status !== "running")
    return reply(true, `Process ${label} already ${proc.status}`);
  const result = await manager.kill(proc.id);
  return result.ok
    ? reply(true, `Terminated ${label}`)
    : reply(
        false,
        `Could not confirm termination of ${label}: ${result.reason}`,
      );
}
