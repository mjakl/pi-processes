# pi-processes

Public Pi extension for managing background processes.

## Tool and command audience

The `process` tool is for **LLM use only**, not for users directly. Users can monitor processes via `/ps`, but they should never be the ones starting background processes — that is the agent's job.

During UI tests that require processes to be running, either give the user a prompt to send to the agent (which will start the processes via the `process` tool), or use tmux to drive it programmatically. Never instruct the user to run shell commands manually.

## Waiting behavior

Managed processes continue across agent turns. In long-lived TUI and RPC sessions, normally start a process once, do any independent work, then give a short status update and end the turn. The automatic process-end notification resumes the agent. For server startup, use `process wait` with `until: "output"` and a case-insensitive substring `pattern`.

Do not poll with repeated `process output` calls. `process wait` is available in every mode. Use it for explicit run-to-completion work or when required results must be obtained before the run ends, including print and JSON runs. A wait timeout leaves the process running; wait again if the result is still required. Keep each wait within the available execution time, including any caller inactivity limit.

Wait for required results, not every process's natural exit. For a temporary dev server, wait for readiness, run and wait for tests, then stop the server. Services intended to keep running need a long-lived owning session; session shutdown still stops managed processes.

## Interception scope

The extension bounds bash calls with no timeout at 300 seconds. Only an injected timeout should suggest switching tools. Commands passed to `process start` should stay in the foreground; the extension does not parse shell syntax. Routing long work is the job of the tool description and `src/tools/guidelines.ts`.

## Stack

- TypeScript (strict mode), pnpm (version pinned in `package.json`), Biome

## Scripts

- `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm format`

## Structure

- `src/index.ts` - entry, `src/manager.ts` - process manager, `src/constants/` - types/constants, `src/commands/` - slash commands, `src/tools/` - tool actions, `src/hooks/` - event hooks, `src/components/` - TUI, `src/utils/` - helpers, `test/` - test scripts and QA docs
