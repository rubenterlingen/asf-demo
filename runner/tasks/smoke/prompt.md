This run checks that a run works end to end, through the `factory` tools. It reads, and writes one reply.

Your reply ends the run: post it with `reply` whenever you've done the task, as it tells the humans the run is over, and the run's tag is added to it for you. The run's one reply is step 4's line.

1. Run `sleep {{WAIT}}`.
2. Call `find_tickets` with `label` set to `agent:smoke`.
3. Print how many tickets it found.
4. Reply with `reply`, one line: "I finished the smoke test."
5. After your last write, print only <promise>COMPLETE</promise> and stop.
