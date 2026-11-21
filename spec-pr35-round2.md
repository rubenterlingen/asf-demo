# Spec: PR #35 round 2 (agreed with Ruben 2026-11-21)

Built on PR #35's branch (79ac42d), so #35 becomes the whole change. Supersedes the intro-comment part of [decision-intro-comment](decision-intro-comment.md).

1. **No intro comment, no stored marker.** Remove the intro/status comment and the `<!-- asf-status … -->` marker. Each run's reply carries a hidden tag written once, never edited: run id and run start time (extend #35's `<!-- asf-reply <runId> -->`). State is derived:
   - handled = a comment, review, review comment or ticket-body edit last changed before the start time of the newest tagged reply's run;
   - chain guard = number of ASF replies since the last human input (3 → pause reply + `needs-human`);
   - running = GitHub Actions (the router already lists active runs).
   A run stopped by new input posts no reply, so its input stays unhandled. A run that couldn't finish still replies (its input counts as handled). If ASF's newest reply is deleted, the one before it counts.
   Fallback replies from the cleanup step carry the tag too; for an agent's reply the tag is in the prompt (`{{REPLY_TAG}}`).
2. **👀 on the ticket/PR itself** when `agent`, `agent:plan` or `agent:implement` is added (receiver/router acknowledge). The run that label starts removes it at its end, like 👀 on comments.
3. **Triage**, a new task (`runner/tasks/triage/prompt.md`, own short prompt; not the `triage` skill, not `docs/agents/triage-labels.md`). `agent` added to a **ticket** that has neither `agent:plan` nor `agent:implement` starts triage instead of comment response. Triage reads the ticket and picks one:
   - plan: vague, open decisions, no plan;
   - implement: clear enough to build, or labelled `planned`;
   - a question: not actionable (duplicate, unclear even to plan) → reply with the question, no label.
   It replies what it will do and why, then sets exactly one task label (swaps `agent:plan` ↔ `agent:implement` if needed), which starts that task through the existing label hand-off. `agent` on a **PR** keeps starting comment response in this PR (triage on PRs comes with the review task, #6).
4. **Agree box dropped.** Remove it from prompts and the code that treats a tick as human input. Remove ASF's own question-round wording from the plan prompt (A/B/C, "Reply 👍"…): the prompt just says to grill with the `grilling` skill, which every run gets.
5. **Glossary:** remove Intro comment (status comment, intro comment → _Avoid_ under Reply if useful); keep/adjust **Reply** (its hidden tag is how the factory remembers what it handled); add **Triage**: "The task that decides what a ticket needs next, a plan or an implementation, tells the people on it why, and starts it." _Avoid_: diagnose. Remove the Agree box from Human input.

Later, PR B (#6): review task, `agent:review`, triage on PRs (comment response and/or review, side by side; comment response decides answer/change/hand-off).

## Round 3 (Ruben, 2026-11-21)
- A run that fails, times out or is cancelled by hand leaves its input **unhandled**: its fallback reply's tag is marked failed and doesn't move the handled cutoff. The next run (started by any new input) sees the original input again. No automatic retry. The 👀 still goes on failure; a later reply puts 👀 back on both.
- Fallback texts in the first person, no "ASF", no 🤖: "I couldn't finish planning this. Reply to try again." (implementing this / answering you / triaging this / the smoke test); "I've finished planning this." when a run succeeds without its own reply; chain guard: "I've paused after 3 runs without your input. Reply to continue."

## Round 4 (Ruben, 2026-11-21)
- A run stopped by new input or replaced after its agent replied posts nothing; that reply counts as handled (accepted edge case, no empty tag comment).
- **Working comment**: at run start, "Building…" (implement) or "Thinking…" (all other tasks), with a hidden `asf-working` marker that never counts as a reply. Deleted by the cleanup in every end path; the reply is a new comment, so notifications carry the real answer (GitHub notifies on post, not on edit). If someone deletes it, the reply is still posted. 👀 stays as the instant "seen". Glossary: Working comment (_Avoid_: placeholder, status comment).
