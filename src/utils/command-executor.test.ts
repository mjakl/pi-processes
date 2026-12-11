import { expect, it } from "vitest";
import { resolveShellExecutable } from "./command-executor";

it("uses an executable absolute shell or the system fallback", () => {
  expect(resolveShellExecutable(process.execPath)).toBe(process.execPath);
  for (const shell of ["", "relative", "/does/not/exist", "/tmp"])
    expect(resolveShellExecutable(shell)).toBe("/bin/sh");
});
