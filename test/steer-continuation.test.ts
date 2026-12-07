import type { Context, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AcpSessionStore } from "../src/acp/session-store.js";
import { AntigravityRuntime, PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME } from "../src/runtime.js";
import type { PiEventWriter } from "../src/stream/pi-events.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = {
	id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp",
	baseUrl: "", reasoning: false, input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 8192,
};
const tools = [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }];
const roots: string[] = [];
const runtimes: AntigravityRuntime[] = [];
afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

type Call = Extract<Context["messages"][number], { role: "assistant" }>["content"][number] & { type: "toolCall" };
type Reply = Awaited<ReturnType<typeof drain>>;

function setup() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-steer-")); roots.push(root);
	const log = path.join(root, "calls.jsonl"); fs.writeFileSync(log, "");
	const store = new AcpSessionStore(path.join(root, "sessions.json"));
	const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({
		...options, command: process.execPath, args: [fakeAgent],
		env: { ...process.env, FAKE_AGENT_LOG_FILE: log },
	}), "default", store);
	runtimes.push(runtime);
	const acpPrompts = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
		.map((line) => JSON.parse(line) as { method: string; prompt?: Array<{ type: string; text?: string; resource?: { text: string } }> })
		.filter((entry) => entry.method === "session/prompt")
		.map((entry) => (entry.prompt ?? []).map((block) => block.type === "text" ? block.text ?? "" : block.resource?.text ?? "").join("\n"));
	const acpLedger = (sessionId: string) => store.get(sessionId)?.messageCount;
	const acpNewSessions = () => fs.readFileSync(log, "utf8").split("\n").filter((line) => line.includes('"method":"session/new"')).length;
	const mcpResults = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
		.map((line) => JSON.parse(line) as { method: string; toolName?: string; textBytes?: number; hasSteerAttachment?: boolean })
		.filter((entry) => entry.method === "mcp/callToolResult");
	return { runtime, acpPrompts, acpLedger, acpNewSessions, mcpResults };
}
async function drain(writer: PiEventWriter) { for await (const _event of writer.stream) void _event; return writer.message; }
const user = (content: string, timestamp: number): Context["messages"][number] => ({ role: "user", content, timestamp });
const acpEcho = (message: Reply) => message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
function result(call: Call, body: string, timestamp: number, details?: ToolResultMessage["details"]): ToolResultMessage {
	return { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: body }], isError: false, timestamp, ...(details ? { details } : {}) };
}
function calls(message: Reply): Call[] { return message.content.filter((block): block is Call => block.type === "toolCall"); }
const allow = (call: Call): ToolResultMessage => result(call, "Allowed", 3, { kind: PERMISSION_RESULT_KIND, requestId: call.id, optionId: "allow-once", cancelled: false });
const STEER = "STEER_MARKER subagent_result: focus-ui-2 finished and reported";

