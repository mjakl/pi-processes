import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExecuteResult } from "../../constants";
import type { ProcessManager } from "../../manager";
import { sanitizeLine } from "../../utils";
import { executeKill } from "./kill";
import { executeOutput } from "./output";
import { executeStart } from "./start";

interface ActionParams {
  action: string;
  command?: string;
  name?: string;
  id?: string;
  completionSummaryFile?: string;
}

export async function executeAction(
  params: ActionParams,
  manager: ProcessManager,
  ctx: ExtensionContext,
): Promise<ExecuteResult> {
  switch (params.action) {
    case "start":
      return executeStart(params, manager, ctx);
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
