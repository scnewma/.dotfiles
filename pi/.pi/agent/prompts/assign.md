---
description: Hand a work item to a new background pi agent in a Rex tab
argument-hint: "<what to do> [--model opus|sonnet|fable|<id>] [--repo <path>]"
---

Assign this to a background agent: $@

1. Work out the target repo and the task from the arguments and this conversation. `--repo <path>` overrides the repo. If the repo is unclear, ask and stop.
2. Pick a short kebab-case `<slug>`. Write a self-contained brief to `/tmp/assign-<slug>.md` with:
   - Goal, repo path, and the exact files to touch.
   - The why, and every relevant fact learned in this conversation. The child has no other context.
   - If it changes code in a git repo: work in a new git worktree off the latest `origin/<default branch>` on branch `sn-<slug>`, and leave the main checkout alone.
   - Open a PR only if the user asked for one, as a draft unless the user said otherwise.
   - Done condition, for example: print the PR URL.
3. Start the child. If `REX_SESSION` is unset, run `rex whoami --json` and `rex ls --json` to pick a session, or ask. Model: `opus` (default) = `anthropic/claude-opus-5-5`, `sonnet` = `anthropic/claude-sonnet-5-5`, `fable` = `anthropic/claude-fable-5-2`, or any other model ID the user gives:
   `rex window new -s "$REX_SESSION" <slug> -c <repo> --focus=false --json -- pi --model <model> -n <slug> @/tmp/assign-<slug>.md "Do the task in the attached file."`
   Check only that the command succeeded. Do not wait, capture, or watch the tab.
4. Reply briefly: tab name, worktree and branch if any, brief path, and what the child will deliver.
