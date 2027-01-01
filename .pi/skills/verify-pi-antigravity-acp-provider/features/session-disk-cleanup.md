# Session disk cleanup

Antigravity ACP writes both `conversations/<sessionId>.{db,db-shm,db-wal,meta}` files and a `brain/<sessionId>/` directory under `$GEMINI_HOME/antigravity-acp` (default `~/.gemini/antigravity-acp`) whenever a session starts. Throwaway sessions created by model discovery, credential verification, OAuth sign-in, quota queries, ephemeral turns (`cacheRetention: "none"` or no `sessionId`), manual `/antigravity-acp reset` calls, and warm-session rotations must remove both their `conversations/<sessionId>.*` files and their `brain/<sessionId>/` directory once discarded. Active and saved persistent Pi sessions must stay intact across normal turn completion and clean Pi exit so `pi --continue` can resume them.

## Sub-features

- `throwaway-probe-cleanup`: `discoverModels`, `verifyApiKey`, `loginGoogle`, and quota probes remove both `conversations/<id>.*` and `brain/<id>/` after the probe finishes, leaving `acp_token.json` and unrelated sessions untouched.
- `ephemeral-turn-cleanup`: turns with `cacheRetention: "none"` or without a `sessionId` close the ACP process and remove both `conversations/<id>.*` and `brain/<id>/` after the turn ends.
- `reset-and-rotation-cleanup`: `/antigravity-acp reset`, `/antigravity-acp reset --all`, native-binary rotation, and prefix-rewind drops remove the discarded ACP session's `conversations/<id>.*` files and `brain/<id>/` directory on disk in addition to deleting the saved mapping in `sessions.json`.
- `persistent-session-preservation`: normal persistent turns, `closeSession`, and clean Pi exit (`runtime.close()`) keep the active or saved `acpSessionId` on disk in both `conversations/` and `brain/`.

## How to get to it (user POV)

- Run model listing, auth checks, or one-shot ephemeral requests and inspect `~/.gemini/antigravity-acp/conversations/` and `~/.gemini/antigravity-acp/brain/`. Neither directory should accumulate orphan UUID entries after those operations finish.
- Run a persistent Pi session on `antigravity-acp/*`, execute `/antigravity-acp reset`, and continue chatting. The replaced ACP session ID should disappear from both `conversations/` and `brain/`, while the active session remains after Pi exits cleanly.

## Driving it with bin/verify.sh

Preconditions are that `verify.sh doctor` passes and the account is logged in to the Antigravity ACP runtime.

- Run the isolated real-surface disk-cleanup drive:
  - `.pi/skills/verify-pi-antigravity-acp-provider/bin/verify.sh session-disk-cleanup`
  - Observable result is `PASS session-disk-cleanup: discoverModels=0 ephemeral=0 reset(<id1>)->0 exit(<id2>)=preserved; evidence <dir>` plus `before-after-disk.txt` and `summary.json` under the evidence directory.
  - The driver isolates `GEMINI_HOME` and `PI_CODING_AGENT_DIR` inside `VERIFY_SCRATCH_DIR`, copies only `acp_token.json` and `settings.json` with mode `0600`, and verifies seven snapshots (`0-initial`, `1-after-discoverModels`, `2-after-ephemeral-turn`, `3-after-persistent-turn1`, `4-after-reset`, `5-after-persistent-turn2`, `6-after-clean-exit`) covering `discoverModels`, an ephemeral `cacheRetention: "none"` turn, a persistent RPC turn, `/antigravity-acp reset`, a second persistent RPC turn, and clean Pi shutdown.
- Cover `removeConversation` recursive `brain/` deletion, quota, `verifyApiKey`, `loginGoogle`, cold reset, `resetAllSessions`, native-binary rotation, prefix-rewind drops, and persistent shutdown at protocol level:
  - `npx vitest run test/auth-health.test.ts test/runtime-safety.test.ts`
  - Observable result is all tests pass.

## Gotchas

- `session-disk-cleanup` never mutates `~/.gemini/antigravity-acp` or `~/.pi/agent`. It copies only `acp_token.json` and `settings.json` into `VERIFY_SCRATCH_DIR/gemini-home/antigravity-acp`, removes the scratch copy in `finally`, and never copies credentials into the evidence directory.
- Phase 1 bundles `src/runtime.ts` and `src/provider.ts` into the scratch directory using the checkout's local `esbuild` so `discoverModels` and the ephemeral `cacheRetention: "none"` turn run directly against the real `agy_acp_server.par` binary.
- Phase 2 passes `--no-extensions --no-tools` to `pi --mode rpc` so the two persistent turns stay cheap and deterministic without triggering native or bridged tools.
- `session-disk-cleanup` runs every snapshot even when an earlier phase leaks, writes the full snapshot table to `before-after-disk.txt` and `summary.json`, and exits non-zero at the end if any phase failed.
