# QA

## Packaged host smoke test

On a Unix-like system with Node 22.19 or newer, run the packaged extension against the Pi 1.0.0 minimum and the current stable 1.x. Look up the npm `latest` version and pass the exact number, for example:

```bash
npm view @earendil-works/pi-coding-agent dist-tags.latest
bash test/pi-host-smoke.sh 1.10.0
```

The script installs the npm tarball and each exact host with a generated lockfile and `npm ci` in separate temporary homes. It checks the three process actions, shutdown of a live group and removal of its log. The probe shortens the 300-second timer to one second without changing Pi’s timeout status. Only the injected timeout gets the routing hint; a command printing that status and exiting 7 keeps its structured exit code. Registry access is needed for installation only.

## Automatic delivery and cancellation

`node test/settlement-smoke.mjs` runs just the offline CLI checks against the installed Pi and this checkout. The packaged smoke runs the same checks against both tarball installs. The fixture uses an isolated home, no credentials, and a scripted local provider. It starts real gated jobs through the tool: the slower job cannot finish until the agent has seen the first failure and its summary. Print, JSON and delegated RPC (`PI_SUBAGENT_DEPTH` set to `1` or `2`) must deliver each result once; RPC without depth must settle before the job exits and resume afterward. Delegated RPC also exercises a provider retry, queued follow-up, abort and SIGTERM during the hold, including process-group cleanup.

Two more delegated RPC cases simulate a parent sending SIGTERM with a 500 ms escalation deadline. One cancels `process kill` only after a TERM-resistant job acknowledges the signal; the worker must exit without escalation. The other cancels during an unrelated tool that ignores abort, so the parent may have to kill the worker. Both verify that the worker PID, managed PID and managed process group are gone.

`pnpm test` also covers pending summaries, disabled tools, shutdown, and the shared deadline using fake timers. For live QA with the extension loaded, send the agent these prompts separately:

> Start managed jobs `slow` (`sleep 6; echo done`) and `fast` (`sleep 2; exit 7`). Give a short update and end your turn. Report each outcome as it arrives, without polling.

Expected: `fast` fails first, then `slow` succeeds. No duplicate reports. In a durable session, you can chat between exits. In print mode the final answer should account for both jobs.

> Start a temporary HTTP service on an unused loopback port. Use a short bounded HTTP request to check readiness, fetch a page, then stop it even if the request fails. Don’t infer readiness from logs.

Expected: a real HTTP probe, no process output polling, and no live service or duplicate notification after `kill`.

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
