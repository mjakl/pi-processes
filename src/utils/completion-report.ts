import { type BigIntStats, constants, statSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import type { ProcessInfo } from "../constants";
import { sanitizeLine, stripAnsi } from "./ansi";
import { formatRuntime, truncateCmd, truncateUtf8Bytes } from "./format";

const MAX_SUMMARY_INPUT_BYTES = 128 * 1024;
const MAX_COMPLETION_SUMMARY_LINES = 128;
const MAX_COMPLETION_SUMMARY_LINE_BYTES = 512;
const COMPLETION_SUMMARY_OMISSION_MARKER =
  "... (completion summary content omitted)";

function summaryVersion(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
}

/** Missing is safe to create; unknown metadata cannot establish freshness. */
export function snapshotSummary(path: string): string | null | undefined {
  try {
    return summaryVersion(statSync(path, { bigint: true }));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? undefined
      : null;
  }
}

export async function buildCompletionReport(
  info: ProcessInfo,
  recentOutput: string[] | null,
  completionSummaryFile?: string,
  summaryBeforeStart?: string | null,
): Promise<string> {
  const runtime = formatRuntime(info.startTime, info.endTime);
  const ending =
    info.status === "killed"
      ? `was terminated${info.exitSignal ? ` by ${info.exitSignal}` : ""}`
      : info.success
        ? "completed successfully"
        : `failed with exit code ${info.exitCode ?? "?"}`;
  const summary = `Process "${sanitizeLine(info.name)}" (${info.id}) ${ending} after ${runtime}.`;
  const lines = [
    summary,
    `Command: ${truncateCmd(sanitizeLine(info.command), 160)}`,
  ];

  if (completionSummaryFile) {
    const completionSummary = await readCompletionSummary(
      completionSummaryFile,
      summaryBeforeStart,
    );
    if (completionSummary) {
      lines.push("", "Completion summary:", ...completionSummary);
      return lines.join("\n");
    }
    lines.push("", "Completion summary unavailable; showing recent output.");
  }
  lines.push(...formatRecentOutput(recentOutput));
  return lines.join("\n");
}

// A carriage return redraws a progress line. Ignore trailing CRs, erase
// sequences and padding without treating metadata like a progress stream.
function outputFrame(line: string): string {
  if (!line.includes("\r")) return sanitizeLine(line);
  const frames = stripAnsi(line).split("\r");
  for (let i = frames.length - 1; i >= 0; i--) {
    const frame = sanitizeLine(frames[i]);
    if (frame.trim()) return frame;
  }
  return "";
}

function formatRecentOutput(recentOutput: string[] | null): string[] {
  if (recentOutput === null) {
    return [
      "",
      "Recent output unavailable because process logs could not be read.",
    ];
  }
  if (recentOutput.length === 0) return [];
  return [
    "",
    "Recent output:",
    ...recentOutput.map((line) => truncateCmd(outputFrame(line), 500)),
  ];
}

async function readCompletionSummary(
  filePath: string,
  beforeStart?: string | null,
): Promise<string[] | null> {
  if (beforeStart === null) return null;
  let file: FileHandle | undefined;
  try {
    file = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || summaryVersion(stat) === beforeStart) return null;

    // Bound the actual reads, not just the initial stat (the file can grow).
    const clipped = stat.size > MAX_SUMMARY_INPUT_BYTES;
    const bytes = Buffer.alloc(
      clipped ? MAX_SUMMARY_INPUT_BYTES : Number(stat.size),
    );
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.length - offset,
      );
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    // Only an artificial EOF can leave a valid UTF-8 character unfinished.
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
      stream: clipped,
    });
    const sanitizedLines = decoded
      .replace(/\n$/, "")
      .split("\n", MAX_COMPLETION_SUMMARY_LINES + 1)
      .map(outputFrame);
    if (!sanitizedLines.join("\n").trim()) return null;

    const hasLongLine = sanitizedLines.some(
      (line) => Buffer.byteLength(line) > MAX_COMPLETION_SUMMARY_LINE_BYTES,
    );
    const hasOmission =
      clipped ||
      hasLongLine ||
      sanitizedLines.length > MAX_COMPLETION_SUMMARY_LINES;
    const sourceLimit = hasOmission
      ? MAX_COMPLETION_SUMMARY_LINES - 1
      : MAX_COMPLETION_SUMMARY_LINES;
    const result = sanitizedLines
      .slice(0, sourceLimit)
      .map((line) =>
        truncateUtf8Bytes(line, MAX_COMPLETION_SUMMARY_LINE_BYTES, ""),
      );
    if (hasOmission) result.push(COMPLETION_SUMMARY_OMISSION_MARKER);
    return result;
  } catch {
    return null;
  } finally {
    await file?.close().catch(() => {});
  }
}
