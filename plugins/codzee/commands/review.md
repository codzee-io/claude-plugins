---
description: Review your changes with Codzee (uses 1 editor review)
argument-hint: "[all|committed|uncommitted]"
---

The user asked for a Codzee review. Scope: "$ARGUMENTS" (if empty, use `all`;
otherwise it must be `all`, `committed` or `uncommitted`).

1. Call the Codzee `review_changes` tool once, with `trigger: "user"`, that `scope`,
   and `path` set to the current working directory.
   - If it says the review is still running, call `get_review` until it is done.
   - If it reports an error (not signed in, no reviews left, nothing to review), show it and stop.
2. Check each finding against the actual code: read the lines it points at and drop
   any that are clearly wrong. Say how many you dropped and why.
3. Show the findings grouped by severity (critical, major, minor), each with
   `file:line`, the category, what's wrong, and the suggested fix if there is one.
4. If `files_left_out_as_secrets` is present, say those files were not sent.
5. End with the `reviews_left` line (and say no review was used if
   `reused_previous_review` is true), then ask whether to fix the findings
   (`/codzee:fix`).

Do not change any code in this command.
