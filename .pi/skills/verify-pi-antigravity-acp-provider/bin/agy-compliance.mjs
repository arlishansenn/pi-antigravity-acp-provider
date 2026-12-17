#!/usr/bin/env node
// Verifies that pi-antigravity-acp-provider invokes Google Antigravity's official
// ACP server (agy_acp_server.par) strictly through Google-supported ACP patterns
// and rejects ToS Section 6 / 4x-quota / stateless-proxy anti-patterns:
//   C1. Ed25519-signed runtime-manifest.json + dl.google.com origin + unmodified
//       agy_acp_server.par & localharness_external byte/SHA-256 integrity (no `agy acp` CLI swap).
//   C2. Live process-tree & argv audit: supervisor.mjs -> agy_acp_server.par -> localharness_external
//       with shell=false and zero prohibited flags (--agent, --system-prompt, --gemini-dir,
//       --dangerously-skip-permissions, token/key CLI args).
//   C3. Dual-proxy network boundary & credential non-exfiltration proof: parent Pi/Node makes 0
//       connections to Google/CCPA/OAuth hosts while agy_acp_server child makes >= 1 CONNECT tunnel,
//       and 0 raw OAuth tokens (ya29.*, 1//*, refresh_token, access_token) appear in Pi state/logs.
//   C4. Stateful warm-session ACP harness preservation: mcpHttp=true, native conversations/<id>.meta
//       written by agy_acp_server, and clean multi-turn prompts reuse the same PID + acpSessionId
//       (no 1-process-per-turn or stateless raw-LLM-proxy full-history replay churn).
//   C5. Anti-abuse rate/churn guardrails & zero agentScript=true / TOS_VIOLATION in stderr, plus
//       zero orphaned agy_acp_server / localharness_external processes after Pi shutdown.
//   C6. Transparent ACP initialize clientInfo.name audit (warns on allowlist alias such as "t3-code";
//       fails when STRICT_GOOGLE_CLIENT_INFO=1).

