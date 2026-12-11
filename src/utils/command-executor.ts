import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

function isExecutableFile(shell: string | undefined): shell is string {
  if (typeof shell !== "string" || !isAbsolute(shell) || !existsSync(shell)) {
    return false;
  }

  try {
    if (!statSync(shell).isFile()) return false;
    accessSync(shell, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveShellExecutable(shell = process.env.SHELL): string {
  return isExecutableFile(shell) ? shell : "/bin/sh";
}

export function spawnCommand(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): ChildProcess {
  const shellExecutable = resolveShellExecutable(env.SHELL);
  return spawn(shellExecutable, ["-lc", command], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
}
