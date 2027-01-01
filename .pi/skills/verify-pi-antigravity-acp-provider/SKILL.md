---
name: verify-pi-antigravity-acp-provider
description: "Drive a pi-antigravity-acp-provider checkout through the real Pi CLI and the real Antigravity ACP runtime: doctor checks, Google Antigravity Section 6 ToS & ACP CLI invocation compliance audit (Ed25519/SHA-256 unmodified binary, clean argv without --agent, dual-proxy zero-exfiltration proof, warm-session reuse, orphan-free exit), Pi tool round trips with mid-turn steer delivery, warm-session PDF rotation and manual /antigravity-acp reset over RPC, isolated GEMINI_HOME session disk cleanup verification, and evidence under ~/.cache/verify-pi-antigravity-acp-provider. Use to prove provider behavior and Google ACP calling compliance end to end after changing src/acp, src/runtime.ts, or src/stream, before opening a PR, or when auditing Antigravity CLI invocation safety."
---

# Verify pi-antigravity-acp-provider

Surface: the Pi CLI with the provider loaded from a checkout (`pi --no-extensions -e ./extensions/index.ts`) talking to the managed Antigravity ACP runtime. Each drive spends real Antigravity model turns. Feature map: [features/README.md](features/README.md).

Use `bin/verify.sh` for the standard suite. Run the RPC and fault checks separately. Run it from any directory. `VERIFY_REPO_ROOT` points it at another checkout, which is how a run proves the harness detects a bug on an unfixed build.

## Launch

No server. Each steer drive starts a short-lived `pi -p` process in a scratch directory; `agy-compliance`, `warm-pdf-reset`, and `session-disk-cleanup` drive multi-turn `pi --mode rpc` processes in scratch directories. Install dependencies once per checkout.

```sh
npm ci                       # in the checkout
VERIFY_REPO_ROOT=/path/to/checkout .pi/skills/verify-pi-antigravity-acp-provider/bin/verify.sh all
```

`all` runs doctor, `agy-compliance`, `prefer-pi-bash`, `steer-tool`, `steer-large-tool`, `warm-pdf-reset`, `session-disk-cleanup`, then `cleanup`, and exits non-zero on any FAIL. `MODEL=antigravity-acp/<id>` overrides the model (default `antigravity-acp/gemini-4-hydrogen`). `PI_BIN` overrides the Pi executable. `TURN_TIMEOUT` bounds one drive/turn in seconds (default 300). `STRICT_GOOGLE_CLIENT_INFO=1` upgrades a non-default ACP `clientInfo.name` allowlist alias from `WARN` to `FAIL`.

## Doctor

```sh
.pi/skills/verify-pi-antigravity-acp-provider/bin/verify.sh doctor
```

Read-only, no model turn. Checks `pi` and `node` on PATH, the provider entry `extensions/index.ts` and skill helpers exist, `node_modules` is installed, the ACP runtime is present (`AGY_ACP_BIN` or `~/.local/opt/agy-acp/current/agy_acp_server.par`), runs `agy-compliance.mjs --mode preflight` (verifying `runtime-manifest.json` Ed25519 signature + `dl.google.com` origin, `install-integrity.json` SHA-256 and exact unmodified `agy_acp_server.par` / `localharness_external` byte sizes, zero direct Google API URLs or prohibited `--agent` / `shell: true` flags in `src/`, anti-churn cooldown/retry limits, and `clientInfo.name` disclosure), and confirms `pi --list-models` lists the model. Run it before each fresh drive and after any failed drive.

## Drive

- `.pi/skills/verify-pi-antigravity-acp-provider/bin/rpc-check.py` uses Python 3 on macOS or Linux. It runs doctor before each Pi process, checks `--continue` and rejects a native tool request. Look for `PASS restore` and `PASS deny`. The printed `rpc-check-*` directory keeps only JSON observations. No credential goes into that directory.

