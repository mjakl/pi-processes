import { StringEnum } from "@earendil-works/pi-ai";
import type {
  AgentToolResult,
  ExtensionAPI,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { ProcessesDetails } from "../constants";
import type { ProcessManager } from "../manager";
import { formatTimestamp, sanitizeLine } from "../utils";
import { executeAction } from "./actions";
import { DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS } from "./actions/wait";
import { getPromptGuidelines } from "./guidelines";
import { ToolBody, ToolCallHeader, ToolFooter } from "./tool-rendering";

const PROCESS_ACTIONS = ["start", "wait", "output", "kill"] as const;
const WAIT_UNTIL = ["exit", "output"] as const;

type ProcessAction = (typeof PROCESS_ACTIONS)[number];
type WaitUntilParam = (typeof WAIT_UNTIL)[number];
interface ProcessesParamsType {
  action: ProcessAction;
  command?: string;
  name?: string;
  id?: string;
  until?: WaitUntilParam;
  pattern?: string;
  timeoutSeconds?: number;
  completionSummaryFile?: string;
}

type OptionalParam = Exclude<keyof ProcessesParamsType, "action">;

const ALLOWED_PARAMS: Record<ProcessAction, ReadonlySet<OptionalParam>> = {
  start: new Set(["command", "name", "completionSummaryFile"]),
  wait: new Set(["id", "until", "pattern", "timeoutSeconds"]),
  output: new Set(["id"]),
  kill: new Set(["id"]),
};
const OPTIONAL_PARAMS: OptionalParam[] = [
  "command",
  "name",
  "id",
  "until",
  "pattern",
  "timeoutSeconds",
  "completionSummaryFile",
];

function createProcessesParams() {
  const actionDescription =
    "start: launch; wait: block; output: read recent output; kill: stop (SIGTERM then SIGKILL).";

  return Type.Object(
    {
      action: StringEnum(PROCESS_ACTIONS, { description: actionDescription }),
      command: Type.Optional(
        Type.String({
          description: "For start (required): foreground shell command.",
          minLength: 1,
          maxLength: 20_000,
        }),
      ),
      name: Type.Optional(
        Type.String({
          description: "For start (required): friendly process name.",
          minLength: 1,
          maxLength: 120,
        }),
      ),
      id: Type.Optional(
        Type.String({
          description: "For wait/output/kill (required): exact ID or name.",
          minLength: 1,
          maxLength: 120,
        }),
      ),
      until: Type.Optional(
        StringEnum(WAIT_UNTIL, {
          description:
            "For wait: stop waiting on exit (default) or matching output.",
        }),
      ),
      pattern: Type.Optional(
        Type.String({
          description:
            "For wait until='output' (required): case-insensitive substring.",
          minLength: 1,
          maxLength: 200,
        }),
      ),
      timeoutSeconds: Type.Optional(
        Type.Integer({
          description: `For wait: seconds to block (default ${DEFAULT_WAIT_SECONDS}).`,
          minimum: 1,
          maximum: MAX_WAIT_SECONDS,
        }),
      ),

      completionSummaryFile: Type.Optional(
        Type.String({
          description:
            "For start: UTF-8 file for completion reports (relative to process cwd or absolute).",
          minLength: 1,
        }),
      ),
    },
    { additionalProperties: false },
  );
}

function validateParams(params: ProcessesParamsType): void {
  const actions: readonly string[] = PROCESS_ACTIONS;
  if (!actions.includes(params.action)) {
    throw new Error(
      `Unknown process action: ${sanitizeLine(String(params.action))}`,
    );
  }

  for (const field of Object.keys(params)) {
    if (
      field !== "action" &&
      !OPTIONAL_PARAMS.includes(field as OptionalParam)
    ) {
      throw new Error(`Unknown process parameter: ${sanitizeLine(field)}`);
    }
  }

  const allowed = ALLOWED_PARAMS[params.action];
  for (const field of OPTIONAL_PARAMS) {
    if (params[field] !== undefined && !allowed.has(field)) {
      const validActions = PROCESS_ACTIONS.filter((action) =>
        ALLOWED_PARAMS[action].has(field),
      );
      throw new Error(
        `Parameter "${field}" is not valid for ${params.action}; use it only with ${validActions.join("/")}`,
      );
    }
  }

  validateOptionalText(params.name, "name", 120);
  validateOptionalText(params.command, "command", 20_000);
  validateOptionalText(params.id, "id", 120);
  validateOptionalText(params.pattern, "pattern", 200);
  validateOptionalString(params.completionSummaryFile, "completionSummaryFile");
  if (params.until !== undefined && !WAIT_UNTIL.includes(params.until)) {
    throw new Error('Parameter "until" must be "exit" or "output"');
  }
  validateSeconds(params.timeoutSeconds, "timeoutSeconds", MAX_WAIT_SECONDS);
  if (params.action === "start") {
    requireText(params.name, "name");
    requireText(params.command, "command");
    if (params.completionSummaryFile !== undefined) {
      requireText(params.completionSummaryFile, "completionSummaryFile");
    }
  }
  if (params.action === "wait") {
    if (params.until === "output") {
      requireText(params.pattern, "pattern");
    } else if (params.pattern !== undefined) {
      throw new Error('Parameter "pattern" requires until="output"');
    }
  }
  if (
    params.action === "wait" ||
    params.action === "output" ||
    params.action === "kill"
  ) {
    requireText(params.id, "id");
  }
}

function validateSeconds(
  value: number | undefined,
  field: string,
  maximum: number,
): void {
  if (value === undefined) return;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > maximum
  ) {
    throw new Error(
      `Parameter "${field}" must be a whole number of seconds between 1 and ${maximum}`,
    );
  }
}

