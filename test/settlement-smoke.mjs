import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const executable = process.argv[2] ?? "pi";
const extension = resolve(process.argv[3] ?? "src/index.ts");
const provider = fileURLToPath(
  new URL("scripted-provider.mjs", import.meta.url),
);

// A worker can exit between sending SIGKILL and the OS reaping the job.
// Require ESRCH, allowing a short scheduling window, not the job's own timeout.
async function assertGone(pid) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal(error.code, "ESRCH");
      return;
    }
    await delay(10);
  }
  assert.fail(`PID or process group ${pid} still exists after worker exit`);
}

async function run(mode, scenario, depth) {
  const dir = mkdtempSync(join(tmpdir(), "pi-settlement-"));
  const rpc = mode === "rpc";
  const activeTool = scenario === "during-kill" || scenario === "during-other";
  const terminate = scenario === "terminate" || activeTool;
  const cwd = join(dir, "project");
  mkdirSync(cwd);
  const child = spawn(
    executable,
    [
      "--no-session",
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "-e",
      provider,
      "-e",
      extension,
      "--model",
      "local-probe/scripted",
      "--mode",
      mode,
      ...(rpc ? [] : ["test"]),
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: dir,
        PI_CODING_AGENT_DIR: join(dir, "agent"),
        PI_OFFLINE: "1",
        PI_TELEMETRY: "0",
        SMOKE_CASE: scenario,
        ...(depth !== undefined && { PI_SUBAGENT_DEPTH: depth }),
      },
    },
  );
  const send = (type) =>
    child.stdin.write(
      `${JSON.stringify({ type, id: type, message: "test" })}\n`,
    );
  let stderr = "",
    stdout = "",
    settled = 0,
    settledBeforeAbort = false,
    abortStart,
    abortTime,
    escalation,
    pid;
  const timer = setTimeout(() => child.kill("SIGTERM"), 10000);
  const force = setTimeout(() => child.kill("SIGKILL"), 12000);
  try {
    createInterface({ input: child.stderr }).on("line", (line) => {
      stderr += `${line}\n`;
      if (line === "abort-now") {
        abortStart = Date.now();
        if (activeTool)
          escalation = setTimeout(() => child.kill("SIGKILL"), 500);
        if (terminate) child.kill("SIGTERM");
        else send("abort");
      }
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      stdout += `${line}\n`;
      if (mode === "text") return;
      const event = JSON.parse(line);
      if (event.type === "tool_execution_end")
        pid ??= event.result.details?.process?.pid;
      if (event.type === "agent_settled") {
        settled++;
        if (!abortStart) settledBeforeAbort = true;
        if (scenario === "durable" && settled === 1)
          writeFileSync(join(cwd, "slow"), "");
        else if (rpc && scenario !== "abort") child.stdin.end();
      }
      if (event.command === "abort" && event.success) {
        abortTime = Date.now() - abortStart;
        child.stdin.end();
      }
    });
    if (rpc) send("prompt");
    else child.stdin.end();
    const [code, signal] = await once(child, "close");
    // A non-cooperative tool can outlive the parent's grace. Its worker may
    // need escalation, but the independent managed group must already be gone.
    const forced = scenario === "during-other" && signal === "SIGKILL";
    assert.equal(
      code,
      forced ? null : terminate ? 143 : 0,
      `${stderr}\n${stdout.slice(-1200)}`,
    );
    assert.doesNotMatch(
      stderr + stdout,
      /Extension error|"type":"extension_error"|"isError":true/,
    );
    const calls = stderr.match(/^call=.*$/gm) ?? [];
    const expected = [
      "call=1 fast=0 slow=0 summary=false",
      "call=2 fast=0 slow=0 summary=false",
    ];
    if (scenario === "multiple")
      expected.push(
        "call=3 fast=1 slow=0 summary=true",
        "call=4 fast=1 slow=1 summary=true",
      );
    if (scenario === "retry" || scenario === "queued")
      expected.push(
        "call=3 fast=0 slow=0 summary=false",
        "call=4 fast=0 slow=1 summary=false",
      );
    if (scenario === "durable")
      expected.push("call=3 fast=0 slow=1 summary=false");
    assert.deepEqual(calls, expected, stderr);
    if (mode === "text") assert.equal(stdout.trim(), expected.at(-1));
    else if (!terminate) assert.equal(settled, scenario === "durable" ? 2 : 1);
    if (terminate) abortTime = Date.now() - abortStart;
    if (scenario === "abort" || terminate) {
      assert.equal(settledBeforeAbort, false, "settled before cancellation");
      assert.ok(abortTime < 2000, `RPC abort took ${abortTime}ms`);
      assert.ok(pid);
      await Promise.all([child.pid, pid, -pid].map(assertGone));
      pid = undefined; // No fallback cleanup needed.
    }
    console.log(
      `Pi ${mode}${depth ? ` depth ${depth}` : ""}: ${scenario} passed${abortTime === undefined ? "" : ` (${abortTime}ms abort)`}`,
    );
  } finally {
    clearTimeout(timer);
    clearTimeout(force);
    clearTimeout(escalation);
    if (pid && (scenario === "abort" || terminate)) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const mode of ["text", "json"]) await run(mode, "multiple");
for (const scenario of [
  "multiple",
  "retry",
  "queued",
  "abort",
  "terminate",
  "during-kill",
  "during-other",
])
  await run("rpc", scenario, "1");
await run("rpc", "multiple", "2");
await run("rpc", "durable");