- `verify.sh agy-compliance`: proves the provider does not invoke `agy_acp_server` using patterns prohibited or penalized by Google (ToS Section 6 `403 TOS_VIOLATION` triggers, `--agent` `agentScript=true` `4x`-quota custom agents, or stateless raw-LLM-proxy per-turn churn). Runs `pi --mode rpc` behind two separate local HTTP CONNECT observer proxies (`HTTP_PROXY`/`HTTPS_PROXY` on the Pi host with `NODE_USE_ENV_PROXY=1` actively blocking direct Google API calls, and `PI_ANTIGRAVITY_ACP_PROXY` observing the `agy_acp_server` child tree). Asserts `0` direct Google connections from Pi/Node and `>= 1` matching Google tunnels from `agy_acp_server`; inspects live `ps` argv of `supervisor.mjs` -> `agy_acp_server.par` -> `localharness_external` for zero prohibited flags; confirms Turn 2 reuses the same supervisor PID and `acpSessionId` (`mcpHttp=true`, `rotations=0`, native `conversations/<id>.meta` present); scans the isolated `PI_CODING_AGENT_DIR`, sessions, and logs for `0` leaked OAuth tokens (`ya29.*`, `1//*`) and `0` `agentScript=true` / `TOS_VIOLATION`; and verifies `0` orphaned child PIDs after Pi exits. Details in [features/agy-google-compliance.md](features/agy-google-compliance.md).
- `verify.sh prefer-pi-bash`: drives `pi --mode rpc` with default `permissions=yolo` and `nativeShell=prefer_pi`, asks the model to attempt Antigravity's native `run_command` (`native-marker.txt`) and fall back to Pi's bridged `bash` (`pi-marker.txt` + minted `PI_BASH_TOKEN_<hex>`). Asserts `native-marker.txt` was NOT created (native `execute` blocked by ACP `reject_once` under `confirmedMode=auto_edit`), Pi's `bash` tool actually ran (`piBashCalls >= 1`) and wrote the minted token to `pi-marker.txt`, the final reply carries the token, and `/antigravity-acp status` reports `Native shell policy: prefer-pi`, `confirmedMode=auto_edit`, and `nativeTools=0`.
- `verify.sh steer-tool`: a fresh print-mode Pi session loads the provider and `bin/steer-extension.ts`, which registers the tool `verify_hold_and_steer`. The prompt asks the model to call that tool once and then reply with the `STEER_TOKEN` value of any message that reached it while the tool ran. The tool mints a random token, writes it to `token.txt` in the evidence directory, delivers it through `pi.sendMessage(..., { deliverAs: "steer" })`, and returns `done`. That is the shape pi-herdr-agents uses for `subagent_result` and pi-bg-tasks for completion notices. The token exists only in the steer message, so a reply that carries it proves the provider delivered the steer to the model in the same turn. `NO_STEER` or any reply without the token is a FAIL. Details in [features/mid-turn-steer.md](features/mid-turn-steer.md).
- `verify.sh steer-large-tool`: runs the same round trip with `VERIFY_TOOL_RESULT_BYTES=12000` so Antigravity spills the MCP `CallToolResult` to `.system_generated/steps/<N>/output.txt`, and instructs the model not to call `view_file`. Passing shows delivery of the token. Use the protocol tests to distinguish a warm drain from inline delivery.
- `verify.sh warm-pdf-reset`: drives a multi-turn `pi --mode rpc` session in a scratch directory containing a synthetic 1-page `doc.pdf` with a freshly minted `PDF_ROTATE_TOKEN_<hex>`. Turn 1 reads `doc.pdf` through Antigravity's native `view_file` tool and asserts `/antigravity-acp status` reports a `native-binary:doc.pdf` rotation with `Active bindings: 0`. Turn 2 asks for the token without reading any files, asserting continuity across the fresh reconstructed ACP session (`pollution=none`, `session=<id2>`). Turn 3 sends `/antigravity-acp reset` via RPC, runs another prompt (`RESET_OK`), and asserts a brand-new ACP session (`id3 !== id2`). Details in [features/warm-session-health.md](features/warm-session-health.md).
- `verify.sh session-disk-cleanup`: isolates `GEMINI_HOME` and `PI_CODING_AGENT_DIR` inside `VERIFY_SCRATCH_DIR` (copying only `acp_token.json` and `settings.json` with mode `0600`, then deleting the scratch copy in `finally`), runs `discoverModels`, an ephemeral `cacheRetention: "none"` turn, persistent RPC Turn 1, `/antigravity-acp reset`, persistent RPC Turn 2, and clean Pi exit. Asserts `0` entries in `conversations/` and `brain/` after `discoverModels`, after the ephemeral turn, and after `/antigravity-acp reset`, and asserts only the active persistent `acpSessionId` exists after Turn 1, Turn 2, and clean exit. Details in [features/session-disk-cleanup.md](features/session-disk-cleanup.md).

## Evidence

Each run writes to `~/.cache/verify-pi-antigravity-acp-provider/<timestamp>-<case>-<pid>/`. The path of the latest run is in `~/.cache/verify-pi-antigravity-acp-provider/latest`.

