import type {
  CustomMessageEntryDraft,
  ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { type ManagerEvent, MESSAGE_TYPE_PROCESS_UPDATE } from "../constants";
import type { ProcessManager } from "../manager";
import { formatRuntime, formatStatus, sanitizeLine } from "../utils";
import { buildCompletionReport } from "../utils/completion-report";

type Ended = Extract<ManagerEvent, { type: "process_ended" }>;
const HOLD_MINUTES = 9;
const HOLD_MS = HOLD_MINUTES * 60_000;

export function setupProcessEndHook(pi: ExtensionAPI, manager: ProcessManager) {
  let closed = false;
  const active = () => !closed && pi.getActiveTools().includes("process");
  let oneShot: ReturnType<typeof setupSettlement> | undefined;
  pi.on("session_start", (_, { mode }) => {
    if (
      mode === "print" ||
      mode === "json" ||
      (mode === "rpc" && /^[1-9]\d*$/.test(process.env.PI_SUBAGENT_DEPTH ?? ""))
    ) {
      oneShot ??= setupSettlement(pi, manager, active);
    }
  });
  pi.on("session_shutdown", () => {
    closed = true;
    oneShot?.reset();
  });

  manager.onEvent((event) => {
    if (event.type !== "process_ended") return;
    if (!event.triggerAgentTurn || !active()) {
      oneShot?.releaseIfDone();
      return;
    }
    if (oneShot) {
      oneShot.enqueue(event);
      return;
    }
    void completionMessage(event)
      .then((message) => {
        if (active())
          pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
      })
      .catch(() => {
        // Process lifecycle must not be disrupted by notification failures.
      });
  });
}

// Pi exposes the run's abort signal in agent_end but not agent_before_settle.
// Hold only in the former; commit reports after retries and queued work.
function setupSettlement(
  pi: ExtensionAPI,
  manager: ProcessManager,
  active: () => boolean,
) {
  const ready: CustomMessageEntryDraft[] = [];
  const pending = new Set<Ended>();
  const live = () => manager.list().filter((p) => p.status === "running");
  let wake: (() => void) | undefined;
  let remaining = HOLD_MS;
  let canContinue = false;
  let runSignal: AbortSignal | undefined;

  // RPC disposal awaits the active tool before session_shutdown. Listen to the
  // whole run, not just process calls: a worker may be killed during that wait.
  function abortRun() {
    canContinue = false;
    manager.stopAllNow();
    wake?.();
  }

  function watchRun(signal: AbortSignal | undefined) {
    if (signal === runSignal) return;
    runSignal?.removeEventListener("abort", abortRun);
    runSignal = signal;
    if (signal?.aborted) abortRun();
    else signal?.addEventListener("abort", abortRun, { once: true });
  }
  pi.on("agent_start", (_, ctx) => watchRun(ctx.signal));

  function needsReport() {
    return active() && !ready.length && (pending.size > 0 || live().length > 0);
  }

  function releaseIfDone() {
    if (wake && !needsReport()) wake();
  }

  function enqueue(event: Ended) {
    if (remaining <= 0) return;
    // The last group may already be gone while its summary is still being read.
    pending.add(event);
    void completionMessage(event).then((message) => {
      if (!pending.delete(event)) return;
      if (active()) ready.push({ type: "custom_message", ...message });
      releaseIfDone();
    });
  }

  function timeout() {
    const unfinished = [
      ...live(),
      ...Array.from(pending, (event) => event.info),
    ]
      .map((p) => `${p.id} (${sanitizeLine(p.name)})`)
      .join(", ");
    pending.clear();
    remaining = 0;
    manager.stopAllNow();
    ready.push({
      type: "custom_message",
      customType: MESSAGE_TYPE_PROCESS_UPDATE,
      display: true,
      content: `One-shot process timeout after ${HOLD_MINUTES} minutes of total hold time. Unfinished jobs or reports: ${unfinished}. Requested immediate termination of remaining groups. Report incomplete work now; do not restart it here. Use a long-lived session for longer jobs or services.`,
    });
  }

  // Don't accept work whose exit we can no longer deliver. Output and kill
  // remain available for the final response.
  pi.on("tool_call", (event) => {
    if (
      remaining === 0 &&
      event.toolName === "process" &&
      event.input.action === "start"
    ) {
      return {
        block: true,
        reason:
          "One-shot process limit reached. Report incomplete work; use a long-lived session for further jobs.",
      };
    }
  });

  pi.on("agent_end", async (event, ctx) => {
    const last = event.messages.at(-1);
    const signal = ctx.signal;
    watchRun(signal);
    canContinue =
      last?.role === "assistant" &&
      last.stopReason === "stop" &&
      !signal?.aborted;
    if (
      !canContinue ||
      !signal ||
      remaining <= 0 ||
      ctx.hasPendingMessages() ||
      !needsReport()
    )
      return;

    const start = performance.now();
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(deadline);
        clearInterval(hostCheck);
        wake = undefined;
        resolve();
      };
      wake = finish;
      // Pi has no extension event for changes to its queue or active tools.
      const hostCheck = setInterval(() => {
        if (ctx.hasPendingMessages() || !active()) finish();
      }, 500);
      const deadline = setTimeout(() => {
        if (active() && !ctx.hasPendingMessages()) timeout();
        finish();
      }, remaining);
    });
    // Only the timeout handler exhausts the budget. A report may win a
    // race with an overdue timer while other groups are still running.
    if (remaining > 0)
      remaining = Math.max(1, remaining - (performance.now() - start));
  });

  pi.on("agent_before_settle", (event) => {
    if (
      !canContinue ||
      event.outcome !== "completed" ||
      !active() ||
      !ready.length
    )
      return;
    return { entries: [...event.entries, ...ready.splice(0)], continue: true };
  });

  function reset() {
    watchRun(undefined);
    wake?.();
    ready.length = 0;
    pending.clear();
    remaining = HOLD_MS;
    canContinue = false;
  }
  pi.on("agent_settled", () => {
    // Includes cancellation (which skips before_settle) and terminal errors.
    reset();
    manager.stopAllNow();
  });
  return { enqueue, releaseIfDone, reset };
}

async function completionMessage({
  info,
  recentOutput,
  completionSummaryFile,
  summaryBeforeStart,
}: Ended) {
  const report = await buildCompletionReport(
    info,
    recentOutput,
    completionSummaryFile,
    summaryBeforeStart,
  ).catch(
    () =>
      `Process ${info.id} finished (${formatStatus(info)}). Completion report unavailable.`,
  );
  return {
    customType: MESSAGE_TYPE_PROCESS_UPDATE,
    content: `${report}\n\nThis is the automatic process-end notification, so the process is finished; use process output only if you need more of what it printed.`,
    display: true,
    details: {
      processId: info.id,
      processName: sanitizeLine(info.name),
      command: info.command,
      status: info.status,
      exitCode: info.exitCode,
      exitSignal: info.exitSignal,
      success: info.success ?? false,
      runtime: formatRuntime(info.startTime, info.endTime),
    },
  };
}
