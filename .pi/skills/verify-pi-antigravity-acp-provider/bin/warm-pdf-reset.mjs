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

function buildMinimalPdf(text) {
	const escaped = text.replace(/\\/gu, "\\\\").replace(/\(/gu, "\\(").replace(/\)/gu, "\\)");
	const stream = `BT\n/F1 18 Tf\n50 700 Td\n(${escaped}) Tj\nET\n`;
	const objects = [
		"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
		"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
		"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
		"4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
		`5 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}endstream\nendobj\n`,
	];
	let pdf = "%PDF-1.4\n";
	const offsets = [0];
	for (const obj of objects) {
		offsets.push(Buffer.byteLength(pdf, "utf8"));
		pdf += obj;
	}
	const xrefOffset = Buffer.byteLength(pdf, "utf8");
	pdf += `xref\n0 ${objects.length + 1}\n`;
	pdf += "0000000000 65535 f \n";
	for (let i = 1; i <= objects.length; i += 1) {
		pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
	}
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
	return Buffer.from(pdf, "utf8");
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
	const bindingsMatch = /^Active bindings:\s*(\d+)/mu.exec(text);
	const rotationsMatch = /^Warm-session rotations:\s*(\d+)(?:\s*\((.*)\))?/mu.exec(text);
	const sessionIds = [];
	for (const match of text.matchAll(/^•\s+pid=[^\n]*\bsession=([^\s]+)/gmu)) {
		sessionIds.push(match[1]);
	}
	const healthLines = [];
	for (const match of text.matchAll(/^\s+inference health:\s*(.+)$/gmu)) {
		healthLines.push(match[1].trim());
	}
	return {
		activeBindings: bindingsMatch ? Number(bindingsMatch[1]) : null,
		rotationsTotal: rotationsMatch ? Number(rotationsMatch[1]) : null,
		rotationsDetail: rotationsMatch?.[2] ?? "",
		sessionIds,
		healthLines,
	};
}

const token = `PDF_ROTATE_TOKEN_${randomBytes(6).toString("hex")}`;
const pdfPath = path.join(scratchDir, "doc.pdf");
fs.writeFileSync(pdfPath, buildMinimalPdf(token));
fs.writeFileSync(path.join(evidenceDir, "token.txt"), `${token}\n`);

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

