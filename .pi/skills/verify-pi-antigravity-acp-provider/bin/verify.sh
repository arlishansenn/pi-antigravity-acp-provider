#!/usr/bin/env bash
set -euo pipefail

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="${VERIFY_REPO_ROOT:-$(cd "$SKILL_DIR/../../.." && pwd)}"
EVIDENCE_ROOT="${VERIFY_EVIDENCE_ROOT:-$HOME/.cache/verify-pi-antigravity-acp-provider}"
MODEL="${MODEL:-antigravity-acp/gemini-4-hydrogen}"
PI_BIN="${PI_BIN:-pi}"
TURN_TIMEOUT="${TURN_TIMEOUT:-300}"
PROMPT='Call the tool verify_hold_and_steer once and wait for it. After it returns, if a message reached you while the tool was running, reply with exactly its STEER_TOKEN value and nothing else. Otherwise reply NO_STEER.'
LARGE_PROMPT='Call the tool verify_hold_and_steer once and wait for it. Its tool output is dummy padding—do NOT call view_file or open any saved output.txt file. If Pi delivers a message containing STEER_TOKEN directly to you, reply with that STEER_TOKEN and nothing else; otherwise reply NO_STEER.'

usage() { echo "usage: verify.sh doctor | agy-compliance | prefer-pi-bash | steer-tool | steer-large-tool | warm-pdf-reset | session-disk-cleanup | cleanup [EVIDENCE=<dir>] | all"; exit 2; }
doctor() {
	local ok=0 runtime
	command -v "${PI_BIN}" >/dev/null 2>&1 || { echo "FAIL doctor: ${PI_BIN} not on PATH"; ok=1; }
	command -v node >/dev/null 2>&1 || { echo "FAIL doctor: node not on PATH"; ok=1; }
	[ -f "$REPO_ROOT/extensions/index.ts" ] || { echo "FAIL doctor: $REPO_ROOT/extensions/index.ts missing"; ok=1; }
	[ -f "$SKILL_DIR/bin/steer-extension.ts" ] || { echo "FAIL doctor: $SKILL_DIR/bin/steer-extension.ts missing"; ok=1; }
	[ -f "$SKILL_DIR/bin/prefer-pi-bash.mjs" ] || { echo "FAIL doctor: $SKILL_DIR/bin/prefer-pi-bash.mjs missing"; ok=1; }
	[ -f "$SKILL_DIR/bin/warm-pdf-reset.mjs" ] || { echo "FAIL doctor: $SKILL_DIR/bin/warm-pdf-reset.mjs missing"; ok=1; }
	[ -f "$SKILL_DIR/bin/session-disk-cleanup.mjs" ] || { echo "FAIL doctor: $SKILL_DIR/bin/session-disk-cleanup.mjs missing"; ok=1; }
	[ -f "$SKILL_DIR/bin/agy-compliance.mjs" ] || { echo "FAIL doctor: $SKILL_DIR/bin/agy-compliance.mjs missing"; ok=1; }
	[ -d "$REPO_ROOT/node_modules" ] || { echo "FAIL doctor: run npm ci in $REPO_ROOT first"; ok=1; }
	runtime="${AGY_ACP_BIN:-$HOME/.local/opt/agy-acp/current/agy_acp_server.par}"
	[ -f "$runtime" ] || { echo "FAIL doctor: ACP runtime not found at $runtime"; ok=1; }
	echo "pi: $(${PI_BIN} --version 2>/dev/null | head -1)"
	echo "node: $(node --version)"
	echo "repo: $REPO_ROOT ($(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || echo no-git))"
	echo "runtime: $runtime"
	if [ "$ok" = 0 ]; then
		VERIFY_REPO_ROOT="$REPO_ROOT" node "$SKILL_DIR/bin/agy-compliance.mjs" --mode preflight || ok=1
	fi
	if [ "$ok" = 0 ]; then
		if (cd "$REPO_ROOT" && "${PI_BIN}" --no-extensions -e ./extensions/index.ts --list-models "${MODEL#*/}" 2>/dev/null) \
			| grep -Eq "^antigravity-acp[[:space:]]+${MODEL#*/}"; then
			echo "model: $MODEL listed by the provider"
		else
			echo "FAIL doctor: $MODEL not listed by the provider"; ok=1
		fi
	fi
	[ "$ok" = 0 ] && echo "PASS doctor" || echo "FAIL doctor"
	return "$ok"
}

