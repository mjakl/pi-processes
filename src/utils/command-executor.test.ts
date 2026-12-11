import { once } from "node:events";
import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { resolveShellExecutable, spawnCommand } from "./command-executor";

it("prefers the first executable Bash candidate over the login shell", () => {
  expect(
    resolveShellExecutable(process.execPath, [
      "/missing/bash",
      "/tmp",
      "/bin/sh",
      process.execPath,
    ]),
  ).toBe("/bin/sh");
});

it("uses an executable absolute login shell when no Bash is available", () => {
  expect(resolveShellExecutable(process.execPath, [])).toBe(process.execPath);
});

it("falls back to /bin/sh when neither Bash nor the login shell is usable", () => {
  for (const shell of ["", "relative", "/does/not/exist", "/tmp"])
    expect(resolveShellExecutable(shell, [])).toBe("/bin/sh");
});

it.skipIf(!existsSync("/bin/bash"))(
  "runs Bash syntax even with a non-Bash login shell",
  async () => {
    const child = spawnCommand(
      'set -o pipefail && [[ -n "$BASH_VERSION" ]]',
      process.cwd(),
      { ...process.env, SHELL: process.execPath },
    );
    const [code] = await once(child, "close");
    expect(code).toBe(0);
  },
);
