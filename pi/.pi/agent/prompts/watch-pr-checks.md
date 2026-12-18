---
description: Watch PR checks in a background task and debug failures
argument-hint: "[pr|url|branch]"
---

Watch the CI checks for PR ${@:-of the current branch} in the background.

1. Start one `task_run` (not a monitor) with this command. Replace `<target>` with `$@`, or leave it out for the current branch:
   `while gh pr checks <target> 2>&1 | grep -q "no checks reported"; do sleep 15; done; gh pr checks <target> --watch --fail-fast -i 15`
2. Do not wait or poll. Reply in one line with the task id, then stop.
3. When the task completes:
   - Exit code 0: report that all checks passed.
   - Any other exit code: run `gh pr checks <target> --json name,bucket,link,workflow`. For each check with bucket `fail`, fetch its logs with `gh run view <run-id> -R <owner/repo> --job <job-id> --log-failed` (the IDs are in the link), then find the cause.
