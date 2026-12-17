import { normalizeContext, type Context, type Model, type ToolResultMessage } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityAcpError } from "../src/acp/errors.js";
import {
	BindingHealthMonitor,
	SessionRotationLedger,
	evaluatePromptError,
	evaluateTurnEnd,
	resolveSessionHealthPolicy,
} from "../src/acp/session-health.js";
import { AcpSessionStore } from "../src/acp/session-store.js";
import { AntigravityRuntime, type AntigravityRuntimeOptions } from "../src/runtime.js";
import type { PiEventWriter } from "../src/stream/pi-events.js";
import { createFakeContext, createFakeExtensionApi } from "./helpers/fake-extension-api.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = {
	id: "gemini-test",
	name: "Test",
	api: "antigravity-acp",
	provider: "antigravity-acp",
	baseUrl: "",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 8192,
};
const tools = [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }];

const roots: string[] = [];
const runtimes: AntigravityRuntime[] = [];

afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

type Call = Extract<Context["messages"][number], { role: "assistant" }>["content"][number] & { type: "toolCall" };
type Reply = Awaited<ReturnType<typeof drain>>;

interface LogEntry {
	method: string;
	sessionId?: string;
	prompt?: Array<{ type: string; text?: string; resource?: { text: string } }>;
}

function setup(
	runtimeOptions?: AntigravityRuntimeOptions,
	connectionOverrides?: Partial<{ promptIdleTimeoutMs: number; promptWorkIdleTimeoutMs: number }>,
) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-health-"));
	roots.push(root);
	const log = path.join(root, "calls.jsonl");
	fs.writeFileSync(log, "");
	const store = new AcpSessionStore(path.join(root, "sessions.json"));
	const runtime = new AntigravityRuntime(
		(options) =>
			new AntigravityAcpConnection({
				...options,
				...connectionOverrides,
				command: process.execPath,
				args: [fakeAgent],
				env: {
					...process.env,
					FAKE_AGENT_LOG_FILE: log,
					FAKE_AGENT_SESSION_ID_MODE: "uuid",
				},
			}),
		"yolo",
		store,
		runtimeOptions,
	);
	runtimes.push(runtime);
	const entries = (): LogEntry[] =>
		fs
			.readFileSync(log, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as LogEntry);
	const prompts = () =>
		entries()
			.filter((entry) => entry.method === "session/prompt")
			.map((entry) => ({
				sessionId: entry.sessionId,
				text: (entry.prompt ?? [])
					.map((block) => (block.type === "text" ? (block.text ?? "") : (block.resource?.text ?? "")))
					.join("\n"),
			}));
	return { root, store, runtime, entries, prompts };
}

async function drain(writer: PiEventWriter) {
	for await (const _event of writer.stream) void _event;
	return writer.message;
}

const user = (content: string, timestamp: number): Context["messages"][number] => ({ role: "user", content, timestamp });
const replyText = (message: Reply) =>
	message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
const toolCalls = (message: Reply): Call[] =>
	message.content.filter((block): block is Call => block.type === "toolCall");
const toolResult = (call: Call, text: string, timestamp: number): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: call.id,
	toolName: call.name,
	content: [{ type: "text", text }],
	isError: false,
	timestamp,
});

