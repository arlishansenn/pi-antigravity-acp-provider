import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityAcpError } from "../src/acp/errors.js";
import { PERMISSION_TOOL_NAME } from "../src/constants.js";
import { AntigravityRuntime } from "../src/runtime.js";
import { buildPromptParts } from "../src/stream/context.js";
import type { PiEventWriter } from "../src/stream/pi-events.js";

const AGY_DECODED_PROMPT_LIMIT = 191_870;
const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = { id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 8192 };
const roots: string[] = [];
const runtimes: AntigravityRuntime[] = [];

afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function decodedBytes(blocks: readonly ContentBlock[]): number {
	let total = 0;
	for (const block of blocks) {
		if (block.type === "text") total += Buffer.byteLength(block.text, "utf8");
		else if (block.type === "resource" && "text" in block.resource) total += Buffer.byteLength(block.resource.text, "utf8");
	}
	return total;
}

function combinedBlockText(blocks: readonly ContentBlock[]): string {
	return blocks
		.map((block) => (block.type === "text" ? block.text : block.type === "resource" && "text" in block.resource ? block.resource.text : ""))
		.join("\n");
}

const hermesInstructions = "You maintain a long-term memory store. Return JSON operations only.";
const chunkableInputs: Array<[string, string, string | undefined]> = [
	["250 KB ASCII, no instructions", "m".repeat(250_000), undefined],
	["240 KB CJK (3-byte)", "記憶".repeat(40_000), hermesInstructions],
	["200 KB emoji (4-byte)", "🧠".repeat(50_000), undefined],
	["191,990 bytes plus a 100-byte instruction", "x".repeat(191_990), "y".repeat(100)],
	["192,000 bytes (hits agy 130-byte wrapper truncation)", "z".repeat(192_000), undefined],
];
const unchunkableInputs: Array<[string, string, string | undefined]> = [
	["400 KB ASCII (>352 KiB 2-turn ceiling)", "q".repeat(400_000), undefined],
	["1.4 MB ASCII with instructions", `${"memory line\n".repeat(118_000)}\n# Conversation to Review\nhi\nReturn JSON.`, hermesInstructions],
];
const inputs = [...chunkableInputs, ...unchunkableInputs];

