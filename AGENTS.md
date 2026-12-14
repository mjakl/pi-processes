# pi-processes

Public Pi extension for managing background processes.

## Tool and command audience

The `process` tool is for **LLM use only**, not for users directly. Users can monitor processes via `/ps`, but they should never be the ones starting background processes — that is the agent's job.

During UI tests that require processes to be running, either give the user a prompt to send to the agent (which will start the processes via the `process` tool), or use tmux to drive it programmatically. Never instruct the user to run shell commands manually.

## Automatic completion

Use `process start`, `output`, and `kill` only. In every mode start a job once, do independent work, then give a short status update and end your turn. The automatic exit report resumes you with the outcome. Use `output` for diagnosis, never to poll.

Probe the actual service for readiness with a short, bounded request (for example an HTTP health check), not a log match. Stop temporary services with `kill` after tests, including on failure. Only leave services running in a durable session; shutdown stops managed groups.

TUI, web-pi SDK and ordinary RPC sessions settle asynchronously. Print and JSON runs, plus RPC workers with a positive integer `PI_SUBAGENT_DEPTH`, hold for the next report for at most nine minutes total per prompt. Clear inherited depth only when launching a durable nested RPC session. Caller inactivity and wall-clock limits may end a run earlier; allow for silent time and cleanup. Report incomplete work on timeout rather than restarting it.

## Interception scope

The extension bounds bash calls with no timeout at 300 seconds. Only an injected timeout should suggest switching tools. Commands passed to `process start` should stay in the foreground; the extension does not parse shell syntax. Routing long work is the job of the tool description and `src/tools/guidelines.ts`.

## Stack

- TypeScript (strict mode), pnpm (version pinned in `package.json`), Biome

## Scripts

- `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm format`

## Structure

- `src/index.ts` - entry, `src/manager.ts` - process manager, `src/constants/` - types/constants, `src/commands/` - slash commands, `src/tools/` - tool actions, `src/hooks/` - event hooks, `src/components/` - TUI, `src/utils/` - helpers, `test/` - test scripts and QA docs
