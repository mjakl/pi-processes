import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { ProcessLog, readTail } from "./log-files";

const MiB = 1024 * 1024;

function createLog() {
  const dir = mkdtempSync(join(tmpdir(), "process-log-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return new ProcessLog(join(dir, "proc_1.log"));
}

it("bounds a single file across oversized appends without splitting UTF-8", () => {
  const log = createLog();
  log.append(`${"🔥".repeat(1500000)}end`);
  expect(statSync(log.path).size).toBeLessThanOrEqual(5 * MiB);
  expect(readTail(log.path, 1, 6)).toEqual({ lines: ["end"], truncated: true });
  log.append("\nnew output\n");
  expect(readTail(log.path, 1).lines).toEqual(["new output"]);
  expect(readdirSync(dirname(log.path))).toEqual(["proc_1.log"]);
});

it("preserves recent lines and joins a partial line across an overflow", () => {
  const log = createLog();
  const end = "\nrecent line\npar";
  log.append("x".repeat(5 * MiB - end.length) + end);
  log.append("tial line\n");
  expect(readFileSync(log.path, "utf8")).toBe("recent line\npartial line\n");
  expect(readTail(log.path).lines).toEqual(["recent line", "partial line"]);
});

it("keeps a complete line at the cutoff and prioritizes a large incoming chunk", () => {
  const log = createLog();
  log.append("discard\nkeep\n");
  log.append("x".repeat(5 * MiB - 5));
  expect(statSync(log.path).size).toBe(5 * MiB);
  expect(readFileSync(log.path).subarray(0, 5).toString()).toBe("keep\n");
});

it("retains a bounded UTF-8 suffix when history is one long line", () => {
  const log = createLog();
  log.append(`${"🔥".repeat((5 * MiB) / 4 - 1)}abc`);
  log.append("de");
  expect(readFileSync(log.path, "utf8")).toBe(
    `${"🔥".repeat(MiB / 4 - 1)}abcde`,
  );
});