describe("BindingHealthMonitor & rotation policy", () => {
	it("excludes overlapping native, MCP, and permission waits from pure model inference time", () => {
		const policy = resolveSessionHealthPolicy({
			slowInferenceThresholdMs: 100,
			slowInferenceStreak: 2,
			rotationCooldownMs: 1_000,
		});
		const monitor = new BindingHealthMonitor(policy);
		monitor.onPromptStart(1_000);
		monitor.onWorkStart("mcp:1", 1_030);
		monitor.onWorkStart("native:tc-1", 1_050);
		monitor.onWorkStart("perm:p-1", 1_060);
		monitor.onWorkEnd("mcp:1", 1_500);
		monitor.onWorkEnd("native:tc-1", 1_600);
		monitor.onWorkEnd("perm:p-1", 1_700);
		// Setup usage_update(0) must be ignored.
		monitor.onSessionUpdate({ sessionUpdate: "usage_update", used: 0, size: 1_000_000 }, 1_710);
		expect(monitor.inferences).toBe(0);

		monitor.onSessionUpdate({ sessionUpdate: "usage_update", used: 4_000, size: 1_000_000 }, 1_740);
		expect(monitor.inferences).toBe(1);
		expect(monitor.lastInferenceMs).toBe(70);
		expect(monitor.consecutiveSlowInferences).toBe(0);

		monitor.onPromptEnd(1_750);
		expect(monitor.clockState).toEqual({ phase: "idle" });
		expect(monitor.inferences).toBe(1);
	});

	it("promotes pending native binary view_file on prompt end unless it failed", () => {
		const policy = resolveSessionHealthPolicy({ rotationCooldownMs: 0 });
		const failedMonitor = new BindingHealthMonitor(policy);
		failedMonitor.onPromptStart(100);
		failedMonitor.onSessionUpdate(
			{
				sessionUpdate: "tool_call",
				toolCallId: "vf-fail",
				title: "Running view_file",
				status: "in_progress",
				rawInput: { AbsolutePath: "/tmp/video.mp4" },
			},
			110,
		);
		failedMonitor.onSessionUpdate(
			{ sessionUpdate: "tool_call_update", toolCallId: "vf-fail", status: "failed" },
			120,
		);
		failedMonitor.onPromptEnd(130);
		expect(failedMonitor.pollution).toBeUndefined();

		const pendingMonitor = new BindingHealthMonitor(policy);
		pendingMonitor.onPromptStart(200);
		pendingMonitor.onSessionUpdate(
			{
				sessionUpdate: "tool_call",
				toolCallId: "vf-ok",
				title: "Running view_file",
				status: "in_progress",
				rawInput: { AbsolutePath: "/tmp/clip.MOV" },
			},
			210,
		);
		pendingMonitor.onPromptEnd(240);
		expect(pendingMonitor.pollution).toEqual({ kind: "native-binary", file: "clip.MOV" });
		expect(evaluateTurnEnd(pendingMonitor, { count: 0, lastRotatedAt: 0 }, 240, policy)).toEqual({
			rotate: true,
			reason: "native-binary:clip.MOV",
		});
	});

	it("ignores busy tool/permission timeouts and fresh-session errors in evaluatePromptError", () => {
		const policy = resolveSessionHealthPolicy({ rotationCooldownMs: 1_000 });
		const monitor = new BindingHealthMonitor(policy);
		const ledger = new SessionRotationLedger();

		const fresh502 = new AntigravityAcpError("model", "Antigravity model service temporarily unavailable (HTTP 502)");
		expect(evaluatePromptError(fresh502, { messageCount: 0 }, monitor, ledger.get("sid:a"), 5_000, policy)).toEqual({
			rotate: false,
		});

		const busyTimeout = new AntigravityAcpError(
			"timeout",
			"Antigravity ACP session/prompt timed out: no tool/permission progress for 60000ms",
		);
		expect(evaluatePromptError(busyTimeout, { messageCount: 2 }, monitor, ledger.get("sid:a"), 5_000, policy)).toEqual({
			rotate: false,
		});

		const shortTimeout = new AntigravityAcpError(
			"timeout",
			"Antigravity ACP session/prompt timed out: no progress for 60ms",
		);
		expect(evaluatePromptError(shortTimeout, { messageCount: 2 }, monitor, ledger.get("sid:a"), 5_000, policy)).toEqual({
			rotate: false,
		});

		const modelTimeout = new AntigravityAcpError(
			"timeout",
			"Antigravity ACP session/prompt timed out: no progress for 600000ms",
		);
		expect(evaluatePromptError(modelTimeout, { messageCount: 2 }, monitor, ledger.get("sid:a"), 5_000, policy)).toEqual({
			rotate: true,
			reason: "model-timeout",
		});
	});
});

