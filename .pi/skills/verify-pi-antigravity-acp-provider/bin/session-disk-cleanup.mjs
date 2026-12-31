#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const CONV_FILE_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:db|db-shm|db-wal|meta)$/iu;

function resolveSourceAcpDir(env = process.env) {
	const home = env.HOME?.trim() || os.homedir();
	const geminiHome = env.GEMINI_HOME?.trim();
	const base = geminiHome
		? (geminiHome === "~" || geminiHome.startsWith("~/") ? path.join(home, geminiHome.slice(1)) : geminiHome)
		: path.join(home, ".gemini");
	return path.join(base, "antigravity-acp");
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
	const sessionIds = [];
	for (const match of text.matchAll(/^•\s+pid=[^\n]*\bsession=([^\s]+)/gmu)) {
		sessionIds.push(match[1]);
	}
	return {
		activeBindings: bindingsMatch ? Number(bindingsMatch[1]) : null,
		sessionIds,
	};
}

function sameSorted(actual, expected) {
	const left = [...actual].sort();
	const right = [...expected].sort();
	return left.length === right.length && left.every((value, idx) => value === right[idx]);
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate, timeoutMs, intervalMs = 100) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await predicate()) return true;
		await sleep(intervalMs);
	}
	return Boolean(await predicate());
}

const sourceAcpDir = resolveSourceAcpDir(process.env);
const isolatedGeminiHome = path.join(scratchDir, "gemini-home");
const isolatedAcpDir = path.join(isolatedGeminiHome, "antigravity-acp");
const isolatedPiAgentDir = path.join(scratchDir, "pi-agent");
const isolatedProviderDir = path.join(isolatedPiAgentDir, "antigravity-acp-provider");
const sessionsJsonPath = path.join(isolatedProviderDir, "sessions.json");