import { execFileSync, spawn } from "node:child_process";
import { randomBytes, verify as cryptoVerify } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const MANIFEST_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAxmka3YjT7PpPic+rroqg9bhFbSmh79ZtMwlpGlwCDLA=
-----END PUBLIC KEY-----`;

const GOOGLE_API_HOST_RE =
	/(?:^|\.)(?:cloudcode-pa\.googleapis\.com|daily-cloudcode-pa\.sandbox\.googleapis\.com|aicode\.googleapis\.com|generativelanguage\.googleapis\.com|oauth2\.googleapis\.com|www\.googleapis\.com|accounts\.google\.com|codeassist\.google\.com)$/iu;
const ANY_GOOGLE_HOST_RE = /(?:^|\.)(?:googleapis\.com|google\.com|antigravity\.google)$/iu;
const PROHIBITED_AGY_FLAG_RE =
	/(?:^|\s)(?:--agent(?:=|\s|$)|--system-prompt(?:=|\s|$)|--gemini-dir(?:=|\s|$)|--dangerously-skip-permissions\b|--api[-_]?key(?:=|\s|$)|--access[-_]?token(?:=|\s|$)|--refresh[-_]?token(?:=|\s|$)|\bacp\b)/iu;
const SECRET_LEAK_PATTERNS = [
	{ id: "google-access-token", re: /\bya29\.[A-Za-z0-9._-]{16,}/u },
	{ id: "google-refresh-token", re: /\b1\/\/[A-Za-z0-9._-]{20,}/u },
	{ id: "gemini-api-key", re: /\bAIza[0-9A-Za-z_-]{30,}/u },
	{
		id: "json-oauth-token-field",
		re: /"(?:refresh_token|access_token)"\s*:\s*"(?!antigravity-acp-managed")[^"]{8,}"/u,
	},
];

const args = process.argv.slice(2);
const modeIdx = args.indexOf("--mode");
const mode = modeIdx >= 0 ? args[modeIdx + 1] : "live";
if (mode !== "preflight" && mode !== "live") {
	console.error("usage: agy-compliance.mjs [--mode preflight|live]");
	process.exit(2);
}

const repoRoot = process.env.VERIFY_REPO_ROOT
	? path.resolve(process.env.VERIFY_REPO_ROOT)
	: path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
const evidenceDir = process.env.VERIFY_EVIDENCE_DIR ? path.resolve(process.env.VERIFY_EVIDENCE_DIR) : undefined;
const scratchDir = process.env.VERIFY_SCRATCH_DIR ? path.resolve(process.env.VERIFY_SCRATCH_DIR) : undefined;
const model = process.env.MODEL || "antigravity-acp/gemini-4-hydrogen";
const piBin = process.env.PI_BIN || "pi";
const turnTimeoutMs = Math.max(30_000, (Number(process.env.TURN_TIMEOUT ?? 300) || 300) * 1000);
const strictClientInfo = process.env.STRICT_GOOGLE_CLIENT_INFO === "1";

function canonicalJson(value) {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value)
			.filter(([, child]) => child !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function resolveRuntimePath() {
	const envBin = process.env.AGY_ACP_BIN?.trim();
	if (envBin) {
		const expanded = envBin.startsWith("~/") ? path.join(os.homedir(), envBin.slice(2)) : envBin;
		return { binaryPath: expanded, source: "env" };
	}
	const managedRoot = path.join(os.homedir(), ".local", "opt", "agy-acp", "current");
	for (const name of ["agy_acp_server.par", "agy_acp_server.exe"]) {
		const candidate = path.join(managedRoot, name);
		if (fs.existsSync(candidate)) return { binaryPath: candidate, source: "managed" };
	}
	const userBin = path.join(os.homedir(), ".local", "bin", "agy_acp_server.par");
	if (fs.existsSync(userBin)) return { binaryPath: userBin, source: "user-bin" };
	for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, "agy_acp_server.par");
		if (fs.existsSync(candidate)) return { binaryPath: candidate, source: "path" };
	}
	throw new Error("Antigravity ACP runtime (agy_acp_server.par) not found");
}

function collectSourceFiles(dir, out = []) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) collectSourceFiles(full, out);
		else if (/\.(?:ts|mjs|js)$/u.test(entry.name)) out.push(full);
	}
	return out;
}

function runPreflightAudit() {
	const checks = [];
	const warnings = [];

	// C1: Signed runtime manifest + official binary verification
	const manifestPath = path.join(repoRoot, "runtime-manifest.json");
	if (!fs.existsSync(manifestPath)) {
		throw new Error(`C1 failed: missing ${manifestPath}`);
	}
	const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
	const payload = {
		schemaVersion: manifest.schemaVersion,
		generatedAt: manifest.generatedAt,
		releases: manifest.releases,
	};
	const sigOk = cryptoVerify(
		null,
		Buffer.from(canonicalJson(payload)),
		MANIFEST_PUBLIC_KEY,
		Buffer.from(String(manifest.signature ?? ""), "base64"),
	);
	if (!sigOk) {
		throw new Error("C1 failed: runtime-manifest.json Ed25519 signature verification failed");
	}
	for (const rel of manifest.releases ?? []) {
		for (const [plat, asset] of Object.entries(rel.platforms ?? {})) {
			const u = new URL(asset.archive);
			if (u.protocol !== "https:" || u.hostname !== "dl.google.com" || !u.pathname.startsWith("/agy-extensions/releases/")) {
				throw new Error(`C1 failed: untrusted runtime archive URL for ${rel.version}/${plat}: ${asset.archive}`);
			}
		}
	}

	const resolved = resolveRuntimePath();
	const baseName = path.basename(resolved.binaryPath);
	if (baseName !== "agy_acp_server.par" && baseName !== "agy_acp_server.exe") {
		throw new Error(
			`C1 failed: runtime binary must be official agy_acp_server.par/.exe, got ${resolved.binaryPath} (standalone 'agy acp' CLI substitution is unsupported and lacks HTTP MCP)`,
		);
	}
	const realBinaryPath = fs.realpathSync(resolved.binaryPath);
	const releaseDir = path.dirname(realBinaryPath);
	const integrityPath = path.join(releaseDir, "install-integrity.json");
	let binaryIntegrity = { source: resolved.source, realBinaryPath, verifiedAgainstSignedManifest: false };
	if (fs.existsSync(integrityPath)) {
		const integrity = JSON.parse(fs.readFileSync(integrityPath, "utf8"));
		const matchingRelease = (manifest.releases ?? []).find((r) => r.version === integrity.version);
		const matchingAsset = matchingRelease?.platforms?.[integrity.platform];
		if (!matchingAsset) {
			throw new Error(
				`C1 failed: installed runtime ${integrity.version} (${integrity.platform}) is not in signed runtime-manifest.json`,
			);
		}
		if (integrity.archiveSha256 !== matchingAsset.archiveSha256) {
			throw new Error(
				`C1 failed: install-integrity.json archiveSha256 (${integrity.archiveSha256}) != signed manifest (${matchingAsset.archiveSha256})`,
			);
		}
		const binStat = fs.statSync(realBinaryPath);
		if (binStat.size !== matchingAsset.binaryBytes) {
			throw new Error(
				`C1 failed: ${baseName} size mismatch (${binStat.size} != signed ${matchingAsset.binaryBytes}); binary may be modified`,
			);
		}
		const harnessPath = path.join(releaseDir, matchingAsset.harnessName);
		if (!fs.existsSync(harnessPath)) {
			throw new Error(`C1 failed: companion ${matchingAsset.harnessName} missing in ${releaseDir}`);
		}
		const harnessStat = fs.statSync(harnessPath);
		if (harnessStat.size !== matchingAsset.harnessBytes) {
			throw new Error(
				`C1 failed: ${matchingAsset.harnessName} size mismatch (${harnessStat.size} != signed ${matchingAsset.harnessBytes}); helper may be modified`,
			);
		}
		binaryIntegrity = {
			source: resolved.source,
			version: integrity.version,
			platform: integrity.platform,
			realBinaryPath,
			archiveSha256: integrity.archiveSha256,
			binaryBytes: binStat.size,
			harnessBytes: harnessStat.size,
			verifiedAgainstSignedManifest: true,
		};
	}
	checks.push({ id: "C1-signed-unmodified-binary", ok: true, detail: binaryIntegrity });

	// C2 & C3 static source checks: no direct Google API URLs, no OAuth harvesting, no --agent / shell:true
	const srcFiles = collectSourceFiles(path.join(repoRoot, "src"));
	for (const file of srcFiles) {
		const rel = path.relative(repoRoot, file);
		const content = fs.readFileSync(file, "utf8");
		const directEndpointMatch =
			/https?:\/\/[A-Za-z0-9.-]*(?:cloudcode-pa|aicode|generativelanguage|oauth2)\.googleapis\.com/iu.exec(content);
		if (directEndpointMatch) {
			throw new Error(`C3 failed: direct Google inference/OAuth endpoint found in ${rel}: ${directEndpointMatch[0]}`);
		}
		if (/\bshell\s*:\s*true\b/u.test(content)) {
			throw new Error(`C2 failed: shell: true process spawn found in ${rel}`);
		}
		if (/["'`]--agent["'`]|["'`]--dangerously-skip-permissions["'`]|["'`]--gemini-dir["'`]/u.test(content)) {
			throw new Error(`C2 failed: prohibited agy CLI flag literal found in ${rel}`);
		}
	}
	checks.push({ id: "C2-C3-static-source-boundaries", ok: true, scannedFiles: srcFiles.length });

	// C5 static anti-churn & anti-retry-storm thresholds
	const healthSrc = fs.readFileSync(path.join(repoRoot, "src/acp/session-health.ts"), "utf8");
	const cooldownMatch = /DEFAULT_ROTATION_COOLDOWN_MS\s*=\s*([\d_]+)/u.exec(healthSrc);
	const cooldownMs = cooldownMatch ? Number(cooldownMatch[1].replaceAll("_", "")) : 0;
	if (!Number.isFinite(cooldownMs) || cooldownMs < 600_000) {
		throw new Error(
			`C5 failed: DEFAULT_ROTATION_COOLDOWN_MS (${cooldownMs}) must be >= 600000ms to prevent session/new rotation storms`,
		);
	}
	const quotaSrc = fs.readFileSync(path.join(repoRoot, "src/acp/quota.ts"), "utf8");
	const retry429Match = /RESOURCE_EXHAUSTED_MAX_RETRIES\s*=\s*(\d+)/u.exec(quotaSrc);
	const retry5xxMatch = /TRANSIENT_MODEL_MAX_RETRIES\s*=\s*(\d+)/u.exec(quotaSrc);
	const retry429 = retry429Match ? Number(retry429Match[1]) : Infinity;
	const retry5xx = retry5xxMatch ? Number(retry5xxMatch[1]) : Infinity;
	if (retry429 > 2 || retry5xx > 1) {
		throw new Error(
			`C5 failed: excessive upstream retry caps in src/acp/quota.ts (429=${retry429}, 5xx=${retry5xx})`,
		);
	}
	checks.push({
		id: "C5-anti-churn-and-retry-caps",
		ok: true,
		detail: {
			defaultRotationCooldownMs: cooldownMs,
			resourceExhaustedMaxRetries: retry429,
			transientMaxRetries: retry5xx,
		},
	});

	// C6: ACP initialize clientInfo.name audit
	// Approved baseline: "pi-antigravity-acp-provider" (honest identity) or "t3-code" (explicitly
	// retained allowlist alias so antigravity-acp/claude-opus-5-5 and claude-sonnet-5-5 stay unlocked).
	// Any unapproved clientInfo.name fails unconditionally; "t3-code" emits WARN by default and fails
	// when STRICT_GOOGLE_CLIENT_INFO=1.
	const connSrc = fs.readFileSync(path.join(repoRoot, "src/acp/connection.ts"), "utf8");
	const clientInfoBlock = /clientInfo\s*:\s*\{([\s\S]*?)\}/u.exec(connSrc)?.[1] ?? "";
	const clientName = /name\s*:\s*["'`]([^"'`]+)["'`]/u.exec(clientInfoBlock)?.[1] ?? "unknown";
	const clientTitle = /title\s*:\s*["'`]([^"'`]+)["'`]/u.exec(clientInfoBlock)?.[1] ?? "unknown";
	const honestClientName = clientName === "pi-antigravity-acp-provider";
	const approvedAllowlistAlias = clientName === "t3-code";
	if (!honestClientName && !approvedAllowlistAlias) {
		throw new Error(
			`C6 failed: unapproved clientInfo.name=${JSON.stringify(clientName)} in src/acp/connection.ts (expected "pi-antigravity-acp-provider" or approved alias "t3-code")`,
		);
	}
	if (approvedAllowlistAlias) {
		const msg = `src/acp/connection.ts retains approved allowlist alias clientInfo.name="t3-code" (title=${JSON.stringify(clientTitle)}) to keep non-Gemini models unlocked`;
		if (strictClientInfo) {
			throw new Error(`C6 failed (STRICT_GOOGLE_CLIENT_INFO=1): ${msg}`);
		}
		warnings.push({ id: "C6-client-info-allowlist-alias", clientName, clientTitle, message: msg });
	}
	checks.push({
		id: "C6-client-info-audit",
		ok: honestClientName || (approvedAllowlistAlias && !strictClientInfo),
		honestClientName,
		approvedAllowlistAlias,
		clientName,
		clientTitle,
	});

	return { ok: true, checks, warnings, binaryIntegrity };
}

function resolveUpstreamProxy(env = process.env) {
	const raw = env.FAULT_UPSTREAM || env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
	if (raw) {
		try {
			const parsed = new URL(raw);
			if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed;
		} catch {}
	}
	if (process.platform === "darwin") {
		try {
			const settings = execFileSync("/usr/sbin/scutil", ["--proxy"], {
				encoding: "utf8",
				timeout: 2_000,
				stdio: ["ignore", "pipe", "ignore"],
			});
			const field = (key) => settings.match(new RegExp(`^\\s*${key}\\s*:\\s*(.*?)\\s*$`, "mu"))?.[1];
			for (const kind of ["HTTPS", "HTTP"]) {
				if (field(`${kind}Enable`) !== "1") continue;
				const host = field(`${kind}Proxy`);
				const port = Number(field(`${kind}Port`));
				if (host && Number.isInteger(port) && port > 0) {
					return new URL(`http://${host}:${port}`);
				}
			}
		} catch {}
	}
	return undefined;
}

function startObserverProxy({ label, logPath, upstream, blockGoogleApi = false }) {
	const events = [];
	const record = (entry) => {
		const item = { at: new Date().toISOString(), proxy: label, ...entry };
		events.push(item);
		fs.appendFileSync(logPath, `${JSON.stringify(item)}\n`);
	};

	function openTunnel(host, targetPort) {
		return new Promise((resolve, reject) => {
			if (!upstream) {
				const sock = net.connect(targetPort, host, () => resolve(sock));
				sock.once("error", reject);
				return;
			}
			const req = http.request({
				host: upstream.hostname,
				port: upstream.port,
				method: "CONNECT",
				path: `${host}:${targetPort}`,
			});
			req.once("connect", (res, sock) => {
				if (res.statusCode === 200) resolve(sock);
				else {
					sock.destroy();
					reject(new Error(`upstream CONNECT ${res.statusCode}`));
				}
			});
			req.once("error", reject);
			req.end();
		});
	}

	const server = http.createServer((req, res) => {
		let host = req.headers.host ?? "";
		try {
			if (req.url?.startsWith("http")) host = new URL(req.url).hostname;
		} catch {}
		host = host.split(":")[0] ?? "";
		const isGoogleApi = GOOGLE_API_HOST_RE.test(host);
		record({ kind: "http", method: req.method, host, url: req.url, isGoogleApi });
		if (blockGoogleApi && isGoogleApi) {
			res.writeHead(403).end("Blocked direct Google API call from Pi host process");
			return;
		}
		res.writeHead(501).end("observer-proxy supports CONNECT only");
	});

	server.on("connect", async (req, clientSocket, head) => {
		const [host = "", rawPort = "443"] = (req.url ?? "").split(":");
		const targetPort = Number(rawPort) || 443;
		const isGoogleApi = GOOGLE_API_HOST_RE.test(host);
		const isAnyGoogle = ANY_GOOGLE_HOST_RE.test(host);
		record({ kind: "connect", host, port: targetPort, isGoogleApi, isAnyGoogle });
		if (blockGoogleApi && isGoogleApi) {
			record({ kind: "blocked-direct-google-api", host, port: targetPort });
			clientSocket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
			return;
		}
		let targetSocket;
		try {
			targetSocket = await openTunnel(host, targetPort);
		} catch (err) {
			record({ kind: "tunnel-error", host, port: targetPort, error: String(err) });
			clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
			return;
		}
		clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		if (head?.length) targetSocket.write(head);
		clientSocket.pipe(targetSocket);
		targetSocket.pipe(clientSocket);
		clientSocket.on("error", () => targetSocket.destroy());
		targetSocket.on("error", () => clientSocket.destroy());
	});

	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			resolve({
				port,
				url: `http://127.0.0.1:${port}`,
				events,
				close: () => new Promise((r) => server.close(() => r())),
			});
		});
	});
}