describe("AntigravityRuntime warm-session health and rotation", () => {
	it("rotates immediately after native view_file on a PDF and reconstructs Turn 1 reply on Turn 2", async () => {
		const { runtime, store, prompts } = setup({ rotationCooldownMs: 120_000 });
		const options = { sessionId: "pdf-session", apiKey: "test-key" };

		const turn1 = await drain(
			runtime.stream(model, { tools, messages: [user("native-view-file ok /tmp/report.pdf TOKEN_ALPHA_123", 1)] }, options),
		);
		expect(turn1.stopReason).toBe("stop");
		expect(replyText(turn1)).toBe("TOKEN_ALPHA_123");

		const snapAfterTurn1 = await runtime.snapshot();
		expect(snapAfterTurn1.bindings).toBe(0);
		expect(store.get("pdf-session")).toBeUndefined();
		expect(snapAfterTurn1.rotations.total).toBe(1);
		expect(snapAfterTurn1.rotations.entries[0]).toMatchObject({
			key: "sid:pdf-session",
			count: 1,
			lastReason: "native-binary:report.pdf",
		});

		const turn2 = await drain(
			runtime.stream(
				model,
				{ tools, messages: [user("native-view-file ok /tmp/report.pdf TOKEN_ALPHA_123", 1), turn1, user("follow up", 2)] },
				options,
			),
		);
		expect(turn2.stopReason).toBe("stop");

		const sent = prompts();
		expect(sent).toHaveLength(2);
		expect(sent[0]?.sessionId).toBeTruthy();
		expect(sent[1]?.sessionId).toBeTruthy();
		expect(sent[1]?.sessionId).not.toBe(sent[0]?.sessionId);
		expect(sent[1]?.text).toContain("TOKEN_ALPHA_123");
		expect(store.get("pdf-session")?.acpSessionId).toBe(sent[1]?.sessionId);
	});

	it("does not rotate on failed native view_file, MCP call_mcp_tool read, or plain text view_file", async () => {
		const { runtime, prompts } = setup({ rotationCooldownMs: 0 });
		const options = { sessionId: "clean-session", apiKey: "test-key" };

		const turn1 = await drain(
			runtime.stream(model, { tools, messages: [user("native-view-file failed /tmp/denied.pdf DENIED_OK", 1)] }, options),
		);
		expect(turn1.stopReason).toBe("stop");
		expect((await runtime.snapshot()).bindings).toBe(1);
		expect((await runtime.snapshot()).rotations.total).toBe(0);

		const turn2 = await drain(
			runtime.stream(
				model,
				{ tools, messages: [user("native-view-file failed /tmp/denied.pdf DENIED_OK", 1), turn1, user("native-view-file mcp-read /tmp/via-mcp.pdf MCP_OK", 2)] },
				options,
			),
		);
		expect(turn2.stopReason).toBe("stop");

		const turn3 = await drain(
			runtime.stream(
				model,
				{
					tools,
					messages: [
						user("native-view-file failed /tmp/denied.pdf DENIED_OK", 1),
						turn1,
						user("native-view-file mcp-read /tmp/via-mcp.pdf MCP_OK", 2),
						turn2,
						user("native-view-file ok /tmp/readme.md TEXT_OK", 3),
					],
				},
				options,
			),
		);
		expect(turn3.stopReason).toBe("stop");

		const sent = prompts();
		expect(sent).toHaveLength(3);
		expect(new Set(sent.map((item) => item.sessionId)).size).toBe(1);
		const snap = await runtime.snapshot();
		expect(snap.bindings).toBe(1);
		expect(snap.rotations.total).toBe(0);
		expect(snap.processes[0]?.health.inferences).toBe(3);
		expect(snap.processes[0]?.health.pollution).toBeUndefined();
	});

	it("excludes MCP tool wait from inference latency, rotates on sustained slow streak, and enforces cooldown", async () => {
		let offsetMs = 0;
		const now = () => Date.now() + offsetMs;
		const { runtime, prompts } = setup({
			slowInferenceThresholdMs: 220,
			slowInferenceStreak: 2,
			rotationCooldownMs: 60_000,
			now,
		});
		const options = { sessionId: "slow-session", apiKey: "test-key" };

		// Hold an MCP tool call across a 600ms virtual clock advance (> 220ms threshold); pure model time stays below threshold.
		const parked = await drain(runtime.stream(model, { tools, messages: [user("use bridge usage", 1)] }, options));
		expect(parked.stopReason).toBe("toolUse");
		const echoCall = toolCalls(parked).find((call) => call.name === "echo");
		expect(echoCall).toBeDefined();
		offsetMs += 600;
		const afterTool = await drain(
			runtime.stream(
				model,
				{ tools, messages: [user("use bridge usage", 1), parked, toolResult(echoCall!, "tool-ok", 2)] },
				options,
			),
		);
		expect(afterTool.stopReason).toBe("stop");
		const snapAfterTool = await runtime.snapshot();
		expect(snapAfterTool.bindings).toBe(1);
		expect(snapAfterTool.rotations.total).toBe(0);
		expect(snapAfterTool.processes[0]?.health.consecutiveSlowInferences).toBe(0);

		// Two consecutive slow model inferences (>= 220ms) rotate at turn end.
		const slowHistory = [user("use bridge usage", 1), parked, toolResult(echoCall!, "tool-ok", 2), afterTool];
		const slow1 = await drain(
			runtime.stream(model, { tools, messages: [...slowHistory, user("slow-infer 260 steps 2", 3)] }, options),
		);
		expect(slow1.stopReason).toBe("stop");
		const snapAfterSlow1 = await runtime.snapshot();
		expect(snapAfterSlow1.bindings).toBe(0);
		expect(snapAfterSlow1.rotations.total).toBe(1);
		expect(snapAfterSlow1.rotations.entries[0]?.lastReason).toMatch(/^slow-inference:2x>=220ms\(last=\d+ms\)$/u);

		// Second slow turn inside cooldown window must defer rotation instead of churning.
		const slow2 = await drain(
			runtime.stream(
				model,
				{ tools, messages: [...slowHistory, user("slow-infer 260 steps 2", 3), slow1, user("slow-infer 260 steps 2", 4)] },
				options,
			),
		);
		expect(slow2.stopReason).toBe("stop");
		const snapCooldown = await runtime.snapshot();
		expect(snapCooldown.bindings).toBe(1);
		expect(snapCooldown.rotations.total).toBe(1);

		// Advancing clock beyond rotationCooldownMs lets the next slow turn rotate cleanly.
		offsetMs += 65_000;
		const slow3 = await drain(
			runtime.stream(
				model,
				{
					tools,
					messages: [
						...slowHistory,
						user("slow-infer 260 steps 2", 3),
						slow1,
						user("slow-infer 260 steps 2", 4),
						slow2,
						user("slow-infer 260 steps 2", 5),
					],
				},
				options,
			),
		);
		expect(slow3.stopReason).toBe("stop");
		const snapAfterCooldown = await runtime.snapshot();
		expect(snapAfterCooldown.bindings).toBe(0);
		expect(snapAfterCooldown.rotations.total).toBe(2);
		expect(prompts().length).toBeGreaterThanOrEqual(4);
	});

	it("evicts poisoned saved session on warm HTTP 502 so retry opens a fresh session instead of resuming, and enforces cooldown", async () => {
		const { runtime, store, entries, prompts } = setup({ rotationCooldownMs: 60_000 });
		const options = { sessionId: "warm-502", apiKey: "test-key" };

		const turn1 = await drain(runtime.stream(model, { tools, messages: [user("hello", 1)] }, options));
		expect(turn1.stopReason).toBe("stop");
		const session1 = store.get("warm-502")?.acpSessionId;
		expect(session1).toBeTruthy();

		const failed502 = await drain(
			runtime.stream(model, { tools, messages: [user("hello", 1), turn1, user("trigger-502", 2)] }, options),
		);
		expect(failed502.stopReason).toBe("error");
		expect(store.get("warm-502")).toBeUndefined();
		const snapAfter502 = await runtime.snapshot();
		expect(snapAfter502.bindings).toBe(0);
		expect(snapAfter502.rotations.total).toBe(1);
		expect(snapAfter502.rotations.entries[0]?.lastReason).toBe("gateway-502");

		const recovered = await drain(
			runtime.stream(model, { tools, messages: [user("hello", 1), turn1, user("hello after 502", 3)] }, options),
		);
		expect(recovered.stopReason).toBe("stop");
		const session2 = store.get("warm-502")?.acpSessionId;
		expect(session2).toBeTruthy();
		expect(session2).not.toBe(session1);
		expect(entries().filter((entry) => entry.method === "session/resume" && entry.sessionId === session1)).toHaveLength(0);

		// A second 502 within cooldown must NOT remove the saved session (prevents rotation churn).
		const second502 = await drain(
			runtime.stream(
				model,
				{ tools, messages: [user("hello", 1), turn1, user("hello after 502", 3), recovered, user("trigger-502", 4)] },
				options,
			),
		);
		expect(second502.stopReason).toBe("error");
		expect((await runtime.snapshot()).rotations.total).toBe(1);
		expect(store.get("warm-502")?.acpSessionId).toBe(session2);
		expect(prompts().length).toBeGreaterThanOrEqual(4);
	});

	it("evicts poisoned saved session on warm non-busy model timeout", async () => {
		const { runtime, store } = setup(
			{ slowInferenceThresholdMs: 100, rotationCooldownMs: 0 },
			{ promptIdleTimeoutMs: 120, promptWorkIdleTimeoutMs: 5_000 },
		);
		const options = { sessionId: "warm-timeout", apiKey: "test-key" };

		const turn1 = await drain(runtime.stream(model, { tools, messages: [user("hello", 1)] }, options));
		expect(turn1.stopReason).toBe("stop");
		const session1 = store.get("warm-timeout")?.acpSessionId;
		expect(session1).toBeTruthy();

		const timedOut = await drain(
			runtime.stream(model, { tools, messages: [user("hello", 1), turn1, user("hang", 2)] }, options),
		);
		expect(timedOut.stopReason).toBe("error");
		expect(store.get("warm-timeout")).toBeUndefined();
		const snap = await runtime.snapshot();
		expect(snap.rotations.total).toBe(1);
		expect(snap.rotations.entries[0]?.lastReason).toBe("model-timeout");
	});

	it("resetSession clears active binding and disk-only saved records without cooldown block", async () => {
		const { runtime, store } = setup({ rotationCooldownMs: 600_000 });
		const options = { sessionId: "manual-reset-sid", apiKey: "test-key" };

		const turn1 = await drain(runtime.stream(model, { tools, messages: [user("hello", 1)] }, options));
		expect(turn1.stopReason).toBe("stop");
		const session1 = store.get("manual-reset-sid")?.acpSessionId;
		expect(session1).toBeTruthy();

		const activeReset = await runtime.resetSession("manual-reset-sid");
		expect(activeReset).toEqual({
			closedActive: true,
			removedSaved: true,
			previousSessionId: session1,
		});
		expect(store.get("manual-reset-sid")).toBeUndefined();
		expect((await runtime.snapshot()).bindings).toBe(0);
		expect((await runtime.snapshot()).rotations.total).toBe(1);
		expect((await runtime.snapshot()).rotations.entries[0]?.lastReason).toBe("manual-reset");

		// Disk-only saved session (no in-memory binding) must also be cleared cleanly.
		store.save({
			piSessionId: "disk-only-sid",
			acpSessionId: "acp-disk-only",
			acpModelId: "gemini-test",
			cwd: process.cwd(),
			messageCount: 2,
			historyFingerprint: "abc",
			lastActive: Date.now(),
		});
		const diskReset = await runtime.resetSession("disk-only-sid");
		expect(diskReset).toEqual({
			closedActive: false,
			removedSaved: true,
			previousSessionId: "acp-disk-only",
		});
		expect(store.get("disk-only-sid")).toBeUndefined();

		// Empty reset reports false/false cleanly.
		expect(await runtime.resetSession("nonexistent-sid")).toEqual({
			closedActive: false,
			removedSaved: false,
		});
	});

	it("never persists a deferred-by-cooldown polluted session across idle eviction or restart", async () => {
		const { runtime, store, entries } = setup({
			rotationCooldownMs: 600_000,
			idleMs: 40,
		});
		const options = { sessionId: "cooldown-evict-sid", apiKey: "test-key" };

		const turn1 = await drain(
			runtime.stream(model, { tools, messages: [user("native-view-file ok /tmp/one.pdf ONE_OK", 1)] }, options),
		);
		expect(turn1.stopReason).toBe("stop");
		expect((await runtime.snapshot()).rotations.total).toBe(1);
		expect(store.get("cooldown-evict-sid")).toBeUndefined();

		const turn2 = await drain(
			runtime.stream(
				model,
				{
					tools,
					messages: [
						user("native-view-file ok /tmp/one.pdf ONE_OK", 1),
						turn1,
						user("native-view-file ok /tmp/two.pdf TWO_OK", 2),
					],
				},
				options,
			),
		);
		expect(turn2.stopReason).toBe("stop");
		// Cooldown defers immediate second rotation in memory, AND persistBinding refuses to write the polluted session to disk.
		const snapDuringCooldown = await runtime.snapshot();
		expect(snapDuringCooldown.bindings).toBe(1);
		expect(snapDuringCooldown.processes[0]?.health.pendingRotation).toBe(true);
		expect(store.get("cooldown-evict-sid")).toBeUndefined();
		const pollutedSession2 = snapDuringCooldown.processes[0]?.sessionId;
		expect(pollutedSession2).toBeTruthy();

		// Wait for idle eviction to drop the in-memory binding.
		await new Promise((resolve) => setTimeout(resolve, 90));
		expect((await runtime.snapshot()).bindings).toBe(0);
		expect(store.get("cooldown-evict-sid")).toBeUndefined();

		// Next turn must NOT session/resume pollutedSession2.
		const turn3 = await drain(
			runtime.stream(
				model,
				{
					tools,
					messages: [
						user("native-view-file ok /tmp/one.pdf ONE_OK", 1),
						turn1,
						user("native-view-file ok /tmp/two.pdf TWO_OK", 2),
						turn2,
						user("hello after idle", 3),
					],
				},
				options,
			),
		);
		expect(turn3.stopReason).toBe("stop");
		expect(
			entries().filter((entry) => entry.method === "session/resume" && entry.sessionId === pollutedSession2),
		).toHaveLength(0);
		expect(store.get("cooldown-evict-sid")?.acpSessionId).not.toBe(pollutedSession2);
	});

	it("preserves mid-turn steer delivery during tool continuations that add images, then reconstructs when historical images are pruned at the next turn boundary", async () => {
		const imageModel: Model<"antigravity-acp"> = { ...model, input: ["text", "image"] };
		const { runtime, prompts } = setup({ rotationCooldownMs: 0 });
		const options = { sessionId: "prune-steer-sid", apiKey: "test-key" };
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");

		const pruneHistorical = (msgs: Context["messages"], maxHistoricalImages: number): Context["messages"] => {
			let inToolSlice = false;
			let turnIndex = 0;
			let seen = false;
			const msgTurnIndex = new Array<number>(msgs.length).fill(0);
			for (let i = 0; i < msgs.length; i += 1) {
				const m = msgs[i];
				if (!m) continue;
				if (m.role === "user") {
					if (!inToolSlice && seen) turnIndex += 1;
				} else if (m.role === "assistant") {
					inToolSlice = m.stopReason === "toolUse" || m.content.some((b) => b.type === "toolCall");
				}
				seen = true;
				msgTurnIndex[i] = turnIndex;
			}
			const turnAges = msgTurnIndex.map((t) => turnIndex - t);
			const historicalIndices: number[] = [];
			for (let i = 0; i < msgs.length; i += 1) {
				const m = msgs[i];
				if ((turnAges[i] ?? 0) >= 1 && m?.role === "toolResult" && m.content.some((b) => b.type === "image")) {
					historicalIndices.push(i);
				}
			}
			if (historicalIndices.length <= maxHistoricalImages) return msgs;
			const evictSet = new Set(historicalIndices.slice(0, historicalIndices.length - maxHistoricalImages));
			return msgs.map((m, idx) =>
				evictSet.has(idx) && m.role === "toolResult"
					? { ...m, content: [{ type: "text", text: "[historical image omitted]" }] }
					: m,
			);
		};

		// Turn 1 produces 1 historical image (<= maxHistoricalImages=1).
		const t1Start = await drain(runtime.stream(imageModel, { tools, messages: [user("use bridge", 1)] }, options));
		const t1Call = toolCalls(t1Start).find((call) => call.name === "echo")!;
		const t1ImgResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: t1Call.id,
			toolName: t1Call.name,
			content: [{ type: "text", text: "page-1-ok" }, { type: "image", mimeType: "image/png", data: png }],
			isError: false,
			timestamp: 2,
		};
		const t1End = await drain(
			runtime.stream(imageModel, { tools, messages: pruneHistorical([user("use bridge", 1), t1Start, t1ImgResult], 1) }, options),
		);
		expect(t1End.stopReason).toBe("stop");

		// Turn 2 calls a tool returning a 2nd image AND receives a mid-turn steer in the same continuation.
		const baseHistory: Context["messages"] = [user("use bridge", 1), t1Start, t1ImgResult, t1End, user("use bridge", 3)];
		const t2Start = await drain(
			runtime.stream(imageModel, { tools, messages: pruneHistorical(baseHistory, 1) }, options),
		);
		const t2Call = toolCalls(t2Start).find((call) => call.name === "echo")!;
		const t2ImgResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: t2Call.id,
			toolName: t2Call.name,
			content: [{ type: "text", text: "page-2-ok" }, { type: "image", mimeType: "image/png", data: png }],
			isError: false,
			timestamp: 4,
		};
		const steerMsg = user("MID_TURN_STEER_TOKEN_77", 5);
		const rawAfterT2Tool: Context["messages"] = [...baseHistory, t2Start, t2ImgResult, steerMsg];
		// Turn-boundary pruning leaves historical prefix untouched mid-turn, so the steer attaches inline!
		const t2End = await drain(
			runtime.stream(imageModel, { tools, messages: pruneHistorical(rawAfterT2Tool, 1) }, options),
		);
		expect(t2End.stopReason).toBe("stop");
		expect(replyText(t2End)).toContain("MID_TURN_STEER_TOKEN_77");

		// Turn 3 crosses the turn boundary (2 historical images > 1), pruning Turn 1's image and triggering clean ACP reconstruction.
		const rawTurn3: Context["messages"] = [...rawAfterT2Tool, t2End, user("summarize after prune", 6)];
		const t3End = await drain(
			runtime.stream(imageModel, { tools, messages: pruneHistorical(rawTurn3, 1) }, options),
		);
		expect(t3End.stopReason).toBe("stop");
		const sent = prompts();
		expect(sent.at(-1)?.sessionId).not.toBe(sent[0]?.sessionId);
		expect(sent.at(-1)?.text).toContain("MID_TURN_STEER_TOKEN_77");
	});
});