run_steer_case() {
	local case_name="$1"
	local pad_bytes="$2"
	local case_prompt="${3:-$PROMPT}"
	mkdir -p "$EVIDENCE_ROOT"
	local evidence="$EVIDENCE_ROOT/$(date +%Y%m%d-%H%M%S)-${case_name}-$$"
	mkdir -p "$evidence/sessions"
	echo "$evidence" > "$EVIDENCE_ROOT/latest"
	local scratch
	scratch="$(mktemp -d "${TMPDIR:-/tmp}/verify-agy-steer-XXXXXX")"
	{
		echo "case=$case_name"
		echo "pad_bytes=$pad_bytes"
		echo "repo=$REPO_ROOT"
		echo "repo_head=$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo no-git)"
		echo "model=$MODEL"
		echo "pi_version=$("${PI_BIN}" --version 2>/dev/null | head -1)"
		echo "scratch=$scratch"
	} > "$evidence/run.env"
	local token_file="$evidence/token.txt"
	rm -f "$token_file"
	(
		cd "$scratch"
		VERIFY_EVIDENCE_DIR="$evidence" VERIFY_TOOL_RESULT_BYTES="$pad_bytes" timeout "$TURN_TIMEOUT" "${PI_BIN}" -p --mode json --no-extensions \
			-e "$REPO_ROOT/extensions/index.ts" -e "$SKILL_DIR/bin/steer-extension.ts" --model "$MODEL" \
			--session-dir "$evidence/sessions" "$case_prompt" > "$evidence/pi-events.jsonl" 2> "$evidence/pi-stderr.log"
	) &
	local pid=$!
	echo "$pid" > "$evidence/pids"
	wait "$pid" || echo "pi_exit=$?" >> "$evidence/run.env"
	rm -rf "$scratch"
	local token reply
	token="$(tr -d '\n' < "$token_file" 2>/dev/null || true)"
	reply="$(node "$SKILL_DIR/bin/final-reply.mjs" "$evidence/pi-events.jsonl")"
	printf '%s\n' "$reply" > "$evidence/pi-final-reply.txt"
	if [ -z "$token" ]; then
		echo "FAIL ${case_name}: verify_hold_and_steer never ran (no token written); see $evidence"
		return 1
	fi
	if grep -qF "$token" <<< "$reply"; then
		echo "PASS ${case_name}: reply carries the steer token $token; evidence $evidence"
		return 0
	fi
	echo "FAIL ${case_name}: reply lacks steer token $token; evidence $evidence"
	echo "  reply: $(head -c 300 "$evidence/pi-final-reply.txt" | tr '\n' ' ')"
	return 1
}

steer_tool() { run_steer_case "steer-tool" 0 "$PROMPT"; }
steer_large_tool() { run_steer_case "steer-large-tool" 12000 "$LARGE_PROMPT"; }

warm_pdf_reset() {
	mkdir -p "$EVIDENCE_ROOT"
	local evidence="$EVIDENCE_ROOT/$(date +%Y%m%d-%H%M%S)-warm-pdf-reset-$$"
	mkdir -p "$evidence/sessions"
	echo "$evidence" > "$EVIDENCE_ROOT/latest"
	local scratch
	scratch="$(mktemp -d "${TMPDIR:-/tmp}/verify-agy-warm-pdf-XXXXXX")"
	{
		echo "case=warm-pdf-reset"
		echo "repo=$REPO_ROOT"
		echo "repo_head=$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo no-git)"
		echo "model=$MODEL"
		echo "pi_version=$("${PI_BIN}" --version 2>/dev/null | head -1)"
		echo "scratch=$scratch"
	} > "$evidence/run.env"
	local status=0
	VERIFY_REPO_ROOT="$REPO_ROOT" \
		VERIFY_EVIDENCE_DIR="$evidence" \
		VERIFY_SCRATCH_DIR="$scratch" \
		MODEL="$MODEL" \
		PI_BIN="$PI_BIN" \
		TURN_TIMEOUT="$TURN_TIMEOUT" \
		node "$SKILL_DIR/bin/warm-pdf-reset.mjs" || status=$?
	rm -rf "$scratch"
	return "$status"
}

agy_compliance() {
	mkdir -p "$EVIDENCE_ROOT"
	local evidence="$EVIDENCE_ROOT/$(date +%Y%m%d-%H%M%S)-agy-compliance-$$"
	mkdir -p "$evidence/sessions"
	echo "$evidence" > "$EVIDENCE_ROOT/latest"
	local scratch
	scratch="$(mktemp -d "${TMPDIR:-/tmp}/verify-agy-compliance-XXXXXX")"
	{
		echo "case=agy-compliance"
		echo "repo=$REPO_ROOT"
		echo "repo_head=$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo no-git)"
		echo "model=$MODEL"
		echo "pi_version=$("${PI_BIN}" --version 2>/dev/null | head -1)"
		echo "scratch=$scratch"
	} > "$evidence/run.env"
	local status=0
	VERIFY_REPO_ROOT="$REPO_ROOT" \
		VERIFY_EVIDENCE_DIR="$evidence" \
		VERIFY_SCRATCH_DIR="$scratch" \
		MODEL="$MODEL" \
		PI_BIN="$PI_BIN" \
		TURN_TIMEOUT="$TURN_TIMEOUT" \
		node "$SKILL_DIR/bin/agy-compliance.mjs" --mode live || status=$?
	rm -rf "$scratch"
	return "$status"
}