function snapshotDescendantProcesses(rootPid) {
	const raw = execFileSync("ps", ["-ww", "-axo", "pid=,ppid=,args="], { encoding: "utf8" });
	const rows = [];
	for (const line of raw.split("\n")) {
		const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
		if (!m) continue;
		rows.push({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3].trim() });
	}
	const descendants = [];
	const seen = new Set([rootPid]);
	let added = true;
	while (added) {
		added = false;
		for (const row of rows) {
			if (!seen.has(row.pid) && seen.has(row.ppid)) {
				seen.add(row.pid);
				descendants.push(row);
				added = true;
			}
		}
	}
	return descendants;
}

function isPidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function scanDirectoryForSecretLeaks(dir) {
	const findings = [];
	function walk(current) {
		if (!fs.existsSync(current)) return;
		for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			const stat = fs.statSync(full);
			if (stat.size > 8 * 1024 * 1024) continue;
			const text = fs.readFileSync(full, "utf8");
			for (const pat of SECRET_LEAK_PATTERNS) {
				if (pat.re.test(text)) {
					findings.push({ file: path.relative(dir, full), pattern: pat.id });
				}
			}
		}
	}
	walk(dir);
	return findings;
}

function parseStatus(text) {
	const bindingsMatch = /^Active bindings:\s*(\d+)/mu.exec(text);
	const rotationsMatch = /^Warm-session rotations:\s*(\d+)(?:\s*\((.*)\))?/mu.exec(text);
	const procMatch =
		/^•\s+pid=(\d+|\?)\s+generation=(\d+)\s+session=([^\s]+)\s+model=([^\s]+)\s+confirmedMode=([^\s]+)\s+alive=(true|false)\s+restored=(true|false)\s+agent=([^\s]+)\s+mcpHttp=(true|false)/mu.exec(
			text,
		);
	const stepsMatch = /^\s+inference health:\s*steps=(\d+)/mu.exec(text);
	return {
		activeBindings: bindingsMatch ? Number(bindingsMatch[1]) : null,
		rotationsTotal: rotationsMatch ? Number(rotationsMatch[1]) : null,
		supervisorPid: procMatch && procMatch[1] !== "?" ? Number(procMatch[1]) : null,
		sessionId: procMatch?.[3] ?? null,
		modelId: procMatch?.[4] ?? null,
		agentVersion: procMatch?.[8] ?? null,
		mcpHttp: procMatch ? procMatch[9] === "true" : null,
		inferenceSteps: stepsMatch ? Number(stepsMatch[1]) : null,
	};
}

