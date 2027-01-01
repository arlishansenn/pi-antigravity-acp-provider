# Session restore

A Pi session that used an `antigravity-acp/*` model resumes its warm Antigravity ACP session after a Pi restart, so the next prompt sends only the unseen delta.

## Sub-features

- `restore-warm`: `pi --continue` reuses the saved ACP session id and ledger.
- `restore-stale`: a changed conversation prefix forces reconstruction. Instruction changes alone can travel as a prompt update.

## How to get to it (user POV)

- Exit Pi, restart it in the same directory, run `pi --continue`, send a prompt.

## Driving it with bin/verify.sh

Preconditions: none for the protocol-level recipe.

- Run `.pi/skills/verify-pi-antigravity-acp-provider/bin/rpc-check.py` with Python 3 on macOS or Linux. `initial.json` and `resume.json` must agree on the session ID. Require `restored=true` and token recall after `--continue`.
- Protocol cases:
  - `npx vitest run test/session-store.test.ts test/session-store-concurrency.test.ts test/runtime-safety.test.ts test/runtime.test.ts`
  - Observable result: passed.

## Gotchas

- The ledger is keyed by Pi session id and stored under `PI_CODING_AGENT_DIR` or `~/.pi/agent`. Keep the same agent directory, `GEMINI_HOME`, session directory and working directory across the restart.
