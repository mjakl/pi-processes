import { isAbsolute, resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ExecuteResult } from "../../constants";
import {
  analyzeBackgroundCommand,
  hasDetachedExecution,
} from "../../hooks/background-blocker";
import type { ProcessManager } from "../../manager";
import { formatTimestamp, sanitizeLine } from "../../utils";
import { compactProcessInfo } from "../process-details";

export const DEFAULT_READY_TIMEOUT_SECONDS = 60;
export const MAX_READY_TIMEOUT_SECONDS = 1800;

interface StartParams {
  name?: string;
  command?: string;
  readyPattern?: string;
  readyTimeoutSeconds?: number;
  completionSummaryFile?: string;
}

function resolveChildEnv(ctx: ExtensionContext): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const sessionValues = {
    PI_SESSION_ID: ctx.sessionManager?.getSessionId?.(),
    PI_SESSION_FILE: ctx.sessionManager?.getSessionFile?.(),
    PI_PROVIDER: ctx.model?.provider,
    PI_MODEL: ctx.model?.id,
    PI_REASONING_LEVEL: ctx.thinkingLevel,
  };
  for (const [key, value] of Object.entries(sessionValues)) {
    delete env[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }
  return env;
}

export function executeStart(
  params: StartParams,
  manager: ProcessManager,
  ctx: ExtensionContext,
  options: { defaultWait: boolean } = { defaultWait: false },
): ExecuteResult {
  if (!params.name?.trim()) {
    return {
      content: [{ type: "text", text: "Missing required parameter: name" }],
      details: {
        action: "start",
        success: false,
        message: "Missing required parameter: name",
      },
    };
  }
  if (!params.command?.trim()) {
    return {
      content: [{ type: "text", text: "Missing required parameter: command" }],
      details: {
        action: "start",
        success: false,
        message: "Missing required parameter: command",
      },
    };
  }

  if (
    analyzeBackgroundCommand(params.command) ||
    hasDetachedExecution(params.command)
  ) {
    const message =
      "Process commands must stay in the foreground; remove &, nohup, setsid, detach flags, or other daemonizing wrappers.";
    return {
      content: [{ type: "text", text: message }],
      details: {
        action: "start",
        success: false,
        message,
      },
    };
  }

  try {
    const readyPattern = params.readyPattern?.trim();
    const readyTimeoutSeconds =
      params.readyTimeoutSeconds ?? DEFAULT_READY_TIMEOUT_SECONDS;
    const proc = manager.start(
      params.name.trim(),
      params.command,
      ctx.cwd,
      readyPattern
        ? {
            pattern: readyPattern,
            timeoutMs: readyTimeoutSeconds * 1000,
          }
        : undefined,
      params.completionSummaryFile
        ? isAbsolute(params.completionSummaryFile)
          ? params.completionSummaryFile
          : resolve(ctx.cwd, params.completionSummaryFile)
        : undefined,
      resolveChildEnv(ctx),
    );
    if (proc.pid <= 0 || proc.status !== "running") {
      const message = "Failed to start process: process exited during startup";
      return {
        content: [{ type: "text", text: message }],
        details: {
          action: "start",
          success: false,
          message,
        },
      };
    }

    const startedAt = formatTimestamp(proc.startTime);
    const readyNextStep = options.defaultWait
      ? "Use process wait for required readiness or completion results before ending this run."
      : "Normally, if no independent work remains, give a short status update and end your turn; the process continues in the background. For explicit run-to-completion work, use process wait instead.";
    const nextStep = readyPattern
      ? `Readiness monitoring is armed for "${sanitizeLine(readyPattern)}" for ${readyTimeoutSeconds}s. You will be notified when it matches, times out, or the process exits first. ${readyNextStep}`
      : `You will be notified automatically when it ends. ${readyNextStep}`;
    const message = `Started "${sanitizeLine(proc.name)}" (${proc.id}, PID: ${proc.pid})\nStarted at: ${startedAt}\nLogs: ${proc.stdoutFile}\n${nextStep}`;
    return {
      content: [{ type: "text", text: message }],
      details: {
        action: "start",
        success: true,
        message,
        process: compactProcessInfo(proc),
      },
    };
  } catch (error) {
    const message =
      error instanceof Error
        ? `Failed to start process: ${sanitizeLine(error.message)}`
        : "Failed to start process";

    return {
      content: [{ type: "text", text: message }],
      details: {
        action: "start",
        success: false,
        message,
      },
    };
  }
}
