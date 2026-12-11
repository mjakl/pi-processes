import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { ProcessLog, readTail } from "./log-files";

it("bounds a single file across oversized appends without splitting UTF-8", () => {
  const dir = mkdtempSync(join(tmpdir(), "process-log-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const log = new ProcessLog(join(dir, "proc_1.log"));
  log.append(`${"🔥".repeat(1500000)}end`);
  expect(statSync(log.path).size).toBeLessThanOrEqual(5 * 1024 * 1024);
  expect(readTail(log.path, 1, 6)).toEqual({ lines: ["end"], truncated: true });
  log.append("\nnew output\n");
  expect(readTail(log.path, 1).lines).toEqual(["new output"]);
  expect(readdirSync(dir)).toEqual(["proc_1.log"]);
});