function validateOptionalText(
  value: unknown,
  field: string,
  maxLength: number,
): void {
  if (value === undefined) return;
  if (typeof value !== "string" || value.length > maxLength) {
    throw new Error(
      `Parameter "${field}" must be a string no longer than ${maxLength} characters`,
    );
  }
}

function validateOptionalString(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`Parameter "${field}" must be a string`);
  }
}

function requireText(value: string | undefined, field: string): void {
  if (!value?.trim()) {
    throw new Error(`Missing required parameter: ${field}`);
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error("Process action cancelled");
  error.name = "AbortError";
  throw error;
}

export function setupProcessesTools(
  pi: ExtensionAPI,
  manager: ProcessManager,
  options: { defaultWait: boolean } = { defaultWait: false },
) {
  const ProcessesParams = createProcessesParams();

  pi.registerTool<typeof ProcessesParams, ProcessesDetails>({
    name: "process",
    label: "Process",
    description: `Run supervised background processes. Use start for commands that must keep running while you continue (servers, watchers, Pi workers/subagents, or jobs too long to block on); use bash for ordinary commands, builds, tests, and installs. Commands must stay in the foreground: no &, nohup, setsid, or detach flags. Processes stop when the session ends.
Never poll with output. Use wait for matching output or completion. A wait timeout leaves the process running. ${options.defaultWait ? "Wait for required results before ending this run." : "You are notified on exit; end your turn if no independent work remains."}`,
    promptSnippet:
      "Run and supervise servers, watchers, workers, and long jobs with asynchronous notifications or explicit waiting",
    executionMode: "sequential",

    promptGuidelines: getPromptGuidelines(),

    parameters: ProcessesParams,

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      throwIfAborted(signal);
      validateParams(params as ProcessesParamsType);
      const result = await executeAction(
        params as ProcessesParamsType,
        manager,
        ctx,
        signal,
        options,
      );
      if (!result.details.success) {
        throw new Error(sanitizeLine(result.details.message));
      }
      return result;
    },

    renderCall(rawArgs, theme: Theme) {
      const args = rawArgs as ProcessesParamsType;
      const longArgs: Array<{ label?: string; value: string }> = [];
      const optionArgs: Array<{ label: string; value: string }> = [];
      let mainArg: string | undefined;

      if (args.action === "start") {
        if (args.name) {
          mainArg = `"${args.name}"`;
        }

        if (args.command) {
          if (!mainArg && args.command.length <= 60) {
            mainArg = args.command;
          } else if (args.command.length <= 60) {
            optionArgs.push({ label: "command", value: args.command });
          } else {
            longArgs.push({ label: "command", value: args.command });
          }
        }
      }

      if (
        (args.action === "output" ||
          args.action === "kill" ||
          args.action === "wait") &&
        args.id
      ) {
        mainArg = args.id;
      }

      if (args.action === "wait") {
        optionArgs.push({ label: "until", value: args.until ?? "exit" });
        if (args.pattern) {
          optionArgs.push({ label: "pattern", value: args.pattern });
        }
        if (args.timeoutSeconds !== undefined) {
          optionArgs.push({
            label: "timeout",
            value: `${args.timeoutSeconds}s`,
          });
        }
      }

      return new ToolCallHeader(
        {
          toolName: "Process",
          action: args.action,
          mainArg,
          optionArgs,
          longArgs,
        },
        theme,
      );
    },

    renderResult(
      result: AgentToolResult<ProcessesDetails>,
      options: ToolRenderResultOptions,
      theme: Theme,
    ) {
      const { details } = result;

      if (
        !details ||
        typeof details.action !== "string" ||
        typeof details.success !== "boolean" ||
        typeof details.message !== "string"
      ) {
        const text = result.content[0];
        return new Text(
          text?.type === "text" && text.text ? text.text : "No result",
          0,
          0,
        );
      }

      const fields: Array<
        { label: string; value: string; showCollapsed?: boolean } | Text
      > = [];

      if (!details.success) {
        fields.push({
          label: "Error",
          value: theme.fg("error", details.message),
          showCollapsed: true,
        });
      } else if (details.action === "start" && details.process) {
        const process = details.process;
        fields.push({
          label: "Status",
          value:
            theme.fg("success", "Started") +
            ` ${theme.fg("accent", `"${sanitizeLine(process.name)}"`)} (${process.id}, PID: ${process.pid})`,
          showCollapsed: true,
        });
        fields.push({
          label: "Started at",
          value: theme.fg("muted", formatTimestamp(process.startTime)),
          showCollapsed: true,
        });
      } else if (details.action === "wait" && details.wait) {
        const wait = details.wait;
        const tone =
          wait.reason === "matched"
            ? "success"
            : wait.reason === "timeout"
              ? "warning"
              : "accent";
        fields.push({
          label: "Waited",
          value: `${theme.fg(tone, wait.reason)} after ${wait.waitedSeconds}s`,
          showCollapsed: true,
        });
        fields.push({
          label: "Result",
          value: theme.fg("muted", sanitizeLine(details.message)),
          showCollapsed: true,
        });
        if (wait.line) {
          fields.push({
            label: "Match",
            value: sanitizeLine(wait.line),
            showCollapsed: true,
          });
        }
      } else if (details.action === "output" && Array.isArray(details.output)) {
        fields.push({
          label: "Output",
          value:
            details.output
              .slice(options.expanded ? -20 : -2)
              .map(sanitizeLine)
              .join("\n") || "(empty)",
          showCollapsed: true,
        });
      } else {
        fields.push({
          label: "Result",
          value: details.message,
          showCollapsed: true,
        });
      }

      const footerItems: Array<{
        label: string;
        value: string;
        tone: "accent" | "success" | "error" | "warning" | "muted";
      }> = [];
      if (!details.success) {
        footerItems.push({
          label: "status",
          value: "error",
          tone: "error",
        });
      }
      const footer =
        footerItems.length > 0
          ? new ToolFooter(theme, { items: footerItems })
          : undefined;

      return new ToolBody({ fields, footer }, options, theme);
    },
  });
}
