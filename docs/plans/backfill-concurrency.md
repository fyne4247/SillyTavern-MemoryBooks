# Plan: faster, self-retrying branch backfill (branch `feat/backfill-concurrency`)

## Already true (no change)
- A failure already stops that branch: its later jobs are skipped (greyed, no check), and the other branches go on. Your run ended because all 3 chats with work left had failed.

## 1. Automatic retries
- New setting, "Branch backfill memory retries": default 2 (the same as regular memories), range 0–5, 2 s apart.
- It applies only to retryable errors, using the regular memory rule (truncated or invalid JSON counts as retryable).
- Backfill side prompts use each side prompt's own "auto-retry" setting (0–5, 5 s × attempt), like normal runs.
- The timeline shows "retry 1 of 2" on the current job. A branch fails only after its last retry.
- Never retried: stops, a changed chat or book, profile problems, prompt too long.

## 2. Retry failed chats from the popup
- When chats failed, the finished popup gets a "Retry failed" button. It rescans and runs only those chats, with no preview, and counts carry on.
- The paused entry in the jobs list stays as it is now (Resume and Discard).

## 3. Concurrency
- New setting, "Branch backfill chats at once": default 3, minimum 1, no upper limit (your provider's rate limits are the only cap).
- Separate branches run at the same time, up to that number.
- Within one branch, memories stay in order (each uses the earlier ones as context), and each side prompt stays in order with itself.
- Different side prompts for the same range run together, up to your side prompt concurrency setting. A side prompt can run while the next memory generates.
- Shared history before a fork is still generated once. Branches that need it wait for that one result.
- Saves stay one at a time per book.
- Pause lets running jobs finish, then stops. Stop cancels all of them.
- The timeline can mark several jobs as current.

## Settings placement
- Both new settings go next to "Bind closed chats at the end of a branch backfill", with help text that mentions rate limits and cost.

## Tests and docs
- Engine tests: ordering per branch, shared ranges generated once, retry counts and the retryable rule, Retry failed, pause and stop with several jobs running, the chats limit respected.
- Locale keys for all non-English locales, reference manual, rebuild, full test suite.
