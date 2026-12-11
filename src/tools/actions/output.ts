import type { ExecuteResult } from "../../constants";
import type { ProcessManager } from "../../manager";
import { formatStatus, sanitizeLine, truncateUtf8Bytes } from "../../utils";
import { maxOutputLines, utf8Tail } from "../../utils/log-files";
import { lookupProcess } from "../process-details";

const MAX_BYTES = 50 * 1024;

export function executeOutput(
  params: { id?: string },
  manager: ProcessManager,
): ExecuteResult {
  const failure = (message: string): ExecuteResult => ({
    content: [{ type: "text", text: message }],
    details: { action: "output", success: false, message },
  });
  const proc = lookupProcess(params.id, manager);
  if (typeof proc === "string") return failure(proc);
  const tail = manager.getOutput(proc.id);
  if (!tail) return failure(`Could not read output for: ${proc.id}`);
  const message = `"${sanitizeLine(proc.name)}" (${proc.id}) [${formatStatus(proc)}]`;
  const lines = tail.lines.slice(-(maxOutputLines - 2)).map(sanitizeLine);
  const body = Buffer.from(lines.length ? lines.join("\n") : "(no output)");
  const budget = MAX_BYTES - Buffer.byteLength(message) - 1;
  const notice =
    tail.truncated || lines.length !== tail.lines.length || body.length > budget
      ? `\n[Output truncated. Retained log: ${sanitizeLine(proc.logFile)}]`
      : "";
  const text = `${message}\n${utf8Tail(body, budget - Buffer.byteLength(notice))}${notice}`;
  return {
    content: [{ type: "text", text }],
    details: {
      action: "output",
      success: true,
      message,
      output: lines.slice(-20).map((line) => truncateUtf8Bytes(line, 256)),
    },
  };
}