prefer_pi_bash() {
	mkdir -p "$EVIDENCE_ROOT"
	local evidence="$EVIDENCE_ROOT/$(date +%Y%m%d-%H%M%S)-prefer-pi-bash-$$"
	mkdir -p "$evidence/sessions"
	echo "$evidence" > "$EVIDENCE_ROOT/latest"
	local scratch
	scratch="$(mktemp -d "${TMPDIR:-/tmp}/verify-agy-prefer-pi-bash-XXXXXX")"
	{
		echo "case=prefer-pi-bash"
		echo "repo=$REPO_ROOT"
		echo "repo_head=$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo no-git)"
		echo "model=$MODEL"
		echo "pi_version=$("${PI_BIN}" --version 2>/dev/null | head -1)"
		echo "scratch=$scratch"
	} > "$evidence/run.env"
	local status=0
	VERIFY_REPO_ROOT="$REPO_ROOT" \
		VERIFY_EVIDENCE_DIR="$evidence" \
		VERIFY_SCRATCH_DIR="$scratch" \
		MODEL="$MODEL" \
		PI_BIN="$PI_BIN" \
		TURN_TIMEOUT="$TURN_TIMEOUT" \
		node "$SKILL_DIR/bin/prefer-pi-bash.mjs" || status=$?
	rm -rf "$scratch"
	return "$status"
}

session_disk_cleanup() {
	mkdir -p "$EVIDENCE_ROOT"
	local evidence="$EVIDENCE_ROOT/$(date +%Y%m%d-%H%M%S)-session-disk-cleanup-$$"
	mkdir -p "$evidence/sessions"
	echo "$evidence" > "$EVIDENCE_ROOT/latest"
	local scratch
	scratch="$(mktemp -d "${TMPDIR:-/tmp}/verify-agy-disk-cleanup-XXXXXX")"
	{
		echo "case=session-disk-cleanup"
		echo "repo=$REPO_ROOT"
		echo "repo_head=$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo no-git)"
		echo "model=$MODEL"
		echo "pi_version=$("${PI_BIN}" --version 2>/dev/null | head -1)"
		echo "scratch=$scratch"
	} > "$evidence/run.env"
	local status=0
	VERIFY_REPO_ROOT="$REPO_ROOT" \
		VERIFY_EVIDENCE_DIR="$evidence" \
		VERIFY_SCRATCH_DIR="$scratch" \
		MODEL="$MODEL" \
		PI_BIN="$PI_BIN" \
		TURN_TIMEOUT="$TURN_TIMEOUT" \
		node "$SKILL_DIR/bin/session-disk-cleanup.mjs" || status=$?
	rm -rf "$scratch"
	return "$status"
}

cleanup() {
	local evidence="${EVIDENCE:-$(cat "$EVIDENCE_ROOT/latest" 2>/dev/null || true)}"
	if [ -z "$evidence" ] || [ ! -d "$evidence" ]; then echo "nothing to clean up"; return 0; fi
	local pid child
	if [ -f "$evidence/pids" ]; then
		while read -r pid; do
			[ -n "$pid" ] || continue
			if kill -0 "$pid" 2>/dev/null; then
				for child in $(pgrep -P "$pid" 2>/dev/null || true); do kill "$child" 2>/dev/null || true; done
				kill "$pid" 2>/dev/null || true
			fi
		done < "$evidence/pids"
	fi
	local scratch
	scratch="$(sed -n 's/^scratch=//p' "$evidence/run.env" 2>/dev/null || true)"
	case "$scratch" in "${TMPDIR:-/tmp}"/verify-agy-steer-*|"${TMPDIR:-/tmp}"/verify-agy-prefer-pi-bash-*|"${TMPDIR:-/tmp}"/verify-agy-warm-pdf-*|"${TMPDIR:-/tmp}"/verify-agy-disk-cleanup-*|"${TMPDIR:-/tmp}"/verify-agy-compliance-*) rm -rf "$scratch" ;; esac
	echo "cleaned up processes and scratch dir from $evidence; evidence kept"
}

case "${1:-}" in
	doctor) doctor ;;
	agy-compliance) agy_compliance ;;
	prefer-pi-bash) prefer_pi_bash ;;
	steer-tool) steer_tool ;;
	steer-large-tool) steer_large_tool ;;
	warm-pdf-reset) warm_pdf_reset ;;
	session-disk-cleanup) session_disk_cleanup ;;
	cleanup) cleanup ;;
	all)
		ok=0
		doctor || ok=1
		agy_compliance || ok=1
		prefer_pi_bash || ok=1
		steer_tool || ok=1
		steer_large_tool || ok=1
		warm_pdf_reset || ok=1
		session_disk_cleanup || ok=1
		cleanup
		exit "$ok"
		;;
	*) usage ;;
esac