- `run.env` holds the checkout path, its HEAD, the model, the Pi version, and the scratch directory.
- `token.txt` holds the minted token (`AGY_COMPLIANCE_...`, `PI_BASH_TOKEN_...`, `STEER-...`, or `PDF_ROTATE_TOKEN_...`).
- `pi-events.jsonl` (steer drives) or `rpc-events.jsonl` (`agy-compliance`, `prefer-pi-bash`, `warm-pdf-reset`, `session-disk-cleanup`) holds the raw event stream.
- `compliance.json`, `parent-proxy.jsonl`, and `acp-child-proxy.jsonl` (`agy-compliance`) hold the live binary integrity, OS process tree argv, dual-proxy connection logs, warm-session reuse metrics, and secret-leak scan results.
- `before-after-disk.txt` and `summary.json` (`session-disk-cleanup`) hold per-phase `conversations/` and `brain/` snapshots, `sessions.json` mappings, and pass/fail checks (never credential files).
- `pi-final-reply.txt` holds the extracted final assistant text; `warm-pdf-reset` also writes `turn1-reply.txt`, `turn2-reply.txt`, `turn3-reply.txt`, `status-after-turn1.txt`, `status-after-turn2.txt`, `status-after-reset.txt`, `status-after-turn3.txt`, and `summary.json`.
- `pi-stderr.log` holds provider and runtime stderr.
- `sessions/` holds the Pi session files written through `--session-dir`.

A PASS needs the minted token in the reply (and for `agy-compliance` / `prefer-pi-bash` / `warm-pdf-reset` / `session-disk-cleanup`, the observed proxy/process/side-effect/session/disk invariants). The model saying it received a message or complied with policy is not evidence.

## Cleanup

```sh
EVIDENCE="<dir>" .pi/skills/verify-pi-antigravity-acp-provider/bin/verify.sh cleanup
```

Kills only the Pi PID recorded in `pids` (and its children) if it is still alive, removes the scratch directory named in `run.env`, and keeps every evidence file. Never kill by process name. The drive removes its scratch directory itself when Pi exits; cleanup covers interrupted runs.

## Helpers

- `bin/verify.sh`: doctor, agy-compliance, prefer-pi-bash, steer-tool, steer-large-tool, warm-pdf-reset, session-disk-cleanup, cleanup, all.
- `bin/agy-compliance.mjs`: preflight and live Google Antigravity ACP CLI invocation compliance verifier.
- `bin/prefer-pi-bash.mjs`: Node RPC driver proving native `run_command` is blocked and redirected to Pi's bridged `bash` (`pi_bash`).
- `bin/steer-extension.ts`: Pi extension that registers `verify_hold_and_steer`. Loaded with `-e`; never installed.
- `bin/warm-pdf-reset.mjs`: Node RPC driver for the 3-turn PDF rotation + `/antigravity-acp reset` drive.
- `bin/session-disk-cleanup.mjs`: isolated-`GEMINI_HOME` verifier for `discoverModels`, ephemeral turns, `/antigravity-acp reset`, and persistent session preservation across `conversations/` and `brain/`.
- `bin/final-reply.mjs <pi-events.jsonl>`: prints the final assistant text from a print-mode event stream.
- `bin/fault-proxy.mjs` and `bin/fault-run.sh <pass|stall|swallow|close> <host-regex> <port>`: inject a fault on one upstream host in front of the real runtime. See [features/upstream-failures.md](features/upstream-failures.md).

## Gotchas

- `all` spends real model turns across `agy-compliance`, `prefer-pi-bash`, `steer-tool`, `steer-large-tool`, `warm-pdf-reset`, and `session-disk-cleanup`. Point `MODEL` at a fast, cheap catalog model (default `antigravity-acp/gemini-4-hydrogen`) unless the feature needs another.
- `session-disk-cleanup` copies `acp_token.json` and `settings.json` only into `VERIFY_SCRATCH_DIR` with mode `0600` and deletes them in `finally`; never copy scratch credential files into the evidence directory.
- Hook-like behavior in the provider never reaches an already running Pi session; every drive starts a fresh process, so a checkout edit is picked up by the next run.
- `--no-extensions` drops every other extension, including pi-bg-tasks and pi-herdr-agents. That is intentional: the steer arrives from the verification tool, not from a side effect of another extension.
- Print mode cannot answer a permission prompt. Use RPC for reject-once and `test/steer-continuation.test.ts` for permission plus steer.
