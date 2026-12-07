# Mid-turn steer delivery

A message Pi appends with `deliverAs: "steer"` while the model's turn is still open, such as a pi-herdr-agents `subagent_result`, a pi-bg-tasks completion notice, or a user typing mid-turn, reaches the model in the same Pi turn: inline with an eligible Pi tool result when one fits, or via an automatic warm `session/prompt` drain before the Pi turn closes when held back (e.g. behind a permission answer). It is never dropped silently or left waiting for a manual follow-up prompt.

## Sub-features

- `steer-tool`: steer appended after a small Pi tool result (`<= 8,000` UTF-8 bytes combined). The model sees it inline with the tool result in the same turn.
- `steer-large-tool`: steer appended when the MCP tool result + steer would exceed `8,000` UTF-8 bytes (below Antigravity's `10,000`-byte `.system_generated/steps/<N>/output.txt` spill cliff). Held back from the MCP `CallToolResult` so `output.txt` spill cannot hide it, and delivered either inline on a subsequent small tool result in the same turn or via an automatic warm `session/prompt` drain before the Pi turn closes.
- `steer-parallel`: steer appended after several parallel tool results. Attached once, to the last result that fits `<= 8,000` UTF-8 bytes combined.
- `steer-permission`: steer appended after a permission answer. A permission answer carries no content, so the provider holds the steer until either a subsequent tool result in the same turn carries it or the primary ACP prompt finishes, then automatically drains it in a warm `session/prompt` before closing the Pi turn.

## How to get to it (user POV)

- Run a subagent from a session whose model is `antigravity-acp/*` and let it finish while the parent is executing a tool call.
- Finish a `pi-bg-tasks` background task while the session is executing a tool call.
- Type a message into the TUI while the session is executing a tool call.

## Driving it with bin/verify.sh

Preconditions: `verify.sh doctor` passes; the account is logged in to the runtime.

- Run the real drives (inline small tool + oversized spilled tool):
  - `MODEL=antigravity-acp/gemini-3.8-flash .pi/skills/verify-pi-antigravity-acp-provider/bin/verify.sh all`
  - Observable result: `PASS doctor`, `PASS steer-tool`, and `PASS steer-large-tool`. In `steer-large-tool`, `verify_hold_and_steer` returns > 12,000 bytes so `agy` spills the MCP tool output to `output.txt`, yet the model still replies with the exact `STEER-...` token without calling `view_file` because the provider held back the steer from the oversized `CallToolResult` and automatically drained it via a warm `session/prompt` before ending the Pi turn.
- Prove the harness detects the bug on an unfixed build:
  - `VERIFY_REPO_ROOT=/path/to/checkout@main .pi/skills/verify-pi-antigravity-acp-provider/bin/verify.sh steer-tool`
  - Observable result on a build without the fix: `FAIL steer-tool: reply lacks steer token ...` and `pi-final-reply.txt` reads `NO_STEER`.
- Cover the permission path at protocol level:
  - `npx vitest run test/steer-continuation.test.ts`
  - Observable result: all pass. The permission cases assert that a steer held back behind permission answers is automatically drained in a warm `session/prompt` before the Pi turn ends, once, with nothing the model already saw.

## Gotchas

- The token is minted inside the tool and never appears in the prompt, so a reply can carry it only if the steer was delivered. Do not move the token into the prompt.
- A model that ignores the tool call and answers from the prompt alone produces a FAIL with no `token.txt`; read `pi-events.jsonl` before blaming the provider.
- The real drive covers the tool path only. Pi print mode cannot answer a permission prompt, so `steer-permission` has no real-surface recipe.
