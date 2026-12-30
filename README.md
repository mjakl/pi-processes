# Pi Processes

Run servers, watchers, and long jobs without blocking your Pi conversation. Pi resumes the agent automatically when a job finishes; open `/ps` to see what’s running, read its output, or stop it.

```bash
pi install npm:@mjakl/pi-processes
```

Requires **Pi 1.x (1.0 or later)** on Unix, including macOS. Windows is not supported. Zero runtime dependencies beyond the packages Pi provides; no configuration needed.

## What you get

| Capability | Outcome |
| --- | --- |
| **[Background execution](#what-to-expect)** | Keep a server or watcher running across turns. Pi stops managed groups when the session shuts down. |
| **[Automatic completion notifications](#automatic-completion)** | A `pi-processes:update` wakes the agent with the outcome, so you don’t have to ask “is it done?” |
| **[Live `/ps` overlay](#ps-overlay)** | See the active count (`N procs`) in Pi’s status bar. Open the overlay for individual processes and their live output. |
| **[Bounded private logs](#runtime-logs-and-limits)** | Each process has one combined log capped at 5 MiB. On overflow, up to 1 MiB of recent history stays alongside new output. |
| **[Process-group teardown](#stopping-a-process)** | Stop a server and its group with one request: `SIGTERM` first, `SIGKILL` after five seconds if needed. |
| **[Bash timeout safety net](#bash-timeout-safety-net)** | An unbounded `bash` call gets a 300-second ceiling. An explicit positive timeout stays yours. |
| **[Completion summary files](#completion-summary-files)** | Point `completionSummaryFile` at the job’s own report so the agent gets findings, not just the last few log lines. |

## See it in action

### Run a dev server while you keep working

> Start the Vite dev server as `web`. Tell me its local URL, then leave it running while we edit.

Pi starts `pnpm dev` and checks the local URL with a short, bounded HTTP request. A startup log line alone doesn’t prove the server is ready. With just that server running, the status bar reads `1 procs`. Open `/ps` to follow the server log; closing the overlay leaves the server running. Closing the Pi session stops it.

### Kick off a long job and keep chatting

> Run the full browser suite as `browser-tests`. I want to review the checkout code while it runs. Tell me how the suite ends.

Pi starts the suite, confirms it’s running, and ends its turn. You can ask about the checkout code immediately. When the suite exits, Pi wakes the agent with the outcome and recent output: a failed run reports the exit code, not just “finished.”

### Use a temporary server for tests

> Start the API, run the smoke tests once it’s listening, and stop the API afterward, even if a test fails.

The **agent** makes these tool calls in order (example project scripts):

```text
process  {"action":"start","name":"api","command":"pnpm dev:api"}
bash     {"command":"curl -fsS --max-time 2 --retry 4 --retry-connrefused --retry-delay 1 http://127.0.0.1:3000/health","timeout":15}
bash     {"command":"pnpm test:smoke"}
process  {"action":"kill","id":"api"}
```

Only run the tests if the probe succeeds. Stop the API even if startup or testing fails. For long tests, start a second managed job, end the turn, and stop the API when the test report arrives.

## User Guide

### What to expect

Ask Pi to start or stop a job by name. `process` is an **agent tool**, not a command you type into a shell. The job belongs to the Pi session: it survives the end of a conversation turn, not session shutdown. It’s not a way to install a permanent service.

The agent can end its turn in **every mode**. In the interactive terminal, web-pi, and other long-lived sessions you can keep chatting. In one-shot runs Pi stays open for the result, up to a [safety limit](#automatic-completion). Only leave a service running in a long-lived session.

### `/ps` overlay

Type `/ps` **in Pi’s interactive TUI**. Select a process on the left to see its combined stdout and stderr on the right. Live processes are shown first; the native status count disappears when none are running.

| Key | Action |
| --- | --- |
| `up` / `down` | Select the previous / next process. |
| `left` / `right` | Scroll toward older / newer output. |
| `g` / `G` | Jump to the top of the log view / resume following live output. |
| `x` | Stop the selected process group. Press once, even if it ignores `SIGTERM`. |
| `c` | Clear all finished records and their logs; leave live processes alone. |
| `q` / `Esc` | Close the overlay without stopping anything. |

## Install

- **npm (recommended):** `pi install npm:@mjakl/pi-processes`
- **Git:** `pi install git:github.com/mjakl/pi-processes`
- **Local checkout:** `pi install /path/to/pi-processes`

<details>
<summary>Still on Pi 0.x?</summary>

For Pi 0.85.0 through the end of the 0.x series, pin the last compatible release:

```bash
pi install npm:@mjakl/pi-processes@2.5.0
```

</details>

<details>
<summary>Upgrading from 4.x or earlier?</summary>

- Remove `wait` calls and their `until`, `pattern`, and `timeoutSeconds` fields. End the turn for an automatic exit report. For service readiness, use a bounded probe of the real service instead of matching output or using the older `readyPattern` / `readyTimeoutSeconds` fields.
- The `logs`, `list`, and `clear` tool actions are gone. Use the log path from `start`, use `/ps` to browse or clear records, and use the IDs in failed-lookup messages to retry a call.
- One combined log replaces the three stream/combined files. `output` returns a snapshot, not only the lines since your previous read.
- Drop `force` from `kill`; escalation is automatic. The extension no longer reads `process.json` or blocks detached shell commands. Pass foreground commands to `start`.

See the [breaking changes](CHANGELOG.md#unreleased).

</details>

---

## Technical Reference

*For agents, extension authors, and maintainers. Everyday use needs none of this.*

[Tool API](#tool-api) · [Automatic completion](#automatic-completion) · [Bash timeouts](#bash-timeout-safety-net) · [Summary files](#completion-summary-files) · [Runtime and limits](#runtime-logs-and-limits) · [Development and releasing](#development-and-releasing)

### Tool API

Each `process` call takes **one JSON object**. Supply only fields for the chosen action; unknown or unrelated fields are rejected.

| Field | Required | Default | Description |
| --- | --- | --- | --- |
| `action` | Always | — | `start`, `output`, or `kill`. |
| `name` | `start` | — | Nonblank friendly name, up to 120 characters. |
| `command` | `start` | — | Foreground shell command, up to 20,000 characters. |
| `completionSummaryFile` | No | None | `start` only. Path to a caller-written UTF-8 report, absolute or relative to the process working directory. |
| `id` | `output`, `kill` | — | Exact process ID or friendly name, up to 120 characters. Not an OS PID. |

**Start a process.** The result includes its ID, PID, and log path. A successful spawn does **not** mean the server is ready.

```json
{"action":"start","name":"web","command":"pnpm dev"}
```

**Inspect recent output.** A read returns a sanitized snapshot; it doesn’t consume the lines.

```json
{"action":"output","id":"web"}
```

**Stop the group.** A tool-triggered stop does not wake the agent for a second turn. An already finished process needs no signal.

```json
{"action":"kill","id":"web"}
```

**Naming and lookup:** `start` trims the name and requires it to be unique among live processes, ignoring case. Names matching `proc_<digits>` are reserved, including case variants. For lookup, Pi tries the exact ID (e.g. `proc_1`) first, then matches the name case-insensitively across retained records. Reusing a finished name can make it ambiguous: retry with the exact ID. Failed lookups name known processes or matching candidates when available.

### Automatic completion

Start once, do independent work, then give a short status update and end the turn. Don’t poll `output`. While the tool is active, each natural exit produces one `pi-processes:update` with the outcome and a summary or recent output. A failed job wakes the agent too. Reports include the exit code on failure or the termination signal when known. For progress lines redrawn with carriage returns, the report keeps the last nonblank frame. Tool-requested stops are silent.

- **Durable:** TUI, web-pi SDK and ordinary RPC sessions settle immediately. A later exit starts or steers a turn.
- **One-shot:** Print and JSON runs always use this mode. RPC workers use it only when Pi Subagent’s `PI_SUBAGENT_DEPTH` is a positive integer. These runs hold at a successful `agent_end` while a job or its report is outstanding. The first available report releases the hold; `agent_before_settle` delivers ready reports together and requests one continuation. Other jobs can finish on later turns. Pi can still process queued input, retry a failed model request, or cancel the run.

If a delegated worker launches a **durable nested RPC** session, clear `PI_SUBAGENT_DEPTH` for that session only. Otherwise it inherits the worker’s depth and runs as one-shot.

A one-shot prompt has **nine minutes of total hold time** across continuations. At the limit the extension requests immediate termination of remaining groups, identifies unfinished jobs or reports, and asks the agent to report incomplete work once. It rejects further starts for that prompt; `output` and `kill` remain available.

Cancelling a one-shot run requests immediate `SIGKILL` for remaining groups, even during a graceful stop or another tool call. Final settlement also stops leftover groups. Cancelling a turn in a durable session does not stop its jobs. Logs remain available until session shutdown.

This is not a wall-clock guarantee. Process logs aren’t RPC activity, and there are no synthetic heartbeats. A caller’s inactivity or overall timeout can terminate the worker earlier. Allow enough time for silent work **and** model turns and cleanup, or use a durable session. RPC owners should use `agent_settled`, not `agent_end`, as the final signal.

### Bash timeout safety net

Use `bash` for ordinary builds, tests, and installs. Use `process` for a server, watcher, worker, or job that must keep running while you continue. While `process` is active, the extension injects a **300-second timeout** into `bash` calls without a positive timeout. Only a timeout the extension injected gets the hint to switch tools. Explicit positive timeouts and their results are untouched.

### Completion summary files

For a noisy job, have the command write a short report before it exits. **Use a unique path per run.** For example, if the project’s test script accepts a report path:

```json
{"action":"start","name":"browser-tests","command":"./scripts/browser-tests --report browser-summary-run-42.txt","completionSummaryFile":"browser-summary-run-42.txt"}
```

The file belongs to the caller. Pi checks metadata before launch and reads the report **after exit**; it never creates, truncates or deletes the file. A fresh report replaces recent output even on failure. If the file’s identity, size and modification time are unchanged, or two live jobs share the same path, Pi falls back to recent output. Metadata cannot distinguish changes made by unrelated writers.

Use a regular UTF-8 text file; no JSON schema is required. Pi reads at most the first **128 KiB** and includes up to **128 sanitized lines**, each at most **512 UTF-8 bytes**. If it omits content, the last line is `... (completion summary content omitted)`. A missing, unreadable, empty or invalid UTF-8 report falls back to recent output. Only the bytes read are validated; a character split by the input limit is omitted.

### Runtime, logs, and limits

- **Shell and directory:** The command runs in the current Pi working directory. Pi Processes prefers Bash from known system paths, then an executable absolute `$SHELL`, then `/bin/sh`.
- **Child environment:** The child inherits the environment. `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, and `PI_REASONING_LEVEL` come from the current Pi context; unavailable values are omitted rather than inherited from an older session.
- **Logs:** Each process gets one private temporary file combining stdout and stderr in arrival order. When an append would exceed **5 MiB**, up to **1 MiB** of existing output is kept alongside the new text, starting on a line boundary when possible and preserving UTF-8. This is not an archive.
- **Output budget:** `output` takes the last **100 lines** of retained output, bounded to **200 lines / 50 KiB** in the result. Truncated results point to the retained log file.
- **Capacity:** A session allows **16 live processes** and **32 retained records**. At the record limit, a successful `start` evicts the oldest finished record and its log, never a live one.

#### Stopping a process

Keep commands in the foreground: no `&`, `nohup`, `setsid`, or daemon flags. The extension supervises the process group, not descendants that detach from it. Both `kill` and `/ps`’s `x` send `SIGTERM` to the group, then automatically send `SIGKILL` if it is still alive after five seconds. On `session_shutdown`, Pi Processes sends `SIGKILL` to remaining live groups and removes its temporary log directory.

### Development and releasing

Use the pnpm version pinned in `package.json`. From the repository root:

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm lint
pnpm typecheck
pnpm test
npm pack --dry-run
```

Development pins Pi 1.0.0 and its internal packages to test the minimum host. For packaging or compatibility changes, also run the [packaged host smoke test](test/QA.md#packaged-host-smoke-test) against the minimum and current stable Pi 1.x.

**Release checklist:**

1. Update `version` in `package.json` and document the release in [CHANGELOG.md](CHANGELOG.md).
2. Run the checks above. Confirm the tarball contains source, README, changelog, license, and package manifest, not tests.
3. Publish from a clean `main` with `pnpm publish --access public`. `prepublishOnly` runs lint, typecheck, and tests.
4. Tag the published commit with `git tag v<version>` and push the tag with `git push origin v<version>`.

## License

MIT
