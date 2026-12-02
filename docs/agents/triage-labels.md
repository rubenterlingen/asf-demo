# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

Edit the "Label in our tracker" column to match whatever vocabulary you actually use.

`needs-human`: it is a human's turn, the one label to filter on for what needs a person's attention. It is added when the factory is stuck (the chain guard: a failure or a limit), and when a run ends with a question for a human unanswered (a grilling round, a plan awaiting a go, a review awaiting a reply); not when it ends on a hand-off or with a PR open. Human input, or a human's push to a PR, takes it off, and it drives no task.

`planned`: marks a settled plan. The plan task adds it when its frontier is empty; it drives no task.