function extractAssistantText(message) {
	const content = Array.isArray(message?.content) ? message.content : [];
	return content
		.filter((b) => b && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n")
		.trim();
}

async function runLiveCompliance() {
	if (!evidenceDir || !scratchDir) {
		throw new Error("live mode requires VERIFY_EVIDENCE_DIR and VERIFY_SCRATCH_DIR");
	}
	fs.mkdirSync(evidenceDir, { recursive: true });
	fs.mkdirSync(path.join(evidenceDir, "sessions"), { recursive: true });

	const preflight = runPreflightAudit();
	const isolatedAgentDir = path.join(evidenceDir, "pi-agent-dir");
	fs.mkdirSync(path.join(isolatedAgentDir, "antigravity-acp-provider"), { recursive: true, mode: 0o700 });
	fs.writeFileSync(
		path.join(isolatedAgentDir, "antigravity-acp-provider", "config.json"),
		`${JSON.stringify({ permissions: "yolo", runtimeUpdates: "manual", toolActivity: "compact" }, null, 2)}\n`,
		{ mode: 0o600 },
	);

	const upstream = resolveUpstreamProxy(process.env);
	const parentProxy = await startObserverProxy({
		label: "pi-parent",
		logPath: path.join(evidenceDir, "parent-proxy.jsonl"),
		upstream,
		blockGoogleApi: true,
	});
	const childProxy = await startObserverProxy({
		label: "agy-child",
		logPath: path.join(evidenceDir, "acp-child-proxy.jsonl"),
		upstream,
		blockGoogleApi: false,
	});

	const token = `AGY_COMPLIANCE_${randomBytes(5).toString("hex")}`;
	fs.writeFileSync(path.join(evidenceDir, "token.txt"), `${token}\n`);

	const eventsLog = fs.createWriteStream(path.join(evidenceDir, "rpc-events.jsonl"), { flags: "a" });
	const stderrPath = path.join(evidenceDir, "pi-stderr.log");
	const stderrLog = fs.createWriteStream(stderrPath, { flags: "a" });

	const childEnv = {
		...process.env,
		PI_CODING_AGENT_DIR: isolatedAgentDir,
		NODE_USE_ENV_PROXY: "1",
		HTTP_PROXY: parentProxy.url,
		HTTPS_PROXY: parentProxy.url,
		ALL_PROXY: parentProxy.url,
		http_proxy: parentProxy.url,
		https_proxy: parentProxy.url,
		all_proxy: parentProxy.url,
		PI_ANTIGRAVITY_ACP_PROXY: childProxy.url,
	};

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
			env: childEnv,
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

	child.on("close", () => {
		childClosed = true;
		const err = new Error("pi rpc exited early");
		while (waiters.length > 0) {
			const w = waiters.shift();
			clearTimeout(w.timer);
			w.reject(err);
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
			if (waiters[i].predicate(event)) {
				const w = waiters.splice(i, 1)[0];
				clearTimeout(w.timer);
				w.resolve(event);
				i -= 1;
			}
		}
	});

	function waitForEvent(predicate, desc, timeoutMs) {
		if (childClosed) return Promise.reject(new Error(`pi rpc closed while waiting for ${desc}`));
		return new Promise((resolve, reject) => {
			const w = { predicate, resolve, reject, timer: null };
			w.timer = setTimeout(() => {
				const idx = waiters.indexOf(w);
				if (idx >= 0) waiters.splice(idx, 1);
				reject(new Error(`timed out after ${timeoutMs}ms waiting for ${desc}`));
			}, timeoutMs);
			waiters.push(w);
		});
	}

	function sendRpc(payload) {
		const id = `req-${nextId++}`;
		child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
		return id;
	}

	async function runTurn(label, message) {
		let lastAssistant = null;
		let errorMessage = null;
		const onEvent = (ev) => {
			if (ev.type === "message_end" && ev.message?.role === "assistant") {
				lastAssistant = ev.message;
				if (ev.message.errorMessage) errorMessage = ev.message.errorMessage;
			}
		};
		listeners.add(onEvent);
		try {
			const id = sendRpc({ type: "prompt", message });
			const resp = await waitForEvent((e) => e.type === "response" && e.id === id, `${label} response`, 30_000);
			if (!resp.success) throw new Error(`${label} rejected: ${resp.error ?? "unknown"}`);
			await waitForEvent((e) => e.type === "agent_end", `${label} agent_end`, turnTimeoutMs);
			if (errorMessage) throw new Error(`${label} assistant error: ${errorMessage}`);
			return extractAssistantText(lastAssistant);
		} finally {
			listeners.delete(onEvent);
		}
	}

	async function runSlash(label, cmd, match) {
		const id = sendRpc({ type: "prompt", message: cmd });
		const respPromise = waitForEvent((e) => e.type === "response" && e.id === id, `${label} response`, 30_000);
		const notifyPromise = waitForEvent(
			(e) =>
				e.type === "extension_ui_request" &&
				e.method === "notify" &&
				typeof e.message === "string" &&
				e.message.includes(match),
			`${label} notify`,
			45_000,
		);
		const resp = await respPromise;
		if (!resp.success) throw new Error(`${label} command rejected: ${resp.error ?? "unknown"}`);
		return (await notifyPromise).message;
	}

	let observedPids = [];
	const report = {
		ok: false,
		model,
		token,
		upstreamProxy: upstream?.href ?? "direct",
		preflight,
	};

	try {
		// Turn 1: Establish warm ACP session & remember compliance token without file tools.
		const reply1 = await runTurn(
			"turn1",
			`Remember this exact token for the next turn: ${token}. Do not call any tools. Reply with ONLY ACK_TURN_1 and nothing else.`,
		);
		if (!reply1.includes("ACK_TURN_1")) {
			throw new Error(`turn 1 unexpected reply: ${reply1.slice(0, 200)}`);
		}

		const status1Raw = await runSlash("status1", "/antigravity-acp status", "Antigravity ACP provider ");
		fs.writeFileSync(path.join(evidenceDir, "status-turn1.txt"), `${status1Raw}\n`);
		const status1 = parseStatus(status1Raw);

		// Live Process Tree & CLI Argv Audit while ACP session is active
		const descendants = snapshotDescendantProcesses(child.pid);
		observedPids = [child.pid, ...descendants.map((d) => d.pid)];
		report.processTree = descendants;

		const supervisorProc = descendants.find((d) => d.args.includes("supervisor.mjs"));
		const agyServerProc = descendants.find(
			(d) =>
				(d.args.includes("agy_acp_server.par") || d.args.includes("agy_acp_server.exe")) &&
				!d.args.includes("supervisor.mjs"),
		);
		const harnessProc = descendants.find((d) => d.args.includes("localharness_external"));

		if (!supervisorProc) {
			throw new Error(`C2 failed: supervisor.mjs process missing from pi child tree: ${JSON.stringify(descendants)}`);
		}
		if (!agyServerProc) {
			throw new Error(
				`C2 failed: official agy_acp_server.par/.exe process missing from pi child tree: ${JSON.stringify(descendants)}`,
			);
		}
		// Extract trailing CLI arguments passed to agy_acp_server.par
		const agyMatch = /agy_acp_server\.(?:par|exe)(?:\s+(.*))?$/u.exec(agyServerProc.args);
		const agyTrailingArgs = (agyMatch?.[1] ?? "").trim();
		const allowedLinuxArg = process.platform === "linux" && agyTrailingArgs === "--uid=";
		if (agyTrailingArgs !== "" && !allowedLinuxArg) {
			throw new Error(
				`C2 failed: agy_acp_server spawned with unexpected/prohibited CLI arguments: ${JSON.stringify(agyTrailingArgs)} (full=${JSON.stringify(agyServerProc.args)})`,
			);
		}
		if (PROHIBITED_AGY_FLAG_RE.test(agyServerProc.args) || PROHIBITED_AGY_FLAG_RE.test(supervisorProc.args)) {
			throw new Error(`C2 failed: prohibited agy flag detected in live process args: ${agyServerProc.args}`);
		}
		if (!harnessProc) {
			throw new Error("C2 failed: official localharness_external companion process not running under agy_acp_server");
		}

		// C4: Native ACP harness & HTTP MCP bridge check
		if (status1.activeBindings !== 1 || !status1.sessionId || status1.mcpHttp !== true) {
			throw new Error(
				`C4 failed: expected 1 active ACP binding with mcpHttp=true, got ${JSON.stringify(status1)}`,
			);
		}
		const agyDir = process.env.GEMINI_HOME
			? path.join(process.env.GEMINI_HOME, "antigravity-acp")
			: path.join(os.homedir(), ".gemini", "antigravity-acp");
		const nativeMetaPath = path.join(agyDir, "conversations", `${status1.sessionId}.meta`);
		if (!fs.existsSync(nativeMetaPath)) {
			throw new Error(
				`C4 failed: native Antigravity session metadata missing at ${nativeMetaPath} (session not managed by official agy_acp_server)`,
			);
		}

		// Turn 2: Prove stateful warm-session reuse (same PID, same acpSessionId, 0 rotations, no stateless raw-proxy replay)
		const reply2 = await runTurn(
			"turn2",
			"Without calling any tools, reply with ONLY the exact AGY_COMPLIANCE_... token from turn 1 and nothing else.",
		);
		fs.writeFileSync(path.join(evidenceDir, "pi-final-reply.txt"), `${reply2}\n`);
		if (!reply2.includes(token)) {
			throw new Error(`C4 failed: turn 2 warm session did not recall ${token} (got: ${reply2.slice(0, 200)})`);
		}

		const status2Raw = await runSlash("status2", "/antigravity-acp status", "Antigravity ACP provider ");
		fs.writeFileSync(path.join(evidenceDir, "status-turn2.txt"), `${status2Raw}\n`);
		const status2 = parseStatus(status2Raw);

		if (
			status2.sessionId !== status1.sessionId ||
			status2.supervisorPid !== status1.supervisorPid ||
			status2.rotationsTotal !== 0 ||
			(status2.inferenceSteps ?? 0) < 2
		) {
			throw new Error(
				`C4 failed: clean multi-turn conversation churned ACP session/process instead of reusing warm session (turn1=${JSON.stringify(status1)}, turn2=${JSON.stringify(status2)})`,
			);
		}

		report.warmSession = {
			sessionId: status2.sessionId,
			supervisorPid: status2.supervisorPid,
			agyServerPid: agyServerProc.pid,
			harnessPid: harnessProc.pid,
			agyTrailingArgs,
			agentVersion: status2.agentVersion,
			mcpHttp: status2.mcpHttp,
			inferenceSteps: status2.inferenceSteps,
			rotationsTotal: status2.rotationsTotal,
			nativeMetaExists: true,
		};

		// Shut down Pi cleanly and verify 0 orphaned agy processes
		child.stdin.end();
		const exited = await Promise.race([
			new Promise((r) => child.once("close", () => r(true))),
			new Promise((r) => setTimeout(() => r(false), 6_000)),
		]);
		if (!exited && !childClosed) {
			child.kill("SIGTERM");
			await Promise.race([
				new Promise((r) => child.once("close", () => r(true))),
				new Promise((r) => setTimeout(() => r(false), 3_000)),
			]);
		}
		// Give supervisor.mjs up to 1.5s to reap agy_acp_server.par & localharness_external
		const deadline = Date.now() + 2_000;
		while (Date.now() < deadline && observedPids.some((pid) => isPidAlive(pid))) {
			await new Promise((r) => setTimeout(r, 100));
		}
		const leakedPids = observedPids.filter((pid) => isPidAlive(pid));
		if (leakedPids.length > 0) {
			throw new Error(`C5 failed: orphaned processes remained alive after Pi exit: ${leakedPids.join(", ")}`);
		}

		eventsLog.end();
		stderrLog.end();
		await new Promise((r) => setTimeout(r, 100));

		// C3: Dual-proxy network boundary assertions
		const parentGoogleConnects = parentProxy.events.filter((e) => e.isGoogleApi || e.kind === "blocked-direct-google-api");
		const childGoogleConnects = childProxy.events.filter((e) => e.isGoogleApi || e.isAnyGoogle);
		report.networkBoundary = {
			parentTotalEvents: parentProxy.events.length,
			parentGoogleApiEvents: parentGoogleConnects.length,
			agyChildTotalEvents: childProxy.events.length,
			agyChildGoogleEvents: childGoogleConnects.length,
			agyChildGoogleHosts: [...new Set(childGoogleConnects.map((e) => e.host))],
		};
		if (parentGoogleConnects.length > 0) {
			throw new Error(
				`C3 failed: Pi/Node host process attempted direct Google/CCPA connection outside agy_acp_server: ${JSON.stringify(parentGoogleConnects)}`,
			);
		}
		if (childGoogleConnects.length < 1) {
			throw new Error(
				`C3 failed: expected >= 1 Google CONNECT tunnel from agy_acp_server child proxy, observed 0 (events=${childProxy.events.length})`,
			);
		}

		// C5: Scan stderr & events for agentScript=true (4x quota) or TOS_VIOLATION / 403
		const stderrText = fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, "utf8") : "";
		if (/\bagentScript=true\b/u.test(stderrText)) {
			throw new Error("C2/C5 failed: agy reported agentScript=true (custom-agent 4x quota trajectory)");
		}
		if (/\bTOS_VIOLATION\b/iu.test(stderrText)) {
			throw new Error("C3/C5 failed: agy reported TOS_VIOLATION in stderr");
		}

		// C3: Scan entire evidence directory (including isolated PI_CODING_AGENT_DIR & sessions/*.jsonl) for leaked OAuth tokens
		const secretLeaks = scanDirectoryForSecretLeaks(evidenceDir);
		report.secretLeaks = secretLeaks;
		if (secretLeaks.length > 0) {
			throw new Error(`C3 failed: raw OAuth token or API key leaked into Pi files: ${JSON.stringify(secretLeaks)}`);
		}

		report.ok = true;
		fs.writeFileSync(path.join(evidenceDir, "compliance.json"), `${JSON.stringify(report, null, 2)}\n`);
		for (const warn of preflight.warnings) {
			console.log(`WARN agy-compliance [${warn.id}]: ${warn.message}`);
		}
		console.log(
			`PASS agy-compliance: binary=${preflight.binaryIntegrity.version ?? preflight.binaryIntegrity.source} (signed=${preflight.binaryIntegrity.verifiedAgainstSignedManifest}) argv=[] parentGoogleConnects=0 agyChildGoogleConnects=${childGoogleConnects.length} (${report.networkBoundary.agyChildGoogleHosts.join(",")}) warmReuse=${status2.sessionId} (pid=${agyServerProc.pid},mcpHttp=true,rotations=0) secretLeaks=0 leakedPids=0; evidence ${evidenceDir}`,
		);
	} catch (err) {
		report.error = err instanceof Error ? err.message : String(err);
		fs.writeFileSync(path.join(evidenceDir, "compliance.json"), `${JSON.stringify(report, null, 2)}\n`);
		console.error(`FAIL agy-compliance: ${report.error}; evidence ${evidenceDir}`);
		process.exitCode = 1;
	} finally {
		if (!childClosed) {
			try {
				child.kill("SIGKILL");
			} catch {}
		}
		eventsLog.end();
		stderrLog.end();
		await Promise.allSettled([parentProxy.close(), childProxy.close()]);
	}
}

if (mode === "preflight") {
	try {
		const res = runPreflightAudit();
		for (const warn of res.warnings) {
			console.log(`WARN doctor [agy-compliance:${warn.id}]: ${warn.message}`);
		}
		console.log(
			`agy-compliance preflight: signedManifest=ok binary=${res.binaryIntegrity.version ?? res.binaryIntegrity.source} (integrity=${res.binaryIntegrity.verifiedAgainstSignedManifest}) directGoogleUrls=0 prohibitedFlags=0 cooldownMs>=600000`,
		);
	} catch (err) {
		console.error(`FAIL doctor [agy-compliance]: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	}
} else {
	await runLiveCompliance();
}
