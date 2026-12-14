# Changelog

<a name="unreleased"></a>

## 4.0.0

### Breaking changes

- The `process` tool now supports only `start`, `output`, and `kill`. Remove `wait` calls and their `until`, `pattern`, and `timeoutSeconds` fields. In every mode, start the job once, do independent work, then end the turn. The automatic exit report resumes the agent. Use `output` for diagnosis, not polling.
- Remove `readyPattern` and `readyTimeoutSeconds` from `start`. There are no readiness notifications. Instead of matching log text, probe the actual service with a short, bounded request. Stop temporary services with `kill` even if startup or testing fails.
- Print and JSON runs now stay open for the next exit report, as do RPC workers with a positive integer `PI_SUBAGENT_DEPTH` from Pi Subagent. Each prompt has nine minutes of total hold time across all jobs and turns. At the limit, Pi Processes requests immediate termination of remaining groups, reports unfinished work once, and blocks further starts for that prompt. Cancellation also stops remaining groups. Caller inactivity and wall-clock limits can end a run earlier.
- TUI, web-pi SDK, and ordinary RPC sessions still receive reports asynchronously. Clear inherited `PI_SUBAGENT_DEPTH` only when launching a durable nested RPC session. RPC clients should use `agent_settled`, not `agent_end`, as the final signal.
- `list`, `logs`, and `clear` are gone. Use the log path returned by `start` and the IDs in failed lookups. In the TUI, use `/ps` to browse processes and `c` to clear finished records.
- `output` returns a snapshot of the last 100 lines (up to 50 KiB), not the output since a previous read. `details.output` is now an array of lines rather than separate stdout and stderr fields. One plain-text `logFile` replaces the separate stream files and tagged combined log. When an append would exceed 5 MiB, the log retains up to 1 MiB of recent history alongside the new output.
- `kill` no longer accepts `force`. One call (or one `/ps` `x`) sends `SIGTERM`, then `SIGKILL` to a surviving group after five seconds. The intermediate termination states are gone.
- The extension no longer parses or blocks detached shell commands. Keep managed commands in the foreground. Removing `unbash` leaves no runtime dependencies beyond the host peers.
- `~/.pi/agent/extensions/process.json` is no longer read. Output and bash timeout limits are fixed; commands prefer Bash from known system paths, then an executable absolute `$SHELL`, then `/bin/sh`.

### Changed

