# Permission broker

In a prompting Antigravity permission mode, a native action the runtime wants to run appears in Pi as the tool call `antigravity_acp_permission`; Pi's answer returns to the runtime as the ACP permission response.

## Sub-features

- `permission-answer`: allow or reject once, continuation completes.
- `permission-steer`: a steer that arrives with the answer is held back until a subsequent tool result in the same turn or automatically drained in a warm `session/prompt` before the Pi turn ends.

## How to get to it (user POV)

- Switch the provider to `default` or `auto-edit` with `/antigravity-acp`, then ask for a native command.

## Driving it with bin/verify.sh

Preconditions: none for the protocol-level recipe.

- Protocol-level only:
  - `npx vitest run test/steer-continuation.test.ts test/late-tool-result.test.ts`
  - Observable result: passed. The permission cases in `steer-continuation.test.ts` assert that a steer held back behind one or two permission answers is automatically drained before the Pi turn settles, once.

## Gotchas

- Pi print mode cannot answer a permission prompt, so there is no real-surface recipe yet.