function setupIsolatedDirs() {
	fs.mkdirSync(isolatedGeminiHome, { recursive: true, mode: 0o700 });
	fs.mkdirSync(isolatedAcpDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(isolatedPiAgentDir, { recursive: true, mode: 0o700 });
	fs.mkdirSync(isolatedProviderDir, { recursive: true, mode: 0o700 });

	let copiedToken = false;
	for (const name of ["acp_token.json", "settings.json"]) {
		const src = path.join(sourceAcpDir, name);
		if (!fs.existsSync(src)) continue;
		const dst = path.join(isolatedAcpDir, name);
		fs.copyFileSync(src, dst);
		fs.chmodSync(dst, 0o600);
		if (name === "acp_token.json") copiedToken = true;
	}
	if (!copiedToken && !process.env.GEMINI_API_KEY) {
		throw new Error(`missing Antigravity credentials: ${path.join(sourceAcpDir, "acp_token.json")} not found and GEMINI_API_KEY is unset`);
	}

	fs.writeFileSync(
		path.join(isolatedProviderDir, "config.json"),
		`${JSON.stringify({ permissions: "yolo", runtimeUpdates: "manual", toolActivity: "compact" }, null, 2)}\n`,
		{ mode: 0o600 },
	);
}

function readDiskSnapshot(label) {
	const convDir = path.join(isolatedAcpDir, "conversations");
	const brainDir = path.join(isolatedAcpDir, "brain");
	const conversationFiles = fs.existsSync(convDir) ? fs.readdirSync(convDir).sort() : [];
	const brainDirs = fs.existsSync(brainDir) ? fs.readdirSync(brainDir).sort() : [];
	const conversationSessionIds = [
		...new Set(
			conversationFiles
				.map((name) => CONV_FILE_RE.exec(name)?.[1])
				.filter(Boolean),
		),
	].sort();
	const nonUuidConversationFiles = conversationFiles.filter((name) => !CONV_FILE_RE.test(name));

	let savedSessions = [];
	let sessionsJsonParseError = null;
	if (fs.existsSync(sessionsJsonPath)) {
		try {
			const parsed = JSON.parse(fs.readFileSync(sessionsJsonPath, "utf8"));
			if (Array.isArray(parsed)) {
				savedSessions = parsed
					.filter((record) => record && typeof record.acpSessionId === "string")
					.map((record) => ({
						piSessionId: record.piSessionId,
						acpSessionId: record.acpSessionId,
					}));
			}
		} catch (error) {
			sessionsJsonParseError = error instanceof Error ? error.message : String(error);
		}
	}
	const savedAcpSessionIds = [...new Set(savedSessions.map((entry) => entry.acpSessionId))].sort();

	return {
		label,
		at: new Date().toISOString(),
		conversationFiles,
		conversationSessionIds,
		nonUuidConversationFiles,
		brainDirs,
		savedAcpSessionIds,
		savedSessions,
		...(sessionsJsonParseError ? { sessionsJsonParseError } : {}),
	};
}

function checkExpectations(snapshot, expected) {
	const failures = [];
	if (expected.savedAcpSessionIds !== undefined) {
		if (!sameSorted(snapshot.savedAcpSessionIds, expected.savedAcpSessionIds)) {
			failures.push(
				`sessions.json acpSessionIds expected ${JSON.stringify(expected.savedAcpSessionIds)}, got ${JSON.stringify(snapshot.savedAcpSessionIds)}`,
			);
		}
	}
	if (expected.emptyDisk) {
		if (snapshot.conversationFiles.length > 0) {
			failures.push(
				`conversations/ expected 0 files, got ${snapshot.conversationFiles.length} (${snapshot.conversationFiles.join(", ")})`,
			);
		}
		if (snapshot.brainDirs.length > 0) {
			failures.push(
				`brain/ expected 0 dirs, got ${snapshot.brainDirs.length} (${snapshot.brainDirs.join(", ")})`,
			);
		}
	}
	if (expected.onlySessionId) {
		const sid = expected.onlySessionId;
		if (!UUID_RE.test(sid)) {
			failures.push(`expected a UUID session id, got ${JSON.stringify(sid)}`);
		} else {
			if (snapshot.conversationFiles.length === 0) {
				failures.push(`conversations/ expected files for ${sid}, got 0 files`);
			}
			const strayConvFiles = snapshot.conversationFiles.filter((name) => !name.startsWith(`${sid}.`));
			if (strayConvFiles.length > 0) {
				const orphanIds = snapshot.conversationSessionIds.filter((id) => id !== sid);
				failures.push(
					`conversations/ had orphan/unexpected files beyond ${sid}: orphans=${JSON.stringify(orphanIds)} files=${JSON.stringify(strayConvFiles)}`,
				);
			}
			if (!sameSorted(snapshot.brainDirs, [sid])) {
				failures.push(`brain/ expected [${sid}], got ${JSON.stringify(snapshot.brainDirs)}`);
			}
		}
	}
	if (expected.extraFailures?.length) {
		failures.push(...expected.extraFailures);
	}
	return { ok: failures.length === 0, failures };
}

function formatBeforeAfterReport(phases) {
	const lines = [];
	let prevConvIds = new Set();
	let prevBrainIds = new Set();
	for (const phase of phases) {
		const snap = phase.snapshot;
		const addedConv = snap.conversationSessionIds.filter((id) => !prevConvIds.has(id));
		const removedConv = [...prevConvIds].filter((id) => !snap.conversationSessionIds.includes(id));
		const addedBrain = snap.brainDirs.filter((id) => !prevBrainIds.has(id));
		const removedBrain = [...prevBrainIds].filter((id) => !snap.brainDirs.includes(id));
		lines.push(`=== ${snap.label} [${phase.ok ? "PASS" : "FAIL"}] ===`);
		lines.push(`  sessions.json (${snap.savedAcpSessionIds.length}): ${snap.savedAcpSessionIds.length ? snap.savedAcpSessionIds.join(", ") : "(empty)"}`);
		lines.push(
			`  conversations/ (${snap.conversationFiles.length} files, ${snap.conversationSessionIds.length} uuids): ${snap.conversationFiles.length ? snap.conversationFiles.join(", ") : "(empty)"}`,
		);
		lines.push(`  brain/ (${snap.brainDirs.length} dirs): ${snap.brainDirs.length ? snap.brainDirs.join(", ") : "(empty)"}`);
		if (addedConv.length || removedConv.length || addedBrain.length || removedBrain.length) {
			lines.push(
				`  delta: conversations +[${addedConv.join(", ")}] -[${removedConv.join(", ")}]; brain +[${addedBrain.join(", ")}] -[${removedBrain.join(", ")}]`,
			);
		}
		if (phase.detail) {
			lines.push(`  detail: ${phase.detail}`);
		}
		for (const failure of phase.failures) {
			lines.push(`  FAILURE: ${failure}`);
		}
		lines.push("");
		prevConvIds = new Set(snap.conversationSessionIds);
		prevBrainIds = new Set(snap.brainDirs);
	}
	return `${lines.join("\n").trimEnd()}\n`;
}

async function bundleProviderModules() {
	const requireFromRepo = createRequire(path.join(repoRoot, "package.json"));
	const esbuild = requireFromRepo("esbuild");
	const bundleRoot = path.join(scratchDir, "bundle");
	const bundleAcpDir = path.join(bundleRoot, "src", "acp");
	fs.mkdirSync(bundleAcpDir, { recursive: true });

	// Mirror the package layout expected by import.meta.url lookups in src/acp/*.ts
	// and expose repoRoot/node_modules for packages: "external" ESM imports.
	fs.symlinkSync(path.join(repoRoot, "node_modules"), path.join(bundleRoot, "node_modules"));
	fs.symlinkSync(
		path.join(repoRoot, "runtime-manifest.json"),
		path.join(bundleRoot, "runtime-manifest.json"),
	);
	fs.symlinkSync(
		path.join(repoRoot, "src", "acp", "supervisor.mjs"),
		path.join(bundleAcpDir, "supervisor.mjs"),
	);

	await esbuild.build({
		entryPoints: [
			path.join(repoRoot, "src", "runtime.ts"),
			path.join(repoRoot, "src", "provider.ts"),
		],
		outbase: path.join(repoRoot, "src"),
		outdir: bundleAcpDir,
		outExtension: { ".js": ".mjs" },
		bundle: true,
		splitting: true,
		platform: "node",
		format: "esm",
		packages: "external",
	});

	const runtimeMod = await import(pathToFileURL(path.join(bundleAcpDir, "runtime.mjs")).href);
	const providerMod = await import(pathToFileURL(path.join(bundleAcpDir, "provider.mjs")).href);
	return { runtimeMod, providerMod };
}

function createRpcClient(eventsLog, stderrLog) {
	const child = spawn(
		piBin,
		[
			"--mode",
			"rpc",
			"--no-extensions",
			"--no-tools",
			"-e",
			path.join(repoRoot, "extensions", "index.ts"),
			"--model",
			model,
			"--session-dir",
			path.join(evidenceDir, "sessions"),
		],
		{
			cwd: scratchDir,
			env: {
				...process.env,
				GEMINI_HOME: isolatedGeminiHome,
				PI_CODING_AGENT_DIR: isolatedPiAgentDir,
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
	let closed = false;
	let exitCode = null;
	let exitSignal = null;

	const exitPromise = new Promise((resolve) => {
		child.on("close", (code, signal) => {
			closed = true;
			exitCode = code;
			exitSignal = signal;
			const err = new Error(`pi rpc exited early (code=${code}, signal=${signal})`);
			while (waiters.length > 0) {
				const waiter = waiters.shift();
				clearTimeout(waiter.timer);
				waiter.reject(err);
			}
			resolve({ code, signal });
		});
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
		if (closed) {
			return Promise.reject(
				new Error(`cannot wait for ${description}: pi rpc already closed (code=${exitCode}, signal=${exitSignal})`),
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

	async function closeCleanly() {
		if (closed) return { code: exitCode, signal: exitSignal, forced: false };
		child.stdin.end();
		const clean = await Promise.race([
			exitPromise.then((res) => ({ ...res, forced: false })),
			sleep(15_000).then(() => null),
		]);
		if (clean) return clean;
		if (!closed) child.kill("SIGTERM");
		const afterTerm = await Promise.race([
			exitPromise.then((res) => ({ ...res, forced: true })),
			sleep(3_000).then(() => null),
		]);
		if (afterTerm) return afterTerm;
		if (!closed) child.kill("SIGKILL");
		const finalRes = await exitPromise;
		return { ...finalRes, forced: true };
	}

	return {
		sendRpc,
		waitForEvent,
		runModelTurn,
		runSlashCommand,
		closeCleanly,
	};
}

async function main() {
	fs.mkdirSync(path.join(evidenceDir, "sessions"), { recursive: true });
	const eventsLog = fs.createWriteStream(path.join(evidenceDir, "rpc-events.jsonl"), { flags: "a" });
	const stderrLog = fs.createWriteStream(path.join(evidenceDir, "pi-stderr.log"), { flags: "a" });

	const summary = {
		ok: false,
		model,
		evidenceDir,
		phases: [],
		sessions: {},
		turns: {},
	};

	let phase1Runtime;
	let rpcClient;
	let fatalError = null;

	const recordPhase = (label, expected, detail = "") => {
		const snapshot = readDiskSnapshot(label);
		const verdict = checkExpectations(snapshot, expected);
		const entry = {
			label,
			ok: verdict.ok,
			failures: verdict.failures,
			detail,
			snapshot,
		};
		summary.phases.push(entry);
		return entry;
	};

	try {
		setupIsolatedDirs();

		// Snapshot 0: clean isolated GEMINI_HOME before any ACP call.
		recordPhase("0-initial", { emptyDisk: true, savedAcpSessionIds: [] });

		// Phase 1: in-process discoverModels + ephemeral cacheRetention="none" turn.
		process.env.GEMINI_HOME = isolatedGeminiHome;
		process.env.PI_CODING_AGENT_DIR = isolatedPiAgentDir;
		const { runtimeMod, providerMod } = await bundleProviderModules();
		const { AntigravityRuntime, MANAGED_AUTH_MARKER } = runtimeMod;
		const { createAntigravityProvider } = providerMod;

		phase1Runtime = new AntigravityRuntime(undefined, "yolo");
		const { provider } = createAntigravityProvider(phase1Runtime);
		const modelId = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
		const catalogModel = provider.getModels().find((candidate) => candidate.id === modelId);
		const resolvedModel = catalogModel ?? {
			id: modelId,
			name: modelId,
			api: "antigravity-acp",
			provider: "antigravity-acp",
			baseUrl: "",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 8192,
		};

		const discovered = await phase1Runtime.discoverModels(MANAGED_AUTH_MARKER);
		summary.discoveredModelCount = discovered.length;
		recordPhase(
			"1-after-discoverModels",
			{
				emptyDisk: true,
				savedAcpSessionIds: [],
				extraFailures: discovered.length === 0 ? ["discoverModels returned 0 models"] : [],
			},
			`discovered=${discovered.length}`,
		);

		const ephemeralStart = Date.now();
		const writer = phase1Runtime.stream(
			resolvedModel,
			{
				tools: [],
				messages: [
					{
						role: "user",
						content: "Reply with exactly EPHEMERAL_OK and nothing else.",
						timestamp: Date.now(),
					},
				],
			},
			{ apiKey: MANAGED_AUTH_MARKER, cacheRetention: "none" },
		);
		for await (const _event of writer.stream) void _event;
		const ephemeralLatencyMs = Date.now() - ephemeralStart;
		const ephemeralReply = extractAssistantText(writer.message);
		summary.turns.ephemeral = {
			reply: ephemeralReply,
			latencyMs: ephemeralLatencyMs,
			stopReason: writer.message.stopReason,
			...(writer.message.errorMessage ? { errorMessage: writer.message.errorMessage } : {}),
		};

		// Wait briefly for the post-turn ephemeral dropBinding() + child exit to settle.
		await waitUntil(async () => {
			const snap = await phase1Runtime.snapshot();
			if (snap.bindings !== 0) return false;
			const disk = readDiskSnapshot("ephemeral-settle");
			return disk.conversationFiles.length === 0 && disk.brainDirs.length === 0;
		}, 3_000);

		const ephemeralFailures = [];
		if (writer.message.errorMessage) {
			ephemeralFailures.push(`ephemeral turn error: ${writer.message.errorMessage}`);
		}
		if (!ephemeralReply.includes("EPHEMERAL_OK")) {
			ephemeralFailures.push(`ephemeral reply did not contain EPHEMERAL_OK (got: ${ephemeralReply.slice(0, 200)})`);
		}
		recordPhase(
			"2-after-ephemeral-turn",
			{
				emptyDisk: true,
				savedAcpSessionIds: [],
				extraFailures: ephemeralFailures,
			},
			`reply=${JSON.stringify(ephemeralReply)} latencyMs=${ephemeralLatencyMs}`,
		);

		await phase1Runtime.close();
		phase1Runtime = undefined;

		// Phase 2: live pi --mode rpc persistent turn 1 -> /antigravity-acp reset -> turn 2 -> clean exit.
		rpcClient = createRpcClient(eventsLog, stderrLog);
		const stateId = rpcClient.sendRpc({ type: "get_state" });
		const stateResp = await rpcClient.waitForEvent(
			(event) => event.type === "response" && event.id === stateId,
			"initial get_state",
			30_000,
		);
		if (!stateResp.success) {
			throw new Error(`initial get_state failed: ${stateResp.error ?? "unknown"}`);
		}
		summary.piSessionId = stateResp.data?.sessionId ?? null;

		const turn1 = await rpcClient.runModelTurn(
			"turn1-persistent",
			"Reply with exactly ONE and nothing else.",
		);
		summary.turns.turn1 = turn1;
		const status1 = await rpcClient.runSlashCommand("status-after-turn1", "/antigravity-acp status", "Antigravity ACP provider ");
		fs.writeFileSync(path.join(evidenceDir, "status-after-turn1.txt"), `${status1}\n`);
		const parsed1 = parseStatus(status1);
		const sessionId1 = parsed1.sessionIds[0] ?? null;
		summary.sessions.sessionId1 = sessionId1;

		if (sessionId1) {
			// Allow any background startup refreshModels child to finish exiting before snapshotting.
			await waitUntil(() => {
				const disk = readDiskSnapshot("turn1-settle");
				return (
					disk.conversationSessionIds.length === 1 &&
					disk.conversationSessionIds[0] === sessionId1 &&
					disk.brainDirs.length === 1 &&
					disk.brainDirs[0] === sessionId1
				);
			}, 3_000);
		}

		const turn1Failures = [];
		if (!turn1.reply.includes("ONE")) {
			turn1Failures.push(`turn 1 reply did not contain ONE (got: ${turn1.reply.slice(0, 200)})`);
		}
		if (!sessionId1) {
			turn1Failures.push(`failed to parse active ACP sessionId1 from /antigravity-acp status`);
		}
		recordPhase(
			"3-after-persistent-turn1",
			{
				...(sessionId1 ? { savedAcpSessionIds: [sessionId1], onlySessionId: sessionId1 } : {}),
				extraFailures: turn1Failures,
			},
			`reply=${JSON.stringify(turn1.reply)} sessionId1=${sessionId1 ?? "missing"} latencyMs=${turn1.latencyMs}`,
		);

		const resetNotice = await rpcClient.runSlashCommand(
			"manual-reset",
			"/antigravity-acp reset",
			"Antigravity ACP warm session reset",
		);
		fs.writeFileSync(path.join(evidenceDir, "status-after-reset.txt"), `${resetNotice}\n`);
		summary.resetNotice = resetNotice;

		await waitUntil(() => {
			const disk = readDiskSnapshot("reset-settle");
			return disk.conversationFiles.length === 0 && disk.brainDirs.length === 0;
		}, 1_500);

		const postResetSnap = readDiskSnapshot("4-after-reset-probe");
		const resetExtraFailures = [];
		if (sessionId1 && postResetSnap.conversationSessionIds.includes(sessionId1)) {
			resetExtraFailures.push(`discarded sessionId1 (${sessionId1}) still present in conversations/ after /antigravity-acp reset`);
		}
		if (sessionId1 && postResetSnap.brainDirs.includes(sessionId1)) {
			resetExtraFailures.push(`discarded sessionId1 (${sessionId1}) still present in brain/ after /antigravity-acp reset`);
		}
		recordPhase(
			"4-after-reset",
			{
				emptyDisk: true,
				savedAcpSessionIds: [],
				extraFailures: resetExtraFailures,
			},
			`resetSession=${sessionId1 ?? "missing"}`,
		);

		const turn2 = await rpcClient.runModelTurn(
			"turn2-persistent",
			"Reply with exactly TWO and nothing else.",
		);
		summary.turns.turn2 = turn2;
		fs.writeFileSync(path.join(evidenceDir, "pi-final-reply.txt"), `${turn2.reply}\n`);
		const status2 = await rpcClient.runSlashCommand("status-after-turn2", "/antigravity-acp status", "Antigravity ACP provider ");
		fs.writeFileSync(path.join(evidenceDir, "status-after-turn2.txt"), `${status2}\n`);
		const parsed2 = parseStatus(status2);
		const sessionId2 = parsed2.sessionIds[0] ?? null;
		summary.sessions.sessionId2 = sessionId2;

		const turn2Failures = [];
		if (!turn2.reply.includes("TWO")) {
			turn2Failures.push(`turn 2 reply did not contain TWO (got: ${turn2.reply.slice(0, 200)})`);
		}
		if (!sessionId2) {
			turn2Failures.push(`failed to parse active ACP sessionId2 from /antigravity-acp status`);
		} else if (sessionId1 && sessionId2 === sessionId1) {
			turn2Failures.push(`turn 2 reused discarded sessionId1 (${sessionId1})`);
		}
		recordPhase(
			"5-after-persistent-turn2",
			{
				...(sessionId2 ? { savedAcpSessionIds: [sessionId2], onlySessionId: sessionId2 } : {}),
				extraFailures: turn2Failures,
			},
			`reply=${JSON.stringify(turn2.reply)} sessionId2=${sessionId2 ?? "missing"} latencyMs=${turn2.latencyMs}`,
		);

		const exitResult = await rpcClient.closeCleanly();
		rpcClient = undefined;
		summary.exitResult = exitResult;

		const exitFailures = [];
		if (exitResult.forced || exitResult.code !== 0) {
			exitFailures.push(`pi rpc did not exit cleanly (code=${exitResult.code}, signal=${exitResult.signal}, forced=${exitResult.forced})`);
		}
		recordPhase(
			"6-after-clean-exit",
			{
				...(sessionId2 ? { savedAcpSessionIds: [sessionId2], onlySessionId: sessionId2 } : {}),
				extraFailures: exitFailures,
			},
			`exitCode=${exitResult.code} forced=${exitResult.forced}`,
		);
	} catch (error) {
		fatalError = error instanceof Error ? error.message : String(error);
		summary.error = fatalError;
	} finally {
		if (phase1Runtime) {
			await phase1Runtime.close().catch(() => undefined);
		}
		if (rpcClient) {
			await rpcClient.closeCleanly().catch(() => undefined);
		}
		fs.rmSync(isolatedGeminiHome, { recursive: true, force: true });
		fs.rmSync(isolatedPiAgentDir, { recursive: true, force: true });
		eventsLog.end();
		stderrLog.end();
	}

	const report = formatBeforeAfterReport(summary.phases);
	fs.writeFileSync(path.join(evidenceDir, "before-after-disk.txt"), report);
	if (!fs.existsSync(path.join(evidenceDir, "pi-final-reply.txt"))) {
		fs.writeFileSync(path.join(evidenceDir, "pi-final-reply.txt"), "");
	}

	const failedPhases = summary.phases.filter((phase) => !phase.ok);
	summary.ok = fatalError === null && failedPhases.length === 0 && summary.phases.length === 7;
	fs.writeFileSync(path.join(evidenceDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);

	console.log(report.trimEnd());
	if (summary.ok) {
		console.log(
			`PASS session-disk-cleanup: discoverModels=0 ephemeral=0 reset(${summary.sessions.sessionId1})->0 exit(${summary.sessions.sessionId2})=preserved; evidence ${evidenceDir}`,
		);
	} else {
		const reasons = [
			...(fatalError ? [`fatal: ${fatalError}`] : []),
			...failedPhases.map((phase) => `${phase.label}: ${phase.failures.join("; ")}`),
		];
		console.error(`FAIL session-disk-cleanup: ${reasons.join(" | ")}; evidence ${evidenceDir}`);
		process.exitCode = 1;
	}
}

await main();
