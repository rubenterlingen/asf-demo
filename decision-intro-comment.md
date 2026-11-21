# Decision: intro comment, 👀 while working, a reply per run

Agreed with Ruben on 2026-11-21 (supersedes [decision-status-comment](decision-status-comment.md); 🚀 dropped in PR #34):
- The status comment becomes the **Intro comment**: posted once, the first time ASF joins a ticket or PR, and never moved. Text: "🤖 ASF is following this ticket. It reacts with 👀 while it works on something you wrote, and replies when it's done." (PR: "this PR"). Only its hidden marker changes. Existing ones (e.g. portfolio#87, moved to the bottom) stay where they are and get the intro text once.
- 👀 means "working on it": a run removes its 👀 from the input it handled when it ends, also when it fails. Input that arrived during the run keeps its 👀. A run stopped by new input leaves its 👀 for the next run.
- Every run ends with a reply. The agent writes it; if the agent posts nothing, fails or times out, the cleanup step replies, e.g. "🤖 ASF couldn't finish planning. Reply to try again." A run stopped by new input posts no reply. Implement/Smoke reply with one short line.
- The chain guard pauses with a reply: "🤖 ASF paused after 3 runs without your input. Reply to continue."
- Why: two bot comments per run, a status line that guessed wrong ("planned this ticket" on an answer), and 👀 everywhere.
