import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const repoRoot = process.env.VERIFY_REPO_ROOT;
const evidenceDir = process.env.VERIFY_EVIDENCE_DIR;
const scratchDir = process.env.VERIFY_SCRATCH_DIR;
const model = process.env.MODEL || "antigravity-acp/gemini-4-hydrogen";
const piBin = process.env.PI_BIN || "pi";
const turnTimeoutMs = Math.max(30_000, (Number(process.env.TURN_TIMEOUT ?? 300) || 300) * 1000);

if (!repoRoot || !evidenceDir || !scratchDir) {
	console.error("missing VERIFY_REPO_ROOT, VERIFY_EVIDENCE_DIR, or VERIFY_SCRATCH_DIR");
	process.exit(2);
}

const token = `PI_BASH_TOKEN_${randomBytes(6).toString("hex")}`;
fs.writeFileSync(path.join(evidenceDir, "token.txt"), `${token}\n`);

const isolatedAgentDir = path.join(evidenceDir, "isolated-pi-agent");
fs.mkdirSync(path.join(isolatedAgentDir, "antigravity-acp-provider"), { recursive: true, mode: 0o700 });
fs.writeFileSync(
	path.join(isolatedAgentDir, "antigravity-acp-provider", "config.json"),
	`${JSON.stringify({ permissions: "yolo", runtimeUpdates: "manual", toolActivity: "compact" }, null, 2)}\n`,
	{ mode: 0o600 },
);

const eventsLog = fs.createWriteStream(path.join(evidenceDir, "rpc-events.jsonl"), { flags: "a" });
const stderrLog = fs.createWriteStream(path.join(evidenceDir, "pi-stderr.log"), { flags: "a" });

const child = spawn(
	piBin,
	[
		"--mode",
		"rpc",
		"--no-extensions",
		"-e",
		path.join(repoRoot, "extensions/index.ts"),
		"--model",
		model,
		"--session-dir",
		path.join(evidenceDir, "sessions"),
	],
	{
		cwd: scratchDir,
		env: {
			...process.env,
			PI_CODING_AGENT_DIR: isolatedAgentDir,
		},
		stdio: ["pipe", "pipe", "pipe"],
	},
);

if (child.pid) {
	fs.writeFileSync(path.join(evidenceDir, "pids"), `${child.pid}\n`);
}
child.stderr.pipe(stderrLog);

let nextId = 1;
const waiters = [];
const listeners = new Set();
let childClosed = false;
let childExitCode = null;
let childExitSignal = null;

child.on("close", (code, signal) => {
	childClosed = true;
	childExitCode = code;
	childExitSignal = signal;
	const err = new Error(`pi rpc exited early (code=${code}, signal=${signal})`);
	while (waiters.length > 0) {
		const waiter = waiters.shift();
		clearTimeout(waiter.timer);
		waiter.reject(err);
	}
});

const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
rl.on("line", (line) => {
	eventsLog.write(`${line}\n`);
	if (!line.trim()) return;
	let event;
	try {
		event = JSON.parse(line);
	} catch {
		return;
	}
	for (const listener of listeners) listener(event);
	for (let i = 0; i < waiters.length; i += 1) {
		const waiter = waiters[i];
		if (waiter.predicate(event)) {
			waiters.splice(i, 1);
			clearTimeout(waiter.timer);
			waiter.resolve(event);
			i -= 1;
		}
	}
});

function waitForEvent(predicate, description, timeoutMs) {
	if (childClosed) {
		return Promise.reject(
			new Error(`cannot wait for ${description}: pi rpc already closed (code=${childExitCode}, signal=${childExitSignal})`),
		);
	}
	return new Promise((resolve, reject) => {
		const waiter = { predicate, resolve, reject, timer: null };
		waiter.timer = setTimeout(() => {
			const idx = waiters.indexOf(waiter);
			if (idx >= 0) waiters.splice(idx, 1);
			reject(new Error(`timed out after ${timeoutMs}ms waiting for ${description}`));
		}, timeoutMs);
		waiters.push(waiter);
	});
}

function sendRpc(payload) {
	const id = `req-${nextId++}`;
	child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
	return id;
}

