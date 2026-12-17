---
name: codzee-review
description: Use when the user asks to review code, check their changes, find bugs or security issues, or asks whether changes are ready to push or merge, and Codzee is set up. Decides whether a Codzee review may be started, since editor reviews are limited per developer per month.
---

# Codzee code review

Codzee editor reviews are limited per developer per month (the `status` tool shows the account's limit).
Never spend one without a reason.

What a review sends: the diff and the changed files. Files that look like they hold secrets
(`.env`, `*.pem`, `*.key`, `id_rsa`, `.npmrc`, `credentials.json`, …), binary files and symlinks
are filtered out by the plugin and never sent, so an untracked `.env` is not a reason to hold off.
The result lists any file it left out in `files_left_out_as_secrets`.

1. Call the Codzee `get_settings` tool with `path` set to the current working directory
   (settings can differ per repository).
2. If `autoReview` is **off** (the default): do not call `review_changes`.
   Review the code yourself if that helps, and mention once that the user can run
   `/codzee:review` for a Codzee review, or turn on automatic reviews for this repository
   with `/codzee:settings auto-review on`.
3. If `autoReview` is **on**:
   - Review at most **once per task**, after all the code changes are made. Never after each edit.
   - Call `review_changes` with `trigger: "auto"` and `path` set to the current working directory.
   - Check findings against the code before reporting them; show severity, `file:line` and the fix.
   - Always end with the `reviews_left` line.
   - Don't fix anything unless the user asks.
4. To look at a review that already exists, use `get_review` (it never uses a review).
