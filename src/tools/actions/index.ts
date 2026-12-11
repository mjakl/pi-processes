import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExecuteResult, WaitUntil } from "../../constants";
import type { ProcessManager } from "../../manager";
import { sanitizeLine } from "../../utils";
import { executeKill } from "./kill";
import { executeOutput } from "./output";
import { executeStart } from "./start";
import { executeWait } from "./wait";

interface ActionParams {
  action: string;
  command?: string;
  name?: string;
  id?: string;
  until?: WaitUntil;
  pattern?: string;
  timeoutSeconds?: number;
  completionSummaryFile?: string;
}

export async function executeAction(
  params: ActionParams,
  manager: ProcessManager,
  ctx: ExtensionContext,
  signal?: AbortSignal,
  options: { defaultWait: boolean } = { defaultWait: false },
): Promise<ExecuteResult> {
  switch (params.action) {
    case "start":
      return executeStart(params, manager, ctx, options);
    case "wait":
      return executeWait(params, manager, signal);
    case "output":
      return executeOutput(params, manager);
    case "kill":
      return executeKill(params, manager);
    default: {
      const action = sanitizeLine(params.action);
      return {
        content: [{ type: "text", text: `Unknown action: ${action}` }],
        details: {
          action,
          success: false,
          message: `Unknown action: ${action}`,
        },
      };
    }
  }
}