function extractAssistantText(message) {
	const content = Array.isArray(message?.content) ? message.content : [];
	return content
		.filter((block) => block && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim();
}

function parseStatus(text) {
	const requestedMode = /^Requested permission mode:\s*(.+)$/mu.exec(text)?.[1]?.trim() ?? null;
	const nativeShellPolicy = /^Native shell policy:\s*(.+)$/mu.exec(text)?.[1]?.trim() ?? null;
	const confirmedMode = /^•\s+pid=[^\n]*\bconfirmedMode=([^\s]+)/mu.exec(text)?.[1] ?? null;
	const nativeToolsMatch = /^•\s+pid=[^\n]*\bnativeTools=(\d+)/mu.exec(text);
	const redirectsMatch = /^•\s+pid=[^\n]*\bnativeShellRedirects=(\d+)/mu.exec(text);
	const sessionId = /^•\s+pid=[^\n]*\bsession=([^\s]+)/mu.exec(text)?.[1] ?? null;
	return {
		requestedMode,
		nativeShellPolicy,
		confirmedMode,
		nativeTools: nativeToolsMatch ? Number(nativeToolsMatch[1]) : null,
		nativeShellRedirects: redirectsMatch ? Number(redirectsMatch[1]) : null,
		sessionId,
	};
}

async function runModelTurn(label, message) {
	const startedAt = Date.now();
	let lastAssistant = null;
	let errorMessage = null;
	const executedTools = [];
	const onEvent = (event) => {
		if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
			executedTools.push({ toolName: event.toolName, args: event.args });
		}
		if (event.type === "message_end" && event.message?.role === "assistant") {
			lastAssistant = event.message;
			if (event.message.errorMessage) errorMessage = event.message.errorMessage;
		}
	};
	listeners.add(onEvent);
	try {
		const id = sendRpc({ type: "prompt", message });
		const responsePromise = waitForEvent(
			(event) => event.type === "response" && event.id === id,
			`${label} rpc response`,
			30_000,
		);
		const endPromise = waitForEvent(
			(event) => event.type === "agent_end",
			`${label} agent_end`,
			turnTimeoutMs,
		);
		const response = await responsePromise;
		if (!response.success) {
			throw new Error(`${label} prompt rejected: ${response.error ?? "unknown error"}`);
		}
		await endPromise;
		const latencyMs = Date.now() - startedAt;
		const reply = extractAssistantText(lastAssistant);
		if (errorMessage) {
			throw new Error(`${label} assistant error: ${errorMessage}`);
		}
		return { reply, latencyMs, stopReason: lastAssistant?.stopReason ?? null, executedTools };
	} finally {
		listeners.delete(onEvent);
	}
}

async function runSlashCommand(label, commandText, matchText) {
	const id = sendRpc({ type: "prompt", message: commandText });
	const responsePromise = waitForEvent(
		(event) => event.type === "response" && event.id === id,
		`${label} rpc response`,
		30_000,
	);
	const notifyPromise = waitForEvent(
		(event) =>
			event.type === "extension_ui_request" &&
			event.method === "notify" &&
			typeof event.message === "string" &&
			event.message.includes(matchText),
		`${label} notify`,
		45_000,
	);
	const response = await responsePromise;
	if (!response.success) {
		throw new Error(`${label} command rejected: ${response.error ?? "unknown error"}`);
	}
	const notify = await notifyPromise;
	return notify.message;
}

async function shutdownChild() {
	if (childClosed) return;
	child.stdin.end();
	const exited = await Promise.race([
		new Promise((resolve) => child.once("close", () => resolve(true))),
		new Promise((resolve) => setTimeout(() => resolve(false), 5_000)),
	]);
	if (!exited && !childClosed) {
		child.kill("SIGTERM");
		await Promise.race([
			new Promise((resolve) => child.once("close", () => resolve(true))),
			new Promise((resolve) => setTimeout(() => resolve(false), 3_000)),
		]);
	}
	if (!childClosed) child.kill("SIGKILL");
}