describe("/antigravity-acp reset and status telemetry", () => {
	it("exposes session ID, inference health, rotations in status, and supports reset / reset --all", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-ext-health-"));
		roots.push(root);
		fs.mkdirSync(path.join(root, "home"));
		fs.mkdirSync(path.join(root, "agent"));
		vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "agent"));
		vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline test"));

		vi.resetModules();
		const { registerAntigravityAcp } = await import("../extensions/index.js");
		const registry = new Map();
		const pi = createFakeExtensionApi(registry);
		registerAntigravityAcp(pi.api, (options) =>
			new AntigravityAcpConnection({
				...options,
				command: process.execPath,
				args: [fakeAgent],
				env: { ...process.env, FAKE_AGENT_SESSION_ID_MODE: "uuid" },
			}),
		);
		const ctx = createFakeContext({ sessionId: "ext-sid", cwd: root });
		const provider = registry.get("antigravity-acp")!;
		const command = pi.commands.get("antigravity-acp")!;

		try {
			const first = await provider
				.streamSimple(model, normalizeContext({ messages: [user("usage single", 1)] }), {
					sessionId: "ext-sid",
					apiKey: "test-key",
				})
				.result();
			expect(first.stopReason).toBe("stop");

			await command.handler("status", ctx as never);
			const statusText = String(ctx.ui.notify.mock.calls.at(-1)?.[0] ?? "");
			expect(statusText).toContain("Warm-session rotations: 0");
			expect(statusText).toMatch(/session=[0-9a-f-]{36}/u);
			expect(statusText).toContain("inference health: steps=1");

			await command.handler("reset", ctx as never);
			const resetText = String(ctx.ui.notify.mock.calls.at(-1)?.[0] ?? "");
			expect(resetText).toContain("Antigravity ACP warm session reset (closedActive=true");

			await command.handler("status", ctx as never);
			const afterResetStatus = String(ctx.ui.notify.mock.calls.at(-1)?.[0] ?? "");
			expect(afterResetStatus).toContain("Active bindings: 0");
			expect(afterResetStatus).toContain("Warm-session rotations: 1");
			expect(afterResetStatus).toContain("reason=manual-reset");

			await command.handler("reset --all", ctx as never);
			const resetAllText = String(ctx.ui.notify.mock.calls.at(-1)?.[0] ?? "");
			expect(resetAllText).toContain("Reset all Antigravity ACP warm sessions");
		} finally {
			await pi.emit("session_shutdown", { reason: "quit" }, ctx);
		}
	});
});
