import { expect, it } from "vitest";
import { executeOutput } from "./output";

const info = {
  id: "proc_1",
  name: "test",
  status: "running",
  logFile: "/tmp/proc_1.log",
};
it("returns the same sanitized tail on every read", () => {
  const manager = {
    resolve: () => ({ ok: true, info }),
    getOutput: () => ({ lines: ["\x1b[31mlatest\x1b[0m"], truncated: false }),
  };
  const read = () => executeOutput({ id: info.id }, manager as never);
  expect(read().content[0].text).toBe('"test" (proc_1) [running]\nlatest');
  expect(read()).toEqual(read());
});
it("keeps the newest text and log path within the UTF-8 budget", () => {
  const manager = {
    resolve: () => ({ ok: true, info }),
    getOutput: () => ({ lines: [`${"🔥".repeat(20000)}END`], truncated: true }),
  };
  const result = executeOutput({ id: info.id }, manager as never);
  expect(result.content[0].text).toContain(
    "END\n[Output truncated. Retained log: /tmp/proc_1.log]",
  );
  expect(result.content[0].text).not.toContain("�");
  expect(Buffer.byteLength(result.content[0].text)).toBeLessThanOrEqual(
    50 * 1024,
  );
});
