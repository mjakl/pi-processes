import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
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
// Observe the production default through Pi, then shorten only the probe's
// wall-clock wait. The real bash tool still has to time out and emit its result.
const accelerator = resolve("timeout-probe.ts");
writeFileSync(
  accelerator,
  `export default function(pi) {
  pi.on('tool_call', event => {
    if (event.toolName === 'bash' && event.input.command === 'exec sleep 9') {
      if (event.input.timeout !== 300) throw new Error('Expected injected 300s default');
      event.input.timeout = 1;
    }
  });
}`,
);
const runtime = await createAgentSessionRuntime(
  async ({ sessionManager }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      resourceLoaderOptions: {
        additionalExtensionPaths: [archiveExtension, accelerator],
      },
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
  const logFile = resultText(outcome).match(/^Log: (.+)$/m)?.[1];
  assert.ok(logFile);
  return { ...outcome.result.details.process, logFile };
}

let live;

try {
  await session.bindExtensions({
    mode: "json",
    onError: (error) => extensionErrors.push(error),
  });

  const timedOut = await call("bash", { command: "exec sleep 9" });
  assert.equal(timedOut.isError, true, resultText(timedOut));
  assert.match(resultText(timedOut), /Command timed out after 1 seconds/);
  assert.match(resultText(timedOut), /start it with the process tool instead/);

  const explicit = await call("bash", { command: "exec sleep 8", timeout: 1 });
  assert.equal(explicit.isError, true, resultText(explicit));
  assert.match(resultText(explicit), /Command timed out after 1 seconds/);
  assert.doesNotMatch(
    resultText(explicit),
    /start it with the process tool instead/,
  );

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
  assert.match(resultText(done), /^captured-stdout$/m);
  assert.match(resultText(done), /^captured-stderr$/m);

  const output = () => call("process", { action: "output", id });
  const tail = resultText(await output());
  assert.match(tail, /captured-stdout/);
  assert.match(tail, /captured-stderr/);
  assert.equal(resultText(await output()), tail);
  const server = await start("server", "echo Listening; exec sleep 30");
  const matched = await call("process", {
    action: "wait",
    id: server.id,
    until: "output",
    pattern: "LISTENING",
    timeoutSeconds: 2,
  });
  assert.equal(matched.result.details.wait.reason, "matched");
  const killed = await call("process", { action: "kill", id: server.id });
  assert.equal(killed.isError, false, resultText(killed));
  assert.throws(() => process.kill(-server.pid, 0), { code: "ESRCH" });
  live = await start("shutdown-probe", "exec sleep 30");
  process.kill(-live.pid, 0);
  assert.equal(existsSync(live.logFile), true);
} finally {
  await runtime.dispose();
}

assert.deepEqual(extensionErrors, []);
assert.equal(
  existsSync(live.logFile),
  false,
  "shutdown should remove process logs",
);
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
  `Pi ${version}: verified injected vs explicit bash timeouts and start/wait/output/kill; shutdown stopped the live process and removed its logs.`,
);
