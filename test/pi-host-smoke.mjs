import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { mock } from "node:test";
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
const runtime = await createAgentSessionRuntime(
  async ({ sessionManager }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      resourceLoaderOptions: {
        additionalExtensionPaths: [archiveExtension],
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
  assert.match(resultText(outcome), /end your turn/);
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

  const printed = await call("bash", {
    command: "echo 'Command timed out after 300 seconds'; exit 7",
  });
  assert.equal(printed.isError, true);
  assert.equal(printed.result.structuredContent?.exit_code, 7);
  assert.match(resultText(printed), /Command timed out after 300 seconds/);
  assert.doesNotMatch(
    resultText(printed),
    /start it with the process tool instead/,
  );

  // Shorten the actual wait, not the injected value or Pi's timeout footer.
  const schedule = globalThis.setTimeout;
  const timer = mock.method(globalThis, "setTimeout", (fn, ms, ...args) =>
    schedule(fn, ms === 300_000 ? 1000 : ms, ...args),
  );
  try {
    const timedOut = await call("bash", { command: "exec sleep 9" });
    assert.equal(timedOut.isError, true, resultText(timedOut));
    assert.match(resultText(timedOut), /Command timed out after 300 seconds/);
    assert.match(resultText(timedOut), /start it with the process tool instead/);
  } finally {
    timer.mock.restore();
  }

  const explicit = await call("bash", { command: "exec sleep 8", timeout: 1 });
  assert.equal(explicit.isError, true, resultText(explicit));
  assert.match(resultText(explicit), /Command timed out after 1 seconds/);
  assert.doesNotMatch(
    resultText(explicit),
    /start it with the process tool instead/,
  );

  const server = await start("server", "exec sleep 30");
  process.kill(server.pid, 0);
  const output = () => call("process", { action: "output", id: server.id });
  const tail = resultText(await output());
  assert.match(tail, /server.*running/);
  assert.equal(resultText(await output()), tail);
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
  `Pi ${version}: verified injected vs explicit bash timeouts and start/output/kill; shutdown stopped the live process and removed its logs.`,
);
