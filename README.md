# Pi Processes

**Manage long-running commands from Pi without blocking the conversation.**

Ask Pi to run a server, watcher, or long job. The agent starts it; you can open `/ps` to see its output and stop it. Managed processes last across turns, but not across sessions.

### Install

Pi Processes 4.x requires Pi 1.0.0 or newer. The wildcard npm peers identify packages supplied by Pi; they are not a host compatibility check.

If you use Pi 0.85.0 through the end of the 0.x series, pin Pi Processes to [2.5.0](https://www.npmjs.com/package/@mjakl/pi-processes/v/2.5.0), the last release supporting pre-1.0 Pi: `pi install npm:@mjakl/pi-processes@2.5.0`.

Install from npm:

```bash
pi install npm:@mjakl/pi-processes
```

Install from git:

```bash
pi install git:github.com/mjakl/pi-processes
```

Or install from a local checkout:

```bash
pi install /path/to/pi-processes
```

### Using Pi Processes

The `process` tool is for the agent, not for direct user input. Ask the agent to start or inspect long-running work, then use `/ps` to watch it.

Example user prompts:

```text
Start the dev server with pnpm dev and call it backend-dev.
Run the test watcher as tests.
Show me the latest output from backend-dev.
Stop the backend-dev process.
```

The agent should start managed processes through the `process` tool instead of running shell backgrounding such as `command &`, `nohup`, `disown`, or `setsid`.

### `/ps` overlay

Run:

```text
/ps
```

Inside the overlay:

- `up` / `down` — move the highlighted process.
- `left` / `right` — scroll older/newer log output for the highlighted process.
- `g` / `G` — jump to the top or back to the live tail.
- `x` — stop the highlighted process group. Press once; after five seconds, any surviving group receives `SIGKILL`.
- `c` — clear finished processes.
- `q` or `Esc` — close the overlay.

The right side always shows logs for the currently highlighted process.

## Agent tool contract

Use `process` for commands that must keep running while you continue: servers, watchers, Pi workers/subagents, and jobs too long to block on. Use `bash` for ordinary builds, tests, and installs. While the process tool is active, bash calls without a timeout get a 300-second limit and a hint if they hit it. An explicit positive timeout and its result are left alone.

- **`start`** takes `name`, `command`, and optionally `completionSummaryFile`. Run the command in the foreground: Pi supervises its process group, not daemons that escape it. Commands run in the current working directory using Bash from a known system path. If Bash is unavailable, the extension uses an executable absolute `$SHELL`, then `/bin/sh`. Children receive the current `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, and `PI_REASONING_LEVEL` when available.
- **`wait`** takes `id` and waits for exit by default. To wait for server startup, use `until: "output"` and a case-insensitive substring `pattern`. It scans retained output and watches incoming text, including partial lines. `timeoutSeconds` defaults to 60 and can be at most 1,800. A timeout or cancelled wait leaves the process running. A completed wait can report a failed command; check the exit outcome.
- **`output`** takes `id` and returns a sanitized snapshot of the last 100 lines. Repeated reads of unchanged output return the same tail. Tool output is bounded to 200 lines and 50 KiB; a truncated result points to the retained file.
- **`kill`** takes `id`. It sends `SIGTERM` to the group, then `SIGKILL` if it is still alive after five seconds. Tool-triggered stops do not wake the agent.

Use an exact ID (e.g. `proc_1`) or a case-insensitive friendly name. Live names must be unique; `proc_<digits>` is reserved, ignoring case and surrounding spaces. A failed lookup names known processes; use the ID if a finished name was reused.

### When to wait

In TUI and RPC sessions, start the process, do independent work, then end the turn. Pi resumes the agent when the group exits. Do not poll with `output`. If the result is needed before continuing (especially in print or JSON mode), wait explicitly. An active wait suppresses the automatic end notification. Keep waits within the caller's available time; wait again after a timeout if the result is still required.

For example, the **agent** can bring up a temporary server, run its tests, then stop it without waiting for the server's natural exit:

```js
process({ action: "start", name: "backend-dev", command: "pnpm dev" })
process({ action: "wait", id: "backend-dev", until: "output", pattern: "listening on" })
// Run tests once the wait reports a match.
process({ action: "kill", id: "backend-dev" })
```

### Reports and retention

`completionSummaryFile` names a caller-owned UTF-8 file (absolute or relative to the process working directory). Each completion report reads it once, after exit. Reports include the command outcome and up to 128 sanitized summary lines of at most 512 bytes each; the last line marks omitted content. If the file is missing, invalid, or empty, the report falls back to recent output. Wait results, including truncation notices, fit in 50 KiB.

Each process has one private temporary log combining stdout and stderr in arrival order. The start result includes its path. When an append would exceed 5 MiB, the log keeps up to 1 MiB of recent history before the incoming text, starting on a line boundary when possible. Incoming text takes priority and the file never exceeds 5 MiB; it is not an archive. An output wait cannot find text already discarded before the wait began.

A session keeps at most 16 live processes and 32 records. A successful start at capacity evicts the oldest finished record and its log. Session shutdown stops live groups and removes the temporary directory.

### Development

There are no Git hooks installed by this repository. Before committing or opening a PR, consider running:

```bash
pnpm typecheck
pnpm lint
pnpm test
```

Development uses Pi 1.0.0 and its TypeBox version. The pnpm overrides keep Pi 1.0.0's internal packages on the same release; their original caret ranges can otherwise resolve to incompatible newer internals. See [packaged host smoke testing](test/QA.md#packaged-host-smoke-test) for the offline tool check on the minimum and current stable hosts.

After dependency changes, also verify the lockfile with:

```bash
pnpm install --frozen-lockfile --ignore-scripts
```

### Releasing

1. Update `version` in `package.json` and add the release to `CHANGELOG.md`.
2. Check what would ship: `npm pack --dry-run` (source only; no test files).
3. Publish from `main` with a clean tree: `pnpm publish --access public`. `prepublishOnly` runs lint, typecheck, and tests first.
4. Tag the release: `git tag v<version> && git push origin v<version>`.

## License

MIT
