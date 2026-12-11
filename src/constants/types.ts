// Custom message types for process lifecycle notifications
export const MESSAGE_TYPE_PROCESS_UPDATE = "pi-processes:update";
export type ProcessStatus = "running" | "exited" | "killed";

export interface ProcessInfo {
  id: string;
  name: string;
  pid: number; // On Unix, this is also the PGID (process group leader)
  command: string;
  cwd: string;
  startTime: number;
  endTime: number | null;
  status: ProcessStatus;
  exitCode: number | null;
  success: boolean | null; // null if running, true if exit code 0, false otherwise
  logFile: string;
}

export type ManagerEvent =
  | { type: "process_started"; info: ProcessInfo }
  | {
      type: "process_ended";
      info: ProcessInfo;
      triggerAgentTurn: boolean;
      recentOutput: string[] | null;
      completionSummaryFile?: string;
    }
  | { type: "processes_changed" };

export type KillResult =
  | { ok: true; info: ProcessInfo }
  | { ok: false; reason: "not_found" | "error" | "timeout" | "cancelled" };

export type ResolveProcessResult =
  | { ok: true; info: ProcessInfo }
  | { ok: false; reason: "not_found" | "ambiguous"; matches?: ProcessInfo[] };

export type WaitUntil = "exit" | "output";

export type WaitOutcome = {
  completionSummaryFile?: string;
} & (
  | {
      reason: "exited";
      info: ProcessInfo;
      recentOutput: string[] | null;
    }
  | {
      reason: "matched";
      info: ProcessInfo;
      line: string;
      recentOutput: string[] | null;
    }
  | {
      reason: "timeout";
      info: ProcessInfo;
      recentOutput: string[] | null;
    }
  | { reason: "cancelled"; info: ProcessInfo }
);

export interface ProcessPreview {
  id: string;
  name: string;
  pid: number;
  command: string;
  startTime: number;
  endTime: number | null;
  status: ProcessStatus;
  exitCode: number | null;
  success: boolean | null;
}

export interface ProcessesDetails {
  action: string;
  success: boolean;
  message: string;
  process?: ProcessPreview;
  output?: string[];
  wait?: {
    reason: "exited" | "matched" | "timeout";
    waitedSeconds: number;
    line?: string;
  };
}

export interface ExecuteResult {
  content: Array<{ type: "text"; text: string }>;
  details: ProcessesDetails;
}
