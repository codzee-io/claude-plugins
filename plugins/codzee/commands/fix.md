---
description: Fix the findings of a Codzee review (uses no review)
argument-hint: "[review-id] [critical|major|minor]"
---

Arguments: "$ARGUMENTS". The first word is a review ID if it isn't a severity;
the severity word is the lowest severity to fix (default: `major`, which means critical and major).

1. Call the Codzee `get_review` tool with the review ID, or with none to get this
   repository's latest review. This does not use a review.
2. For each finding at or above that severity:
   - Read the code at `file`, lines `startLine` (or `line`) to `line`.
   - Confirm the problem is real. If it isn't, or the code has changed since the review, skip it and say why.
   - If the finding has a `suggestion`, it is the replacement for those lines: apply it if it still fits;
     otherwise write the smallest correct fix yourself.
3. Report what you fixed, what you skipped and why, and what is still open.
4. Do not start a new Codzee review to check the fixes. Mention the user can run
   `/codzee:review` if they want one (it uses 1 editor review).
