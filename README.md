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
| **[Automatic completion notifications](#when-to-wait)** | A `pi-processes:update` wakes the agent with the outcome, so you don’t have to ask “is it done?” |
| **[Explicit waits](#tool-api)** | Wait for startup text before testing a server, or for an exit when a print or JSON run needs the result. |
| **[Live `/ps` overlay](#ps-overlay)** | See the active count (`N procs`) in Pi’s status bar. Open the overlay for individual processes and their live output. |
| **[Bounded private logs](#runtime-logs-and-limits)** | Each process has one combined log capped at 5 MiB. On overflow, up to 1 MiB of recent history stays alongside new output. |
| **[Process-group teardown](#stopping-a-process)** | Stop a server and its group with one request: `SIGTERM` first, `SIGKILL` after five seconds if needed. |
| **[Bash timeout safety net](#bash-timeout-safety-net)** | An unbounded `bash` call gets a 300-second ceiling. An explicit positive timeout stays yours. |
| **[Completion summary files](#completion-summary-files)** | Point `completionSummaryFile` at the job’s own report so the agent gets findings, not just the last few log lines. |

## See it in action

### Run a dev server while you keep working

> Start the Vite dev server as `web`. Tell me its local URL, then leave it running while we edit.

Pi starts `pnpm dev` and waits for `Local:` in the output, not for the server to exit. With just that server running, the status bar reads `1 procs`. Open `/ps` to follow the server log; closing the overlay leaves the server running. Closing the Pi session stops it.

### Kick off a long job and keep chatting

> Run the full browser suite as `browser-tests`. I want to review the checkout code while it runs. Tell me how the suite ends.

Pi starts the suite, confirms it’s running, and ends its turn. You can ask about the checkout code immediately. When the suite exits, Pi wakes the agent with the outcome and recent output: a failed run reports the exit code, not just “finished.”

### Use a temporary server for tests in one turn

> Start the API, run the smoke tests once it’s listening, and stop the API afterward, even if a test fails.

The **agent** makes these tool calls in order (example project scripts):

```text
process  {"action":"start","name":"api","command":"pnpm dev:api"}
process  {"action":"wait","id":"api","until":"output","pattern":"listening on"}
bash     {"command":"pnpm test:smoke"}
process  {"action":"kill","id":"api"}
```

Only run the tests after a match. If startup times out, the API hasn’t been stopped: wait again if there’s time, or stop it and report that startup wasn’t confirmed.

## User Guide

### What to expect

Ask Pi to start or stop a job by name. `process` is an **agent tool**, not a command you type into a shell. The job belongs to the Pi session: it survives the end of a conversation turn, not session shutdown. It’s not a way to install a permanent service.

In the interactive terminal (TUI) and long-lived RPC sessions, the agent normally hands control back to you and picks up the result on completion. In a one-shot print or JSON run, the agent must explicitly wait for a result it needs before ending the run.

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
<summary>Upgrading from 3.x?</summary>

- Replace `readyPattern` / `readyTimeoutSeconds` on start with `wait` using `until: "output"` and `pattern`. There is no separate startup notification.
- The `logs`, `list`, and `clear` tool actions are gone. Use the log path from `start`, use `/ps` to browse or clear records, and use the IDs in failed-lookup messages to retry a call.
- One combined log replaces the three stream/combined files. `output` returns a snapshot, not only the lines since your previous read.
- Drop `force` from `kill`; escalation is automatic. The extension no longer reads `process.json` or blocks detached shell commands. Pass foreground commands to `start`.

See the [4.0.0 changelog](CHANGELOG.md#400).

</details>

---

## Technical Reference

*For agents, extension authors, and maintainers. Everyday use needs none of this.*

[Tool API](#tool-api) · [When to wait](#when-to-wait) · [Bash timeouts](#bash-timeout-safety-net) · [Summary files](#completion-summary-files) · [Runtime and limits](#runtime-logs-and-limits) · [Development and releasing](#development-and-releasing)

### Tool API

Each `process` call takes **one JSON object**. Supply only fields for the chosen action; unknown or unrelated fields are rejected.

| Field | Required | Default | Description |
| --- | --- | --- | --- |
| `action` | Always | — | `start`, `wait`, `output`, or `kill`. |
| `name` | `start` | — | Nonblank friendly name, up to 120 characters. |
| `command` | `start` | — | Foreground shell command, up to 20,000 characters. |
| `completionSummaryFile` | No | None | `start` only. Path to a caller-written UTF-8 report, absolute or relative to the process working directory. |
| `id` | `wait`, `output`, `kill` | — | Exact process ID or friendly name, up to 120 characters. Not an OS PID. |
| `until` | No | `"exit"` | `wait` only. Use `"output"` for a text match. |
| `pattern` | `wait` with `until: "output"` | — | Nonblank case-insensitive substring, not a regex, up to 200 characters. Omit for exit waits. |
| `timeoutSeconds` | No | `60` | `wait` only. Whole seconds from 1 to 1,800; limits the wait, not the process. |

**Start a process.** The result includes its ID, PID, and log path. A successful spawn does **not** mean the server is ready.

```json
{"action":"start","name":"web","command":"pnpm dev"}
```

**Wait for a condition.** An output wait checks retained text and then incoming chunks, including partial lines. Check `details.wait.reason`: `matched`, `exited`, or `timeout`. To wait for a job to finish instead, omit `until` and `pattern`. A successful wait can report a failed command; check the exit outcome.

```json
{"action":"wait","id":"web","until":"output","pattern":"Local:"}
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

### When to wait

- **No result needed yet (TUI/RPC):** Start once, do independent work, then give a short status update and end the turn. When the group exits, `pi-processes:update` resumes the agent if the tool is active. Never poll with `output`.
- **Next step depends on the result:** Use `wait` in any mode. Wait for startup **output** before using a server; wait for **exit** to report a job’s outcome. An active wait for that process suppresses the automatic `pi-processes:update` on exit; the wait returns the outcome instead.
- **Result needed before the run ends (print/JSON):** Wait explicitly before returning. A timeout or cancelled wait does not stop the job. If the result is still required, wait again, keeping each wait within the caller’s remaining time, including inactivity limits.

### Bash timeout safety net

Use `bash` for ordinary builds, tests, and installs. Use `process` for a server, watcher, worker, or job that must keep running while you continue. While `process` is active, the extension injects a **300-second timeout** into `bash` calls without a positive timeout. Only a timeout the extension injected gets the hint to switch tools. Explicit positive timeouts and their results are untouched.

### Completion summary files

For a noisy job, have the command write a short report before it exits. For example, if the project’s test script accepts a report path:

```json
{"action":"start","name":"browser-tests","command":"./scripts/browser-tests --report browser-summary.txt","completionSummaryFile":"browser-summary.txt"}
```

The file belongs to the caller: Pi neither creates nor deletes it. Each completion report reads it once **after exit**. It must be a regular UTF-8 text file; no JSON schema is required. Pi includes up to **128 sanitized lines**, each at most **512 UTF-8 bytes**. If it omits content, the last line is `... (completion summary content omitted)`. A missing, unreadable, invalid, or empty summary falls back to recent output. The entire `wait` result text, including any truncation notice, fits in **50 KiB**.

### Runtime, logs, and limits

- **Shell and directory:** The command runs in the current Pi working directory. Pi Processes prefers Bash from known system paths, then an executable absolute `$SHELL`, then `/bin/sh`.
- **Child environment:** The child inherits the environment. `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, and `PI_REASONING_LEVEL` come from the current Pi context; unavailable values are omitted rather than inherited from an older session.
- **Logs:** Each process gets one private temporary file combining stdout and stderr in arrival order. When an append would exceed **5 MiB**, up to **1 MiB** of existing output is kept alongside the new text, starting on a line boundary when possible and preserving UTF-8. This is not an archive: a later wait cannot match text already discarded before it began.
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