describe("mid-turn steer arriving in the same continuation as tool or permission results", () => {
	it.each([
		["use bridge", 1],
		["use bridge parallel", 2],
		["bridge and permission", 1],
	] as const)("delivers the steer with the %s tool result and never resends it", async (request, echoCalls) => {
		const { runtime, acpPrompts, acpLedger } = setup();
		const options = { sessionId: "steer-tool", apiKey: "test-key" };
		const first = await drain(runtime.stream(model, { tools, messages: [user(request, 1)] }, options));
		expect(first.stopReason).toBe("toolUse");
		const echoes = calls(first).filter((call) => call.name === "echo");
		const permission = calls(first).find((call) => call.name === PERMISSION_TOOL_NAME);
		expect(echoes).toHaveLength(echoCalls);
		const answers = echoes.map((call, index) => result(call, `echo-${index}`, 2));
		if (permission) answers.push(allow(permission));

		const beforeSteer = [user(request, 1), first, ...answers];
		const steer = user(STEER, 4);
		const continued = await drain(runtime.stream(model, { tools, messages: [...beforeSteer, steer] }, options));
		expect(continued.stopReason).toBe("stop");
		for (const answer of answers.filter((entry) => entry.toolName === "echo")) expect(acpEcho(continued)).toContain((answer.content[0] as { text: string }).text);
		expect(acpEcho(continued).split(STEER)).toHaveLength(2);
		expect(acpLedger("steer-tool")).toBe([...beforeSteer, steer].length);

		const next = await drain(runtime.stream(model, { tools, messages: [...beforeSteer, steer, continued, user("next turn", 5)] }, options));
		expect(next.stopReason).toBe("stop");
		expect(acpPrompts()).toHaveLength(2);
		expect(acpPrompts()[1]).toContain("next turn");
		expect(acpPrompts()[1]).not.toContain(STEER);
	});

	it("automatically drains a steer that rides with a permission-only answer in the same turn and never resends it", async () => {
		const { runtime, acpPrompts, acpLedger } = setup();
		const options = { sessionId: "steer-perm", apiKey: "test-key" };
		const first = await drain(runtime.stream(model, { tools, messages: [user("use permission", 1)] }, options));
		expect(first.stopReason).toBe("toolUse");
		const permission = calls(first).find((call) => call.name === PERMISSION_TOOL_NAME);
		if (!permission) throw new Error(`expected a permission call, got ${JSON.stringify(first.content)}`);

		const beforeSteer = [user("use permission", 1), first, allow(permission)];
		const steer = user(`${STEER} DRAIN_ECHO`, 4);
		const continued = await drain(runtime.stream(model, { tools, messages: [...beforeSteer, steer] }, options));
		expect(continued.stopReason).toBe("stop");
		expect(acpEcho(continued)).toContain("Decision: selected");
		expect(acpEcho(continued).split(STEER)).toHaveLength(2);
		expect(acpPrompts()).toHaveLength(2);
		expect(acpPrompts()[1]).toContain("# Pi messages received during the previous Antigravity turn");
		expect(acpPrompts()[1]?.split(STEER)).toHaveLength(2);
		expect(acpPrompts()[1]).not.toContain("Decision: selected");
		expect(acpLedger("steer-perm")).toBe([...beforeSteer, steer].length);

		const next = await drain(runtime.stream(model, { tools, messages: [...beforeSteer, steer, continued, user("next turn", 5)] }, options));
		expect(next.stopReason).toBe("stop");
		expect(acpPrompts()).toHaveLength(3);
		expect(acpPrompts()[2]).toContain("next turn");
		expect(acpPrompts()[2]).not.toContain(STEER);
	});

	it("delivers each result once across two sequential tool calls in one turn", async () => {
		const { runtime } = setup();
		const options = { sessionId: "steer-seq", apiKey: "test-key" };
		const request = user("use bridge sequential", 1);
		const first = await drain(runtime.stream(model, { tools, messages: [request] }, options));
		expect(first.stopReason).toBe("toolUse");
		const firstResult = result(calls(first)[0]!, "echo-0", 2);
		const second = await drain(runtime.stream(model, { tools, messages: [request, first, firstResult] }, options));
		expect(second.stopReason).toBe("toolUse");
		const secondResult = result(calls(second)[0]!, "echo-1", 3);
		const final = await drain(runtime.stream(model, { tools, messages: [request, first, firstResult, second, secondResult] }, options));
		expect(final.stopReason).toBe("stop");
		expect(acpEcho(final)).toBe("echo-0||echo-1");
	});

	it("delivers a steer that rides the first of two sequential results once", async () => {
		const { runtime } = setup();
		const options = { sessionId: "steer-seq-steer", apiKey: "test-key" };
		const request = user("use bridge sequential", 1);
		const first = await drain(runtime.stream(model, { tools, messages: [request] }, options));
		const firstResult = result(calls(first)[0]!, "echo-0", 2);
		const steer = user(STEER, 3);
		const second = await drain(runtime.stream(model, { tools, messages: [request, first, firstResult, steer] }, options));
		expect(second.stopReason).toBe("toolUse");
		const secondResult = result(calls(second)[0]!, "echo-1", 4);
		const final = await drain(runtime.stream(model, { tools, messages: [request, first, firstResult, steer, second, secondResult] }, options));
		expect(final.stopReason).toBe("stop");
		const [firstEcho, secondEcho] = acpEcho(final).split("||");
		expect(firstEcho?.split(STEER)).toHaveLength(2);
		expect(secondEcho).toBe("echo-1");
	});

	it("automatically drains a steer held back behind two permission answers in the same turn, without the model's own output", async () => {
		const { runtime, acpPrompts } = setup();
		const options = { sessionId: "steer-perm-chain", apiKey: "test-key" };
		const request = user("permission chain", 1);
		const first = await drain(runtime.stream(model, { tools, messages: [request] }, options));
		const firstPermission = calls(first).find((call) => call.name === PERMISSION_TOOL_NAME)!;
		const steer = user(`${STEER} DRAIN_ECHO`, 3);
		const second = await drain(runtime.stream(model, { tools, messages: [request, first, allow(firstPermission), steer] }, options));
		expect(acpEcho(second)).toBe("P1:selected");
		expect(second.stopReason).toBe("toolUse");
		const secondPermission = calls(second).find((call) => call.name === PERMISSION_TOOL_NAME)!;
		const third = await drain(runtime.stream(model, { tools, messages: [request, first, allow(firstPermission), steer, second, allow(secondPermission)] }, options));
		expect(third.stopReason).toBe("stop");
		expect(acpEcho(third)).toContain("P2:selected");
		expect(acpEcho(third).split(STEER)).toHaveLength(2);
		expect(acpPrompts()).toHaveLength(2);
		expect(acpPrompts()[1]?.split(STEER)).toHaveLength(2);
		for (const own of ["P1:selected", "P2:selected", "Allowed"]) expect(acpPrompts()[1]).not.toContain(own);

		const next = await drain(runtime.stream(model, { tools, messages: [request, first, allow(firstPermission), steer, second, allow(secondPermission), third, user("next turn", 5)] }, options));
		expect(next.stopReason).toBe("stop");
		expect(acpPrompts()).toHaveLength(3);
		expect(acpPrompts()[2]).toContain("next turn");
		expect(acpPrompts()[2]).not.toContain(STEER);
	});

	it("lets the automatic held-back drain prompt call a Pi tool before completing the turn", async () => {
		const { runtime, acpPrompts } = setup();
		const options = { sessionId: "steer-perm-drain-tool", apiKey: "test-key" };
		const first = await drain(runtime.stream(model, { tools, messages: [user("use permission", 1)] }, options));
		const permission = calls(first).find((call) => call.name === PERMISSION_TOOL_NAME)!;
		const beforeSteer = [user("use permission", 1), first, allow(permission)];
		const steer = user(`${STEER} DRAIN_CALL_TOOL`, 4);
		const drainCall = await drain(runtime.stream(model, { tools, messages: [...beforeSteer, steer] }, options));
		expect(drainCall.stopReason).toBe("toolUse");
		const echo = calls(drainCall).find((call) => call.name === "echo")!;
		const completed = await drain(runtime.stream(model, { tools, messages: [...beforeSteer, steer, drainCall, result(echo, "drain-tool-out", 5)] }, options));
		expect(completed.stopReason).toBe("stop");
		expect(acpEcho(completed)).toContain("drain-tool-out");
		expect(acpEcho(completed).split(STEER)).toHaveLength(2);
		expect(acpPrompts()).toHaveLength(2);
	});

	it("delivers a steer held back behind two permission answers with the next tool result, once", async () => {
		const { runtime } = setup();
		const options = { sessionId: "steer-perm-chain-tool", apiKey: "test-key" };
		const request = user("permission chain then tool", 1);
		const first = await drain(runtime.stream(model, { tools, messages: [request] }, options));
		const firstPermission = calls(first).find((call) => call.name === PERMISSION_TOOL_NAME)!;
		const steer = user(STEER, 3);
		const second = await drain(runtime.stream(model, { tools, messages: [request, first, allow(firstPermission), steer] }, options));
		const secondPermission = calls(second).find((call) => call.name === PERMISSION_TOOL_NAME)!;
		const third = await drain(runtime.stream(model, { tools, messages: [request, first, allow(firstPermission), steer, second, allow(secondPermission)] }, options));
		expect(third.stopReason).toBe("toolUse");
		const echo = calls(third).find((call) => call.name === "echo")!;
		const final = await drain(runtime.stream(model, { tools, messages: [request, first, allow(firstPermission), steer, second, allow(secondPermission), third, result(echo, "chain-out", 5)] }, options));
		expect(final.stopReason).toBe("stop");
		expect(acpEcho(final).split(STEER)).toHaveLength(2);
		expect(acpEcho(final)).toContain("Pi delivered 1 message(s)");
		expect(acpEcho(final)).not.toContain("Allowed");
	});

	it("attaches nothing when Pi changed the delivered prefix during the tool call, and rebuilds on the next prompt", async () => {
		const { runtime, acpPrompts, acpNewSessions } = setup();
		const options = { sessionId: "steer-prefix", apiKey: "test-key" };
		const request = user("use bridge", 1);
		const first = await drain(runtime.stream(model, { tools, messages: [request] }, options));
		const echo = calls(first).find((call) => call.name === "echo")!;
		const steer = user(STEER, 3);
		const continued = await drain(runtime.stream(model, { tools, messages: [user("inserted later", 0), request, first, result(echo, "echo-0", 2), steer] }, options));
		expect(continued.stopReason).toBe("stop");
		expect(acpEcho(continued)).toBe("echo-0");

		const next = await drain(runtime.stream(model, { tools, messages: [user("inserted later", 0), request, first, result(echo, "echo-0", 2), steer, continued, user("next turn", 4)] }, options));
		expect(next.stopReason).toBe("stop");
		expect(acpNewSessions()).toBe(2);
		expect(acpPrompts()[1]).toContain("# Prior conversation");
		expect(acpPrompts()[1]).toContain(STEER);
	});

	it("preserves a held-back steer when the automatic drain fails, and sends it once on either auto-retry or manual follow-up", async () => {
		const { runtime, acpPrompts } = setup();
		const options = { sessionId: "steer-retry", apiKey: "test-key" };
		const first = await drain(runtime.stream(model, { tools, messages: [user("use permission", 1)] }, options));
		const permission = calls(first).find((call) => call.name === PERMISSION_TOOL_NAME)!;
		const beforeSteer = [user("use permission", 1), first, allow(permission)];
		const steer = user(`${STEER} DRAIN_FAIL_ONCE`, 4);
		const failedDrain = await drain(runtime.stream(model, { tools, messages: [...beforeSteer, steer] }, options));
		expect(failedDrain.stopReason).toBe("error");
		const retry = await drain(runtime.stream(model, { tools, messages: [...beforeSteer, steer, failedDrain, user("retry after failure", 5)] }, options));
		expect(retry.stopReason).toBe("stop");
		expect(acpPrompts()).toHaveLength(3);
		expect(acpPrompts()[2]?.split(STEER)).toHaveLength(2);
		expect(acpPrompts()[2]).not.toContain("Decision: selected");
	});

	it("sends a held-back steer once on retry after a failed drain even when an earlier user message has the same text", async () => {
		const { runtime, acpPrompts } = setup();
		const options = { sessionId: "steer-retry-duplicate", apiKey: "test-key" };
		const duplicateText = "SAME_TEXT DRAIN_FAIL_ONCE";
		const earlier = user(duplicateText, 0);
		const request = user("use permission", 1);
		const first = await drain(runtime.stream(model, { tools, messages: [earlier, request] }, options));
		const permission = calls(first).find((call) => call.name === PERMISSION_TOOL_NAME)!;
		const beforeSteer = [earlier, request, first, allow(permission)];
		const steer = user(duplicateText, 4);
		const failedDrain = await drain(runtime.stream(model, { tools, messages: [...beforeSteer, steer] }, options));
		expect(failedDrain.stopReason).toBe("error");
		const retry = await drain(runtime.stream(model, { tools, messages: [...beforeSteer, steer] }, options));
		expect(retry.stopReason).toBe("stop");
		expect(acpPrompts()[2]?.split("SAME_TEXT")).toHaveLength(2);
	});

	it("holds back a steer from an 11 KiB MCP tool result so agy 10 KiB output.txt spill cannot hide it, and drains it in-turn", async () => {
		const { runtime, acpPrompts, mcpResults } = setup();
		const options = { sessionId: "steer-large-tool", apiKey: "test-key" };
		const request = user("use bridge", 1);
		const first = await drain(runtime.stream(model, { tools, messages: [request] }, options));
		const echo = calls(first).find((call) => call.name === "echo")!;
		const largeOutput = "L".repeat(11_000);
		const steerBody = `${STEER} DRAIN_ECHO ${"S".repeat(3_000)}`;
		const steer = user(steerBody, 4);
		const beforeSteer = [request, first, result(echo, largeOutput, 2)];

		const continued = await drain(runtime.stream(model, { tools, messages: [...beforeSteer, steer] }, options));
		expect(continued.stopReason).toBe("stop");
		expect(mcpResults()).toHaveLength(1);
		expect(mcpResults()[0]?.hasSteerAttachment).toBe(false);
		expect(acpEcho(continued)).toContain(STEER);
		expect(acpPrompts()).toHaveLength(2);
		expect(acpPrompts()[1]).toContain("# Pi messages received during the previous Antigravity turn");
		expect(acpPrompts()[1]?.split(STEER)).toHaveLength(2);

		const next = await drain(runtime.stream(model, { tools, messages: [...beforeSteer, steer, continued, user("next turn", 5)] }, options));
		expect(next.stopReason).toBe("stop");
		expect(acpPrompts()).toHaveLength(3);
		expect(acpPrompts()[2]).not.toContain(STEER);
	});

	it("defers a steer past an 11 KiB tool result and delivers it inline on the next small tool result in the same turn", async () => {
		const { runtime, acpPrompts, mcpResults } = setup();
		const options = { sessionId: "steer-large-then-small", apiKey: "test-key" };
		const request = user("use bridge sequential", 1);
		const first = await drain(runtime.stream(model, { tools, messages: [request] }, options));
		const firstEcho = calls(first).find((call) => call.name === "echo")!;
		const steer = user(STEER, 3);
		const second = await drain(runtime.stream(model, { tools, messages: [request, first, result(firstEcho, "L".repeat(11_000), 2), steer] }, options));
		expect(second.stopReason).toBe("toolUse");
		const secondEcho = calls(second).find((call) => call.name === "echo")!;

		const completed = await drain(runtime.stream(model, { tools, messages: [
			request, first, result(firstEcho, "L".repeat(11_000), 2), steer, second, result(secondEcho, "small-second-out", 4),
		] }, options));
		expect(completed.stopReason).toBe("stop");
		expect(mcpResults()).toHaveLength(2);
		expect(mcpResults()[0]?.hasSteerAttachment).toBe(false);
		expect(mcpResults()[1]?.hasSteerAttachment).toBe(true);
		expect(mcpResults()[1]!.textBytes!).toBeLessThanOrEqual(8_000);
		expect(acpEcho(completed)).toContain("small-second-out");
		expect(acpEcho(completed).split(STEER)).toHaveLength(2);
		expect(acpPrompts()).toHaveLength(1);
	});

	it("holds back a > 8 KiB steer even when the tool result itself is tiny, and drains it via warm session/prompt", async () => {
		const { runtime, acpPrompts, mcpResults } = setup();
		const options = { sessionId: "steer-huge-payload", apiKey: "test-key" };
		const request = user("use bridge", 1);
		const first = await drain(runtime.stream(model, { tools, messages: [request] }, options));
		const echo = calls(first).find((call) => call.name === "echo")!;
		const hugeSteer = user(`${STEER} DRAIN_ECHO ${"H".repeat(9_000)}`, 4);
		const continued = await drain(runtime.stream(model, { tools, messages: [request, first, result(echo, "done", 2), hugeSteer] }, options));
		expect(continued.stopReason).toBe("stop");
		expect(mcpResults()).toHaveLength(1);
		expect(mcpResults()[0]?.hasSteerAttachment).toBe(false);
		expect(acpEcho(continued)).toContain("done");
		expect(acpEcho(continued).split(STEER)).toHaveLength(2);
		expect(acpPrompts()).toHaveLength(2);
	});

	it("picks an inline-fitting parallel tool result instead of blindly picking the last result when the last result is oversized", async () => {
		const { runtime, acpPrompts, mcpResults } = setup();
		const options = { sessionId: "steer-parallel-fit", apiKey: "test-key" };
		const request = user("use bridge parallel", 1);
		const first = await drain(runtime.stream(model, { tools, messages: [request] }, options));
		const echoes = calls(first).filter((call) => call.name === "echo");
		expect(echoes).toHaveLength(2);
		const answers = [
			result(echoes[0]!, "small-first-parallel", 2),
			result(echoes[1]!, "L".repeat(11_000), 2),
		];
		const steer = user(STEER, 4);
		const continued = await drain(runtime.stream(model, { tools, messages: [request, first, ...answers, steer] }, options));
		expect(continued.stopReason).toBe("stop");
		expect(mcpResults()).toHaveLength(2);
		const attached = mcpResults().filter((entry) => entry.hasSteerAttachment);
		expect(attached).toHaveLength(1);
		expect(attached[0]!.textBytes!).toBeLessThanOrEqual(8_000);
		expect(acpEcho(continued)).toContain("small-first-parallel");
		expect(acpEcho(continued).split(STEER)).toHaveLength(2);
		expect(acpPrompts()).toHaveLength(1);
	});
});