async function runModelTurn(label, message) {
	const startedAt = Date.now();
	let lastAssistant = null;
	let errorMessage = null;
	const onEvent = (event) => {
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
		return { reply, latencyMs, stopReason: lastAssistant?.stopReason ?? null };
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
	console.error(`FAIL warm-pdf-reset: ${message}; evidence ${evidenceDir}`);
	process.exitCode = 1;
}

async function main() {
	const summary = { token, model, evidenceDir, turns: {}, sessions: {} };
	try {
		const stateId = sendRpc({ type: "get_state" });
		const stateResp = await waitForEvent(
			(event) => event.type === "response" && event.id === stateId,
			"initial get_state",
			30_000,
		);
		if (!stateResp.success) {
			throw new Error(`initial get_state failed: ${stateResp.error ?? "unknown"}`);
		}
		summary.piSessionId = stateResp.data?.sessionId ?? null;

		const turn1 = await runModelTurn(
			"turn1-pdf",
			`Use your native Antigravity view_file tool (do NOT use pi_read, pi_bash, or any pi_* tool) to open ${pdfPath} and read the text inside it. Reply with ONLY the exact PDF_ROTATE_TOKEN_... string from that PDF and nothing else.`,
		);
		summary.turns.turn1 = turn1;
		fs.writeFileSync(path.join(evidenceDir, "turn1-reply.txt"), `${turn1.reply}\n`);

		const statusAfterTurn1 = await runSlashCommand("status-after-turn1", "/antigravity-acp status", "Antigravity ACP provider ");
		fs.writeFileSync(path.join(evidenceDir, "status-after-turn1.txt"), `${statusAfterTurn1}\n`);
		const parsed1 = parseStatus(statusAfterTurn1);
		summary.statusAfterTurn1 = parsed1;

		if (!turn1.reply.includes(token)) {
			fail(`turn 1 reply did not contain minted token ${token} (got: ${turn1.reply.slice(0, 200)})`, summary);
			return;
		}
		if (!parsed1.rotationsTotal || parsed1.rotationsTotal < 1 || !parsed1.rotationsDetail.includes("native-binary")) {
			fail(
				`expected native-binary warm-session rotation after Turn 1 PDF read, got rotations=${parsed1.rotationsTotal} detail=${JSON.stringify(parsed1.rotationsDetail)} activeBindings=${parsed1.activeBindings}`,
				summary,
			);
			return;
		}
		if (parsed1.activeBindings !== 0) {
			fail(`expected Active bindings: 0 after Turn 1 auto-rotation, got ${parsed1.activeBindings}`, summary);
			return;
		}
		const rotatedSession1Match = /session=([^\s;)]+)/u.exec(parsed1.rotationsDetail);
		summary.sessions.turn1RotatedSessionId = rotatedSession1Match?.[1] ?? null;

		const turn2 = await runModelTurn(
			"turn2-continuity",
			"Without reading any files or calling any tools, reply with ONLY the exact PDF_ROTATE_TOKEN_... string you read in turn 1 and nothing else.",
		);
		summary.turns.turn2 = turn2;
		fs.writeFileSync(path.join(evidenceDir, "turn2-reply.txt"), `${turn2.reply}\n`);

		const statusAfterTurn2 = await runSlashCommand("status-after-turn2", "/antigravity-acp status", "Antigravity ACP provider ");
		fs.writeFileSync(path.join(evidenceDir, "status-after-turn2.txt"), `${statusAfterTurn2}\n`);
		const parsed2 = parseStatus(statusAfterTurn2);
		summary.statusAfterTurn2 = parsed2;

		if (!turn2.reply.includes(token)) {
			fail(`turn 2 continuity reply did not contain minted token ${token} (got: ${turn2.reply.slice(0, 200)})`, summary);
			return;
		}
		if (parsed2.activeBindings !== 1 || parsed2.sessionIds.length !== 1) {
			fail(`expected 1 active binding after Turn 2, got bindings=${parsed2.activeBindings} sessions=${JSON.stringify(parsed2.sessionIds)}`, summary);
			return;
		}
		const sessionId2 = parsed2.sessionIds[0];
		summary.sessions.turn2SessionId = sessionId2;
		if (summary.sessions.turn1RotatedSessionId && sessionId2 === summary.sessions.turn1RotatedSessionId) {
			fail(`turn 2 reused rotated session ${sessionId2}`, summary);
			return;
		}
		if (!parsed2.healthLines.some((line) => line.includes("pollution=none"))) {
			fail(`expected clean turn 2 session (pollution=none), got ${JSON.stringify(parsed2.healthLines)}`, summary);
			return;
		}

		const resetNotice = await runSlashCommand("manual-reset", "/antigravity-acp reset", "Antigravity ACP warm session reset");
		fs.writeFileSync(path.join(evidenceDir, "status-after-reset.txt"), `${resetNotice}\n`);
		summary.resetNotice = resetNotice;

		const turn3 = await runModelTurn("turn3-post-reset", "Reply with ONLY RESET_OK and nothing else.");
		summary.turns.turn3 = turn3;
		fs.writeFileSync(path.join(evidenceDir, "turn3-reply.txt"), `${turn3.reply}\n`);
		fs.writeFileSync(path.join(evidenceDir, "pi-final-reply.txt"), `${turn3.reply}\n`);

		const statusAfterTurn3 = await runSlashCommand("status-after-turn3", "/antigravity-acp status", "Antigravity ACP provider ");
		fs.writeFileSync(path.join(evidenceDir, "status-after-turn3.txt"), `${statusAfterTurn3}\n`);
		const parsed3 = parseStatus(statusAfterTurn3);
		summary.statusAfterTurn3 = parsed3;

		if (!turn3.reply.includes("RESET_OK")) {
			fail(`turn 3 reply did not contain RESET_OK (got: ${turn3.reply.slice(0, 200)})`, summary);
			return;
		}
		if (parsed3.activeBindings !== 1 || parsed3.sessionIds.length !== 1) {
			fail(`expected 1 active binding after Turn 3, got bindings=${parsed3.activeBindings} sessions=${JSON.stringify(parsed3.sessionIds)}`, summary);
			return;
		}
		const sessionId3 = parsed3.sessionIds[0];
		summary.sessions.turn3SessionId = sessionId3;
		if (sessionId3 === sessionId2) {
			fail(`expected new ACP session after /antigravity-acp reset, but session remained ${sessionId3}`, summary);
			return;
		}

		summary.ok = true;
		fs.writeFileSync(path.join(evidenceDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
		console.log(
			`PASS warm-pdf-reset: token=${token} rotated1=${summary.sessions.turn1RotatedSessionId ?? "?"} -> s2=${sessionId2} (${turn2.latencyMs}ms) -> reset -> s3=${sessionId3} (${turn3.latencyMs}ms); turn1=${turn1.latencyMs}ms; evidence ${evidenceDir}`,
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