- Managed commands receive `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, and `PI_REASONING_LEVEL` from the current Pi context. Unavailable values are omitted rather than inherited from an earlier session.
- Agent guidance now defaults to `bash` for ordinary builds, tests, and installs. Reserve `process` for work that needs to keep running while the agent continues.

### Fixed

- When `process` is inactive, the extension skips bash timeout injection, process guidance, and automatic exit reports.
- Bash timeout results suggest switching to `process` only when the extension supplied that call's 300-second timeout. Explicit agent timeouts keep their original result.

## 3.0.0

### Breaking changes

- The minimum supported Pi host is now 1.0.0. If you use Pi 0.85.0 or a later 0.x release, stay on Pi Processes 2.5.0 with `pi install npm:@mjakl/pi-processes@2.5.0`.

## 2.5.0

### Changed

- `process wait` is available in every mode, including TUI and RPC, for work whose results are required before the run ends. Automatic readiness and completion notifications remain the default for long-lived sessions.
- Completion summary files are supported in every mode. Completed waits and automatic notifications use the same report, preserving the command outcome and falling back to recent output when a summary is unavailable or invalid.
- Active waits suppress automatic completion notifications. An output wait replaces a readiness notification only when it delivers the same case-insensitive marker.

### Fixed

- Detachment validation now follows supported package executor wrappers, including `pnpm exec`, `npm exec`, and `npx`, without interpreting package option values or ordinary arguments as commands. Bash still permits detached containers; managed starts reject them.
- New process names cannot match `proc_<digits>`, ignoring case and surrounding whitespace. This prevents friendly names from resolving to another process's ID.
- Incremental output and output waits now track logical byte positions through independent log rotations. Reads are serialized with writes, and rotation replaces files atomically. Unread discarded output is reported as a coverage gap rather than silently missed or replayed.
- Wait results preserve the outcome header while capping model-facing content at 50 KiB, including notices. Structured previews are independently UTF-8 byte-bounded, and truncation notices reference logs only while retained.
- Process lists now include all retained records, up to 32, so an older live process cannot be hidden behind finished records.

## 2.1.0

### Added

- In TUI and RPC modes, `process start` accepts `completionSummaryFile`. The process owns the file; the automatic end notification reads it once after shutdown and uses its sanitized UTF-8 content instead of recent output.

### Changed

- Process activity now uses Pi's native extension status area. It shows only `N procs` while processes are active and clears at zero; `/ps` remains the complete interactive view.
- Starting a process at the 32-record limit now evicts the oldest finished record and its logs instead of rejecting the start. Live records are never evicted.
- The minimum supported `@earendil-works/pi-coding-agent` version is 0.85.0.

### Fixed

- The `/ps` process overlay now opens only in TUI mode; invoking `/ps` in RPC, print, or JSON mode returns without attempting to use the custom UI.

## 2.0.0

### Added

- In TUI and RPC modes, `process start` accepts `readyPattern` and optional `readyTimeoutSeconds` for one-shot, non-blocking readiness notifications from stdout or stderr. `readyTimeoutSeconds` requires `readyPattern`. Matching is case-insensitive, works across output chunks, and does not stop the process on timeout.

### Changed

- Print and JSON modes retain `process wait` so one-shot runs can depend on process completion before session shutdown.
- Start and output guidance now tells the agent to end its turn instead of polling when no independent work remains.
- The minimum supported `@earendil-works/pi-coding-agent` version is 0.84.2, which exposes the run mode needed for mode-specific tool contracts.

### Removed

- TUI and RPC modes no longer expose blocking `process wait`; managed processes continue across turns and automatically resume the agent when they end or reach a configured readiness condition. This is the breaking change that requires version 2.0.0.

## 1.2.0

### Added

- `process wait` blocks until a process exits, until its output matches a pattern, or until a timeout, all inside a single tool call. Waiting no longer costs extra turns or context, and a timeout is reported as a normal result rather than an error.
- `interception.bashTimeoutSeconds` (default 300, `0` disables) bounds bash calls that set no timeout of their own. When the ceiling is hit, the message tells the agent to restart the work with the `process` tool.
- The tool's prompt guidelines are re-added to the system prompt when a custom system prompt would otherwise drop them.

### Changed

- `process output` returns only what was printed since the previous look, reports how long ago that was, and points at `process wait` when a live process has printed nothing new.
- Log positions are tracked by byte offset, so a line that grows across writes is returned once complete, a backlog is scanned instead of skipped, and a rewritten log file is detected.
- Interception no longer classifies long-running commands by name. It blocks commands that detach from the session — `&`, `setsid`, `disown`, `gunicorn --daemon`, `ssh -f`, and the same through wrappers, shells and command substitution — and leaves everything else to the bash timeout above.
- Starting a second live process under the name of a running one is rejected, because duplicate names made every later lookup by name ambiguous.
- A failed process lookup lists the known processes instead of requiring a follow-up `process list`.
- The tool description and guidelines route work to the tool positively ("waiting is an action") instead of repeating anti-polling prohibitions in every result.

### Removed

- `process start` no longer ends the agent turn, and the `continueAfterStart` parameter is gone. The turn-stop was defeated whenever `start` shared a tool batch with another call, and in print mode it ended the run and killed the process at shutdown. Use `process wait` to wait.

## 0.8.1 and earlier

Released before this changelog was kept; see the Git history.
