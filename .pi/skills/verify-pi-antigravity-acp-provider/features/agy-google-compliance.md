# Google Antigravity ACP invocation compliance

The provider and its verification harness must call Google's Antigravity runtime strictly through unmodified, supported ACP v1 patterns under Section 6 of the Antigravity Terms of Service, avoiding OAuth harvesting, direct CCPA HTTP calls, tampered binaries, `--agent` `4x`-quota custom-agent trajectories, and stateless raw-LLM-proxy session churn.

## Sub-features

- `C1-signed-unmodified-binary`: `runtime-manifest.json` passes Ed25519 signature verification with `https://dl.google.com/agy-extensions/releases/...` URLs; the resolved server is `agy_acp_server.par`/`.exe` (never a standalone `agy acp` CLI swap lacking HTTP MCP); managed installations match `install-integrity.json` `archiveSha256`, `binaryBytes`, and `harnessBytes`.
- `C2-clean-process-argv`: live OS process-tree inspection (`pi` -> `supervisor.mjs` -> `agy_acp_server.par` -> `localharness_external`) confirms `shell: false` and empty trailing CLI arguments on macOS/Windows (`--uid=` on Linux), with zero `--agent` (`agentScript=true` `4x` quota trigger), `--system-prompt`, `--gemini-dir`, `--dangerously-skip-permissions`, or credential flags.
- `C3-dual-proxy-zero-exfiltration`: routing the `pi` host through a blocking sentinel proxy (`HTTP_PROXY`/`HTTPS_PROXY` + `NODE_USE_ENV_PROXY=1`) and `agy_acp_server` through a separate child observer proxy (`PI_ANTIGRAVITY_ACP_PROXY`) proves `0` Google/CCPA/OAuth connections originate from `pi`/Node while `>= 1` observed `CONNECT` events for the configured Google API or Google host matchers originate from `agy_acp_server`, and `0` raw OAuth tokens (`ya29.*`, `1//*`, `refresh_token`, `access_token`) are written to Pi state or logs.
- `C4-stateful-acp-harness`: `/antigravity-acp status` confirms `mcpHttp=true`, `~/.gemini/antigravity-acp/conversations/<acpSessionId>.meta` exists on disk, and clean multi-turn prompts reuse the same supervisor PID and `acpSessionId` (`rotations=0`) rather than churning 1-shot stateless proxy processes.
- `C5-anti-abuse-and-orphan-cleanup`: enforces `DEFAULT_ROTATION_COOLDOWN_MS >= 600_000`, bounded retry caps (`RESOURCE_EXHAUSTED_MAX_RETRIES <= 2`, `TRANSIENT_MODEL_MAX_RETRIES <= 1`), `0` `agentScript=true` / `TOS_VIOLATION` lines in stderr, and `0` orphaned `agy_acp_server.par` / `localharness_external` PIDs after Pi exits.
- `C6-client-info-audit`: inspects `clientInfo.name` in `src/acp/connection.ts`; retains `"t3-code"` as the explicitly approved allowlist alias (emitting a visible `WARN` so `antigravity-acp/claude-opus-5-5` and `claude-sonnet-5-5` remain unlocked), fails unconditionally on any unapproved alias, and fails on `"t3-code"` only when `STRICT_GOOGLE_CLIENT_INFO=1`.

## How to get to it (user POV)

- Run normal multi-turn conversations on any `antigravity-acp/*` model in Pi after authenticating through `/login` -> **Google Antigravity (ACP)**.

## Driving it with bin/verify.sh

Preconditions: `verify.sh doctor` passes (which already executes the zero-token `--mode preflight` checks).

- Run the live 2-turn compliance audit:
  - `.pi/skills/verify-pi-antigravity-acp-provider/bin/verify.sh agy-compliance`
  - Observable result: `PASS agy-compliance:` reporting `signed=true`, `argv=[]`, `parentGoogleConnects=0`, `agyChildGoogleConnects>=1`, `warmReuse=<uuid>`, `secretLeaks=0`, `leakedPids=0`, plus `compliance.json`, `parent-proxy.jsonl`, and `acp-child-proxy.jsonl` under the evidence directory.
- Enforce strict `clientInfo.name === "pi-antigravity-acp-provider"` checking:
  - `STRICT_GOOGLE_CLIENT_INFO=1 .pi/skills/verify-pi-antigravity-acp-provider/bin/verify.sh doctor`

## Gotchas

- `agy-compliance` uses an isolated `PI_CODING_AGENT_DIR` inside the evidence directory so `sessions.json` and `config.json` can be scanned for secret leaks without touching `~/.pi/agent/antigravity-acp-provider/sessions.json`.
- Both observer proxies automatically chain to `FAULT_UPSTREAM`, `HTTPS_PROXY`, `HTTP_PROXY`, or macOS `scutil --proxy` HTTP settings when an outbound proxy is required to reach Google.
