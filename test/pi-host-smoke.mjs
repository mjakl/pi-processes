import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  SessionManager,
} from "@earendil-works/pi-coding-agent";

// The floor host can have private dependencies under its own node_modules.
const { runToolCall } = await import(
  import.meta.resolve(
    "@earendil-works/pi-agent-core",
    import.meta.resolve("@earendil-works/pi-coding-agent"),
  )
);
const version = process.argv[2];
const cwd = resolve("project");
const agentDir = getAgentDir();
const archiveExtension = resolve("node_modules/@mjakl/pi-processes");
mkdirSync(resolve(agentDir, "extensions"), { recursive: true });
writeFileSync(
  resolve(agentDir, "extensions/process.json"),
  JSON.stringify({ interception: { bashTimeoutSeconds: 1 } }),
);
const runtime = await createAgentSessionRuntime(
  async ({ sessionManager }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      resourceLoaderOptions: { additionalExtensionPaths: [archiveExtension] },
    });
    assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
    const result = await createAgentSessionFromServices({
      services,
      sessionManager,
    });
    return { ...result, services };
  },
  { cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
);
const { session } = runtime;
const extensionErrors = [];
let callId = 0;

function call(name, args) {
  const toolCall = {
    type: "toolCall",
    id: `smoke-${++callId}`,
    name,
    arguments: args,
  };
  const { agent } = session;
  return runToolCall(toolCall, {
    tools: agent.state.tools,
    assistantMessage: { role: "assistant", content: [toolCall] },
    context: { messages: agent.state.messages, tools: agent.state.tools },
    beforeToolCall: agent.beforeToolCall,
    afterToolCall: agent.afterToolCall,
    signal: AbortSignal.timeout(10_000),
  });
}

function resultText({ result }) {
  return result.content.map((block) => block.text).join("\n");
}

async function start(name, command) {
  const outcome = await call("process", { action: "start", name, command });
  assert.equal(outcome.isError, false, resultText(outcome));
  assert.match(resultText(outcome), /before ending this run/);
  return outcome.result.details.process;
}

let live;
let stdoutFile;
try {
  await session.bindExtensions({
    mode: "json",
    onError: (error) => extensionErrors.push(error),
  });

  const command = "sleep 0.1 &";
  const blocked = await call("bash", { command });
  assert.equal(blocked.isError, true, resultText(blocked));
  assert.match(resultText(blocked), /detach this command from the session/);

  const detached = await call("process", {
    action: "start",
    name: "detached",
    command,
  });
  assert.equal(detached.isError, true, resultText(detached));
  assert.match(resultText(detached), /must stay in the foreground/);

  const timedOut = await call("bash", { command: "exec sleep 3" });
  assert.equal(timedOut.isError, true, resultText(timedOut));
  assert.match(resultText(timedOut), /Command timed out after 1 seconds/);
  assert.match(resultText(timedOut), /start it with the process tool instead/);

  const { id, pid } = await start(
    "wait-probe",
    "sleep 1; echo captured-stdout; echo captured-stderr >&2; exit 7",
  );
  process.kill(pid, 0);
  const done = await call("process", {
    action: "wait",
    id,
    until: "exit",
    timeoutSeconds: 5,
  });
  assert.equal(done.isError, false, resultText(done));
  assert.equal(done.result.details.action, "wait");
  assert.match(resultText(done), /failed with exit code 7/);
  assert.match(resultText(done), /^stdout: captured-stdout$/m);
  assert.match(resultText(done), /^stderr: captured-stderr$/m);

  live = await start("shutdown-probe", "exec sleep 30");
  process.kill(-live.pid, 0);
  const logs = await call("process", { action: "logs", id: live.id });
  assert.equal(logs.isError, false, resultText(logs));
  stdoutFile = logs.result.details.logFiles.stdoutFile;
  assert.equal(existsSync(stdoutFile), true);
} finally {
  await runtime.dispose();
}

assert.deepEqual(extensionErrors, []);
assert.equal(existsSync(stdoutFile), false, "shutdown should remove process logs");
for (let attempt = 0; ; attempt++) {
  try {
    process.kill(-live.pid, 0);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    break;
  }
  assert.ok(attempt < 40, "shutdown should stop the live process group");
  await delay(50);
}
console.log(
  `Pi ${version}: blocked detachment and bounded bash; started and waited for exit 7 with stdout/stderr; shutdown stopped the live process and removed its logs.`,
);
