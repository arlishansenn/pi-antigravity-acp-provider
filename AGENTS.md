# pi-antigravity-acp-provider

## Enforced Invariants

| Rule | Enforced By |
| --- | --- |
| Mid-turn `deliverAs: "steer"` messages that cannot ride inline on an MCP `CallToolResult` (permission-only continuations or oversized payloads) must be drained automatically via warm `session/prompt` before the Pi turn closes (`writer.done("stop")`), because Pi's `agentLoop` has already consumed `steeringQueue`. | `AntigravityRuntime.stream` (`src/runtime.ts`), `buildHeldBackPromptParts` (`src/stream/context.ts`), `test/steer-continuation.test.ts` (`npm run check`) |
| Inline MCP `CallToolResult` steer attachments must stay `<= MAX_INLINE_MCP_CARRIER_BYTES` (`8,000` UTF-8 bytes) so Antigravity's `10,000`-byte `.system_generated/steps/<N>/output.txt` spill cannot replace the model-visible tool response and swallow the wakeup. | `selectInlineCarrier` (`src/runtime.ts`), `MAX_INLINE_MCP_CARRIER_BYTES` (`src/constants.ts`), `test/fixtures/fake-agent.mjs` (`> 10,000`-byte spill model), `test/steer-continuation.test.ts`, `.pi/skills/verify-pi-antigravity-acp-provider/bin/verify.sh steer-large-tool` |
| Outbound ACP `session/prompt` payloads (including held-back drain prompts and compaction summarization envelopes) must stay within `MAX_PROMPT_BYTES` (`180 KiB`) / `MAX_OUTBOUND_JSON_RPC_BYTES` (`192 KiB`). | `assertPromptFitsAgent` (`src/stream/context.ts`), `AntigravityAcpConnection.prompt` (`src/acp/connection.ts`), `test/context-budget.test.ts` (`npm run check`) |
| Changes to `src/runtime.ts` or `src/stream/` must pass both CI protocol gates (`npm run check`, `npm run pack:check`, `npm run test:packed`) and real-surface `verify.sh all` (`steer-tool` + `steer-large-tool`). | `.github/workflows/ci.yml`, `.pi/skills/verify-pi-antigravity-acp-provider/bin/verify.sh` |
