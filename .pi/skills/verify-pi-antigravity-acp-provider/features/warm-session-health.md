# Warm session health and reset

When a warm Antigravity ACP session ingests heavy native binary content (such as a `.pdf`, video, or audio file via Antigravity's native `view_file`), sustains consecutive slow pure-model inference steps, or hits a warm-session `502`/`504` gateway or model-timeout failure, the provider automatically rotates the warm ACP session at the turn boundary so later turns open a fresh ACP session reconstructed from compact Pi text history instead of carrying binary attachments forward. Operators can also inspect per-binding inference latency and rotation history in `/antigravity-acp status` (or `doctor`) and rotate manually with `/antigravity-acp reset` (or `reset --all`) without losing Pi conversation history or Google login credentials.

## Sub-features

- `native-binary-rotation`: detects completed native `view_file` tool calls targeting `.pdf`, video, or audio files (ignoring failed calls, plain text files, and MCP `call_mcp_tool` / `pi_read` calls) and rotates the warm ACP session at turn end (`reason=native-binary:<file>`).
- `slow-inference-rotation`: tracks pure model inference duration per step while pausing the clock during MCP tool execution, permission prompts, and native tool work; rotates at turn end after `PI_ANTIGRAVITY_SLOW_INFERENCE_STREAK` (default `2`) consecutive steps at or above `PI_ANTIGRAVITY_SLOW_INFERENCE_MS` (default `120000` ms), bounded by `PI_ANTIGRAVITY_ROTATION_COOLDOWN_MS` (default `120000` ms).
- `gateway-error-rotation`: drops both the warm binding and its saved `session/resume` mapping on warm `502`/`504` ("The model is currently unreachable") or slow/degraded model-timeout failures so the next turn reconstructs cleanly on a fresh ACP session instead of resuming a stuck backend state.
- `manual-reset-and-telemetry`: `/antigravity-acp reset` (current Pi session) and `/antigravity-acp reset --all` close warm bindings and clear saved ACP mappings while leaving Pi session history and Google OAuth credentials intact; `/antigravity-acp status` and `doctor` report `session=<id>`, `inference health:`, and `Warm-session rotations:`.

## How to get to it (user POV)

- Ask a Pi session on `antigravity-acp/*` to inspect a `.pdf` with Antigravity's native `view_file`, then continue asking follow-up questions in the same Pi session.
- Run `/antigravity-acp status` or `/antigravity-acp doctor` in Pi to inspect `session=<id>`, `inference health: steps=... lastMs=... recentMs=[...] maxMs=... slowStreak=... pollution=...`, and `Warm-session rotations:`.
- Run `/antigravity-acp reset` to discard only the current Pi session's warm ACP backend state, or `/antigravity-acp reset --all` to reset all active and saved warm ACP sessions.

## Driving it with bin/verify.sh

Preconditions: `verify.sh doctor` passes; the account is logged in to the runtime.

- Run the real 3-turn RPC drive:
  - `.pi/skills/verify-pi-antigravity-acp-provider/bin/verify.sh warm-pdf-reset`
  - Observable result: `PASS warm-pdf-reset: token=PDF_ROTATE_TOKEN_<hex> rotated1=<id1> -> s2=<id2> (...) -> reset -> s3=<id3> (...)`. Turn 1 reads a freshly minted synthetic `doc.pdf` via native `view_file` and `/antigravity-acp status` shows `Active bindings: 0` with `Warm-session rotations: 1 (... reason=native-binary:doc.pdf session=<id1> ...)`. Turn 2 recalls the minted token without reading any file on a clean fresh ACP session (`id2 !== id1`, `pollution=none`). `/antigravity-acp reset` drops `id2`, and Turn 3 answers `RESET_OK` on a third distinct ACP session (`id3 !== id2`).
- Cover slow-inference clock exclusion, `502`/timeout rotation, cooldown protection, and `reset --all` at protocol level:
  - `npx vitest run test/session-health.test.ts`
  - Observable result: all tests pass.

## Gotchas

- `warm-pdf-reset` uses `pi --mode rpc` (not `pi -p`) so all three turns and `/antigravity-acp status` / `/antigravity-acp reset` commands run inside a single live Pi process and session.
- Do not pass `--no-tools` to `warm-pdf-reset`: an empty Pi tool list causes the provider to deny Antigravity native tools, which would prevent native `view_file` from running on Turn 1.
- Sustained slow-inference and warm `502`/timeout rotation paths are covered deterministically at protocol level in `test/session-health.test.ts` rather than waiting minutes against the live backend.