describe("outbound byte invariant: no single prompt sent to agy exceeds its decoded-byte ceiling", () => {
	it.each(chunkableInputs)("%s: losslessly splits into 2 turns when maxReconstructionTurns = 2", (_label, content, systemPrompt) => {
		const context: Context = { ...(systemPrompt ? { systemPrompt } : {}), messages: [{ role: "user", content, timestamp: 1 }] };
		const parts = buildPromptParts(context, true, undefined, [], undefined, { maxReconstructionTurns: 2 });
		expect(parts.seedPrompts).toHaveLength(1);
		for (const prompt of [...parts.seedPrompts, parts.prompt]) {
			expect(decodedBytes(prompt)).toBeLessThanOrEqual(AGY_DECODED_PROMPT_LIMIT);
			expect(combinedBlockText(prompt)).not.toContain("\uFFFD");
		}
		const seedText = combinedBlockText(parts.seedPrompts[0]!);
		const finalText = combinedBlockText(parts.prompt);
		expect(seedText).toContain(content.slice(0, 64));
		expect(finalText).toContain(content.slice(-64));
		if (systemPrompt) expect(seedText).toContain(systemPrompt);
	});

	it.each(chunkableInputs)("%s: fails fast with invalid_input when maxReconstructionTurns = 1", (_label, content, systemPrompt) => {
		const context: Context = { ...(systemPrompt ? { systemPrompt } : {}), messages: [{ role: "user", content, timestamp: 1 }] };
		expect(() => buildPromptParts(context, true, undefined, [], undefined, { maxReconstructionTurns: 1 })).toThrowError(AntigravityAcpError);
		try {
			buildPromptParts(context, true, undefined, [], undefined, { maxReconstructionTurns: 1 });
		} catch (error) {
			expect((error as AntigravityAcpError).code).toBe("invalid_input");
		}
	});

	it.each(unchunkableInputs)("%s: fails fast with invalid_input above 352 KiB without sending any prompt", async (_label, content, systemPrompt) => {
		const context: Context = { ...(systemPrompt ? { systemPrompt } : {}), messages: [{ role: "user", content, timestamp: 1 }] };
		expect(() => buildPromptParts(context, true, undefined, [], undefined, { maxReconstructionTurns: 2 })).toThrowError(AntigravityAcpError);

		const root = fs.mkdtempSync(path.join(os.tmpdir(), "invariant-reject-"));
		roots.push(root);
		const log = path.join(root, "calls.jsonl");
		fs.writeFileSync(log, "");
		const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({
			...options, command: process.execPath, args: [fakeAgent],
			env: { ...process.env, FAKE_AGENT_LOG_FILE: log },
		}), "yolo");
		runtimes.push(runtime);
		const writer = runtime.stream(model, context, { sessionId: "bytes-reject", apiKey: "test-key" });
		for await (const _event of writer.stream) void _event;
		expect(writer.message.stopReason).toBe("error");
		expect(writer.message.errorMessage).toMatch(/exceeding the 2-turn lossless ceiling|too large/i);
		const prompts = fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
			.map((line) => JSON.parse(line) as { method: string })
			.filter((entry) => entry.method === "session/prompt");
		expect(prompts).toHaveLength(0);
	});

	it.each(inputs)("%s: the runtime never hands agy an oversized session/prompt", async (_label, content, systemPrompt) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "invariant-bytes-"));
		roots.push(root);
		const log = path.join(root, "calls.jsonl");
		fs.writeFileSync(log, "");
		const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({
			...options, command: process.execPath, args: [fakeAgent],
			env: { ...process.env, FAKE_AGENT_LOG_FILE: log },
		}), "yolo");
		runtimes.push(runtime);
		const writer: PiEventWriter = runtime.stream(model, {
			...(systemPrompt ? { systemPrompt } : {}),
			messages: [{ role: "user", content, timestamp: 1 }],
		}, { sessionId: "bytes-invariant", apiKey: "test-key" });
		for await (const _event of writer.stream) void _event;
		const message: AssistantMessage = writer.message;
		const prompts = fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
			.map((line) => JSON.parse(line) as { method: string; prompt?: ContentBlock[] })
			.filter((entry) => entry.method === "session/prompt");
		for (const entry of prompts) expect(decodedBytes(entry.prompt ?? [])).toBeLessThanOrEqual(AGY_DECODED_PROMPT_LIMIT);
		if (message.stopReason === "error") expect(message.errorMessage).not.toMatch(/Antigravity ACP error/u);
	});
});

describe("tool-free / headless mode invariant: yolo downgrades to default and denies native permission prompts", () => {
	it.each([
		["headless sessionless call (no sessionId, no tools)", { messages: [{ role: "user" as const, content: "ask permission", timestamp: 1 }] }, { apiKey: "test-key" }],
		["explicit empty tools array (tools: [])", { tools: [], messages: [{ role: "user" as const, content: "ask permission", timestamp: 1 }] }, { sessionId: "explicit-no-tools", apiKey: "test-key" }],
	])("%s runs in default mode and auto-cancels native permission requests", async (_label, context, streamOptions) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "invariant-toolless-"));
		roots.push(root);
		const log = path.join(root, "calls.jsonl");
		fs.writeFileSync(log, "");
		const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({
			...options, command: process.execPath, args: [fakeAgent],
			env: { ...process.env, FAKE_AGENT_LOG_FILE: log },
		}), "yolo");
		runtimes.push(runtime);

		const writer = runtime.stream(model, context, streamOptions);
		for await (const _event of writer.stream) void _event;
		expect(writer.message.stopReason).toBe("stop");
		expect(writer.message.content.some((block) => block.type === "toolCall" && block.name === PERMISSION_TOOL_NAME)).toBe(false);
		const text = writer.message.content.filter((block) => block.type === "text").map((block) => block.text).join("");
		expect(text).toContain("Decision: cancelled");

		const prompts = fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
			.map((line) => JSON.parse(line) as { method: string; mode?: string })
			.filter((entry) => entry.method === "session/prompt");
		expect(prompts).toHaveLength(1);
		expect(prompts[0]?.mode).toBe("default");
	});
});
