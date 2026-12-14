Use the process tool to start each job once. Keep messages short. End your turn after step 5; report automatic exits without polling or stopping the remaining jobs before I confirm.

1. Start `./test/test-output.sh` as a background process named `stream`.
2. Start `./test/test-exit-success.sh 2` as a background process named `success`.
3. Start `./test/test-exit-failure.sh 2` as a background process named `failure`.
4. Start `./test/test-ignore-term.sh` as a background process named `stubborn`.
5. Tell me to open `/ps` and verify these behaviors:
   - Pi's native status area shows only `N procs` for active processes and clears at zero
   - `up/down` changes the highlighted process
   - the right pane shows logs for the highlighted process
   - `left/right` scrolls older/newer log output
   - `g` jumps to the top of the current log view
   - `G` returns to the live tail
   - pressing `x` once on `stubborn` stops it after the five-second grace period
   - `c` clears finished processes
   - `q` closes the overlay
6. After I confirm the checks, stop any remaining live processes.
