#!/usr/bin/env bash
# Usage: fault-run.sh <pass|stall|swallow|close> <host-regex> <port> [threshold-bytes]
set -euo pipefail
SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="${VERIFY_REPO_ROOT:-$(cd "$SKILL_DIR/../../.." && pwd)}"
MODE="$1"; MATCH="$2"; PORT="$3"; THRESHOLD="${4:-16384}"
MODEL="${MODEL:-antigravity-acp/gemini-4-hydrogen}"
UPSTREAM="${FAULT_UPSTREAM:-${HTTPS_PROXY:-}}"
EVIDENCE="${VERIFY_EVIDENCE_ROOT:-$HOME/.cache/verify-pi-antigravity-acp-provider}/fault-$MODE-$(date +%Y%m%d-%H%M%S)-$$"
mkdir -m 700 -p "$EVIDENCE/sessions"
chmod 700 "$EVIDENCE"
node "$SKILL_DIR/bin/fault-proxy.mjs" --port "$PORT" --log "$EVIDENCE/proxy.jsonl" --mode "$MODE" --match "$MATCH" \
	--threshold "$THRESHOLD" ${UPSTREAM:+--upstream "$UPSTREAM"} &
PROXY_PID=$!
cleanup() {
  kill "$PROXY_PID" 2>/dev/null || true
  wait "$PROXY_PID" 2>/dev/null || true
  if [ -n "${SCRATCH:-}" ]; then rm -rf "$SCRATCH"; fi
}
SCRATCH=''
trap cleanup EXIT
sleep 1
kill -0 "$PROXY_PID" && grep -q '"kind":"listening"' "$EVIDENCE/proxy.jsonl" || exit 1
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/verify-agy-fault-XXXXXX")"
START=$(date +%s)
set +e
(cd "$SCRATCH" && PI_ANTIGRAVITY_ACP_PROXY="http://127.0.0.1:$PORT" timeout "${TURN_TIMEOUT:-1800}" pi -p --mode json --no-extensions \
	-e "$REPO_ROOT/extensions/index.ts" --model "$MODEL" --session-dir "$EVIDENCE/sessions" \
	"Reply with exactly: FAULT_PROBE_OK" > "$EVIDENCE/pi-events.jsonl" 2> "$EVIDENCE/pi-stderr.log")
EXIT=$?
set -e
END=$(date +%s)
node "$SKILL_DIR/bin/final-reply.mjs" "$EVIDENCE/pi-events.jsonl" > "$EVIDENCE/pi-final-reply.txt"
ERROR="$(node -e 'const fs=require("fs");let m="";for(const l of fs.readFileSync(process.argv[1],"utf8").split("\n")){if(!l.trim())continue;const e=JSON.parse(l);if(e.type==="message_end"&&e.message?.role==="assistant"&&e.message.errorMessage)m=e.message.errorMessage}process.stdout.write(m)' "$EVIDENCE/pi-events.jsonl")"
printf '%s' "$ERROR" > "$EVIDENCE/error-message.txt"
printf 'mode=%s match=%s threshold=%s model=%s repo_head=%s pi_exit=%s seconds=%s\n' "$MODE" "$MATCH" "$THRESHOLD" "$MODEL" \
	"$(git -C "$REPO_ROOT" rev-parse --short HEAD)" "$EXIT" "$((END - START))" | tee "$EVIDENCE/run.env"
echo "evidence=$EVIDENCE"
node --experimental-strip-types --input-type=module - "$REPO_ROOT" "$EVIDENCE" "$MODE" "$EXIT" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const [root, dir, mode, exit] = process.argv.slice(2);
const { classifyFailure } = await import(pathToFileURL(path.join(root, 'src/acp/failure-classes.ts')));
const read = file => fs.readFileSync(path.join(dir, file), 'utf8').trim();
const faults = read('proxy.jsonl').split('\n').filter(line => JSON.parse(line).kind === 'fault').length;
const message = read('error-message.txt');
const url = message.split('\n').find(line => line.startsWith('file:///'));
let detail = message;
if (url) {
  const log = fileURLToPath(url);
  const agent = process.env.PI_CODING_AGENT_DIR || path.join(process.env.HOME, '.pi/agent');
  const allowed = fs.realpathSync(path.join(agent, 'antigravity-acp-provider/errors'));
  if (path.dirname(fs.realpathSync(log)) !== allowed || !log.endsWith('.log') || !fs.lstatSync(log).isFile()) {
    throw Error('Unexpected diagnostic path');
  }
  detail = fs.readFileSync(log, 'utf8');
}
const id = classifyFailure(detail)?.id ?? null;
const allowed = mode === 'stall' ? ['ccpa-read-timeout'] : ['ccpa-connection-reset', 'ccpa-remote-closed', 'ccpa-tls-eof'];
const ok = mode === 'pass' ? exit === '0' && !message && read('pi-final-reply.txt') === 'FAULT_PROBE_OK'
  : faults > 0 && allowed.includes(id) && exit !== '124';
const result = { mode, faults, diagnostic: Boolean(url), id, ok };
fs.writeFileSync(path.join(dir, 'classification.json'), JSON.stringify(result) + '\n');
console.log(result);
if (!ok) process.exitCode = 1;
JS