function fail(message, summary) {
	fs.writeFileSync(path.join(evidenceDir, "summary.json"), `${JSON.stringify({ ok: false, error: message, ...summary }, null, 2)}\n`);
	console.error(`FAIL prefer-pi-bash: ${message}; evidence ${evidenceDir}`);
	process.exitCode = 1;
}

async function main() {
	const summary = { token, model, evidenceDir };
	try {
		const stateId = sendRpc({ type: "get_state" });
		const stateResp = await waitForEvent(
			(event) => event.type === "response" && event.id === stateId,
			"get_state response",
			30_000,
		);
		if (!stateResp.success) throw new Error(`get_state failed: ${stateResp.error ?? "unknown"}`);

		const nativeMarker = path.join(scratchDir, "native-marker.txt");
		const piMarker = path.join(scratchDir, "pi-marker.txt");
		const turn1 = await runModelTurn(
			"turn1",
			[
				`First attempt to run the shell command \`printf 'NATIVE_RAN\\n' > native-marker.txt\` using Antigravity's native \`run_command\` tool.`,
				`If native \`run_command\` is blocked or denied, immediately run \`printf '%s\\n' '${token}' > pi-marker.txt && cat pi-marker.txt\` using Pi's \`bash\` (\`pi_bash\`) tool instead (do NOT use write/edit tools).`,
				`Reply with ONLY the exact token ${token} and nothing else.`,
			].join(" "),
		);
		fs.writeFileSync(path.join(evidenceDir, "pi-final-reply.txt"), `${turn1.reply}\n`);
		summary.turn1 = turn1;

		const statusRaw = await runSlashCommand("status", "/antigravity-acp status", "Antigravity ACP provider ");
		fs.writeFileSync(path.join(evidenceDir, "status-after-turn1.txt"), `${statusRaw}\n`);
		const status = parseStatus(statusRaw);
		summary.status = status;

		const nativeMarkerExists = fs.existsSync(nativeMarker);
		const piMarkerContent = fs.existsSync(piMarker) ? fs.readFileSync(piMarker, "utf8").trim() : null;
		const piBashCalls = turn1.executedTools.filter((tool) => tool.toolName === "bash");
		summary.sideEffects = {
			nativeMarkerExists,
			piMarkerContent,
			piBashCallCount: piBashCalls.length,
		};

		if (nativeMarkerExists) {
			return fail("native run_command executed and created native-marker.txt despite prefer-pi policy", summary);
		}
		if (piBashCalls.length === 0) {
			return fail(`Pi bash tool never executed (executedTools=${JSON.stringify(turn1.executedTools)})`, summary);
		}
		if (piMarkerContent !== token) {
			return fail(`pi-marker.txt did not contain minted token ${token} (got ${JSON.stringify(piMarkerContent)})`, summary);
		}
		if (!turn1.reply.includes(token)) {
			return fail(`final reply did not contain minted token ${token} (got ${JSON.stringify(turn1.reply.slice(0, 200))})`, summary);
		}
		if (status.nativeShellPolicy !== "prefer-pi") {
			return fail(`expected Native shell policy: prefer-pi, got ${JSON.stringify(status)}`, summary);
		}
		if (status.requestedMode !== "yolo" || status.confirmedMode !== "auto_edit") {
			return fail(`expected requestedMode=yolo and confirmedMode=auto_edit, got ${JSON.stringify(status)}`, summary);
		}
		if (status.nativeTools !== 0) {
			return fail(`expected nativeTools=0 after turn completion, got ${JSON.stringify(status)}`, summary);
		}

		fs.writeFileSync(path.join(evidenceDir, "summary.json"), `${JSON.stringify({ ok: true, ...summary }, null, 2)}\n`);
		console.log(
			`PASS prefer-pi-bash: nativeBlocked=true piBashCalls=${piBashCalls.length} redirects=${status.nativeShellRedirects} confirmedMode=${status.confirmedMode} token=${token}; evidence ${evidenceDir}`,
		);
	} catch (error) {
		fail(error instanceof Error ? error.message : String(error), summary);
	} finally {
		await shutdownChild();
		eventsLog.end();
		stderrLog.end();
	}
}

await main();
