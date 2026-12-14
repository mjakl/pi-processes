// Offline Pi provider used only by settlement-smoke.mjs. A job cannot exit
// until its gate opens; the slow job requires a continuation from the fast one.
import { writeFileSync, writeSync } from "node:fs";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";

export default function (pi) {
  const scenario = process.env.SMOKE_CASE;
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let calls = 0;
  function start(name, script) {
    return {
      type: "toolCall",
      id: `start-${name}`,
      name: "process",
      arguments: {
        action: "start",
        name,
        command:
          scenario === "abort" || scenario === "terminate"
            ? "exec sleep 30"
            : `while [ ! -f ${name} ]; do [ "$SECONDS" -lt 15 ] || exit 99; sleep 0.02; done; ${script}`,
        ...(name === "fast" && { completionSummaryFile: "summary.txt" }),
      },
    };
  }
  pi.registerProvider("local-probe", {
    baseUrl: "http://127.0.0.1:1",
    apiKey: "dummy",
    api: "local-probe-api",
    models: [
      {
        id: "scripted",
        name: "Scripted",
        reasoning: false,
        input: ["text"],
        cost,
        contextWindow: 128000,
        maxTokens: 2048,
      },
    ],
    streamSimple(model, context) {
      calls++;
      const history = JSON.stringify(context.messages);
      // Match report headers, not commands echoed in tool calls or results.
      const fast = history.match(/failed with exit code 7/g)?.length ?? 0;
      const slow = history.match(/completed successfully after/g)?.length ?? 0;
      if (
        slow &&
        (!history.includes("captured-stdout\\n") ||
          !history.includes("captured-stderr\\n"))
      )
        throw new Error("Missing combined output");
      const text = `call=${calls} fast=${fast} slow=${slow} summary=${history.includes("Completion summary:\\nfindings")}`;
      writeSync(2, `${text}\n`);
      let content = [{ type: "text", text }];
      if (calls === 1) {
        content = [
          start("slow", "echo captured-stdout; echo captured-stderr >&2"),
        ];
        if (scenario === "multiple")
          content.push(start("fast", "echo findings > summary.txt; exit 7"));
      }
      const stopReason = calls === 1 ? "toolUse" : "stop";
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { ...cost, totalTokens: 0, cost },
        stopReason,
        timestamp: Date.now(),
      };
      stream.push({ type: "start", partial: message });
      if (scenario === "retry" && calls === 2) {
        stream.push({
          type: "error",
          reason: "error",
          error: {
            ...message,
            stopReason: "error",
            errorMessage: "503 Service Unavailable",
          },
        });
      } else {
        stream.push({ type: "done", reason: stopReason, message });
      }
      stream.end();
      return stream;
    },
  });
  // This extension loads first. Schedule the probe after dispatch has reached
  // the process extension's agent_end handler, not while the model is active.
  pi.on("agent_end", () => {
    if (scenario === "queued" && calls === 2)
      pi.sendUserMessage("continue", { deliverAs: "followUp" });
    const turn = calls;
    setImmediate(() => {
      if (scenario === "multiple" && turn === 2) writeFileSync("fast", "");
      if (turn === 3 && scenario !== "durable") writeFileSync("slow", "");
      if (scenario === "abort" || scenario === "terminate")
        writeSync(2, "abort-now\n");
    });
  });
}
