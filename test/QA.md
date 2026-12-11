# QA

## Packaged host smoke test

On a Unix-like system with Node 22.19 or newer, run the packaged extension against the Pi 1.0.0 minimum and the current stable 1.x. Look up the npm `latest` version and pass the exact number, for example:

```bash
npm view @earendil-works/pi-coding-agent dist-tags.latest
bash test/pi-host-smoke.sh 1.9.1
```

The script installs the npm tarball and each exact host with a generated lockfile and `npm ci` in separate temporary homes. It uses Pi's extension loader and tool runner in JSON mode, not a model: it checks all four process actions, a failed exit, combined output, and shutdown of a live group and its log. A test-only hook verifies the injected bash timeout is 300 seconds, then shortens the probe to one second; only the injected timeout gets the routing hint, not an explicit one-second timeout. Registry access is needed for installation only. This does not test the TUI or automatic delivery between turns.

## Wait and asynchronous delivery

Run `pnpm test` for automated coverage at the tool, manager, and notification seams. The real-process tests in `src/manager.integration.test.ts` cover temporary server readiness, waiting for required tests, stopping the server, and summary delivery after descendants and logs close.

For a live TUI or RPC smoke test, send this prompt to the agent with the branch's extension loaded:

> Start a managed process named `wait-probe` with command `sleep 2; printf 'READY\\n'; sleep 2; exit 7`. Explicitly wait for output `READY`, then explicitly wait for completion. Report the command's exit outcome. Do not poll with output.

Expected: the first wait matches existing or incoming `READY` output; the exit wait reports exit code 7 without a duplicate completion notification. The wait operation succeeds, but the command did not.

## `/ps` overlay

Use `test/prompts/ps-overlay-qa.md` as the prompt to send to the agent when validating the stripped-down UI in Pi.

### Expected behavior

- Pi's native status area shows `N procs` while processes are active and clears at zero
- the agent remains responsive after starting the processes instead of blocking on their completion
- the status area shows only the active-process count
- `/ps` opens a single centered overlay
- the left pane lists processes, newest/live ones first
- the right pane shows logs for the currently highlighted process
- `up/down` changes selection
- `left/right` scrolls older/newer log output
- `g` jumps to the top of the current log view
- `G` returns to the live tail
- one `x` stops the highlighted group, even when it ignores `SIGTERM` (allow five seconds for escalation)
- `c` clears finished processes
- `q` or `Esc` closes the overlay

### Notes

- The prompt uses the repo's existing shell scripts under `test/` so no extra fixture setup is required.
- Background process start remains LLM-only; the user should not run shell commands manually.
