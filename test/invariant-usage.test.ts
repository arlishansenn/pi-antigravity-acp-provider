import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AcpSessionStore } from "../src/acp/session-store.js";
import { AntigravityRuntime } from "../src/runtime.js";
import type { PiEventWriter } from "../src/stream/pi-events.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = { id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 8192 };
const tools = [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }];
const roots: string[] = [];
const runtimes: AntigravityRuntime[] = [];

afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fakeRuntime(connections?: AntigravityAcpConnection[], sessionStore?: AcpSessionStore): AntigravityRuntime {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "invariant-usage-"));
	roots.push(root);
	const runtime = new AntigravityRuntime((options) => {
		const connection = new AntigravityAcpConnection({
			...options, command: process.execPath, args: [fakeAgent],
			env: { ...process.env, FAKE_AGENT_LOG_FILE: path.join(root, "calls.jsonl") },
		});
		connections?.push(connection);
		return connection;
	}, "yolo", sessionStore);
	runtimes.push(runtime);
	return runtime;
}

async function drain(writer: PiEventWriter): Promise<AssistantMessage> {
	for await (const _event of writer.stream) void _event;
	return writer.message;
}

function step(runtime: AntigravityRuntime, messages: Context["messages"], customTools = tools): Promise<AssistantMessage> {
	return drain(runtime.stream(model, { tools: customTools, messages }, { sessionId: "usage-invariant", apiKey: "test-key" }));
}

function toolResultFor(message: AssistantMessage, timestamp: number): Context["messages"][number] {
	const call = message.content.find((block) => block.type === "toolCall");
	if (call?.type !== "toolCall") throw new Error("missing tool call");
	return { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "done" }], isError: false, timestamp };
}

describe("usage invariant: an emitted assistant message never reports zero context once the session has known usage", () => {
	it("keeps a non-zero totalTokens on a toolUse slice whose usage_update arrives after the slice ends (B-a)", async () => {
		const runtime = fakeRuntime();
		const messages: Context["messages"] = [{ role: "user", content: "bridge usage", timestamp: 1 }];
		const firstSlice = await step(runtime, messages);
		expect(firstSlice.stopReason).toBe("toolUse");
		messages.push(firstSlice, toolResultFor(firstSlice, 2));
		const firstStop = await step(runtime, messages);
		expect(firstStop.stopReason).toBe("stop");
		expect(firstStop.usage.totalTokens).toBe(1800);

		messages.push(firstStop, { role: "user", content: "bridge deferred-context", timestamp: 3 });
		const lateSlice = await step(runtime, messages);
		expect(lateSlice.stopReason).toBe("toolUse");
		expect(lateSlice.usage.totalTokens).toBeGreaterThan(0);
		expect(lateSlice.usage.totalTokens).toBeGreaterThanOrEqual(firstStop.usage.totalTokens);

		messages.push(lateSlice, toolResultFor(lateSlice, 4));
		const lateStop = await step(runtime, messages);
		expect(lateStop.stopReason).toBe("stop");
		expect(lateStop.usage.totalTokens).toBe(2700);
	});

	it("seeds knownContext from prior Pi history when a binding is recreated after a dead connection or restart (B-b)", async () => {
		const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "invariant-usage-store-"));
		roots.push(storeRoot);
		const store = new AcpSessionStore(path.join(storeRoot, "sessions.json"));
		const connections: AntigravityAcpConnection[] = [];
		const runtime = fakeRuntime(connections, store);
		const messages: Context["messages"] = [{ role: "user", content: "bridge usage", timestamp: 1 }];
		const firstSlice = await step(runtime, messages);
		messages.push(firstSlice, toolResultFor(firstSlice, 2));
		const firstStop = await step(runtime, messages);
		expect(firstStop.usage.totalTokens).toBe(1800);

		await connections[0]?.close();
		messages.push(firstStop, { role: "user", content: "bridge deferred-context", timestamp: 3 });
		const recreatedSlice = await step(runtime, messages);
		expect(recreatedSlice.stopReason).toBe("toolUse");
		expect(recreatedSlice.usage.totalTokens).toBe(1800);

		messages.push(recreatedSlice, toolResultFor(recreatedSlice, 4));
		const recreatedStop = await step(runtime, messages);
		expect(recreatedStop.stopReason).toBe("stop");
		expect(recreatedStop.usage.totalTokens).toBe(2700);

		const restarted = fakeRuntime();
		const restartMessages: Context["messages"] = [
			...messages,
			recreatedStop,
			{ role: "user", content: "bridge deferred-context", timestamp: 5 },
		];
		const restartSlice = await step(restarted, restartMessages);
		expect(restartSlice.stopReason).toBe("toolUse");
		expect(restartSlice.usage.totalTokens).toBe(2700);
	});

	it("does not leak stale usage across session reset or copy foreign/error assistant usage", async () => {
		const runtime = fakeRuntime();
		const messages: Context["messages"] = [{ role: "user", content: "bridge usage", timestamp: 1 }];
		const firstSlice = await step(runtime, messages);
		messages.push(firstSlice, toolResultFor(firstSlice, 2));
		const firstStop = await step(runtime, messages);
		expect(firstStop.usage.totalTokens).toBe(1800);

		const resetMessages: Context["messages"] = [
			{
				role: "assistant",
				content: [{ type: "text", text: "stateless reply" }],
				api: "openai-completions",
				provider: "litellm",
				model: "glm-latest",
				usage: { input: 540000, output: 3100, cacheRead: 0, cacheWrite: 0, totalTokens: 543100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: 10,
			},
			{
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: { input: 99000, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 99000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "error",
				errorMessage: "502",
				timestamp: 11,
			},
			{ role: "user", content: "bridge deferred-context", timestamp: 12 },
		];
		const resetSlice = await step(runtime, resetMessages);
		expect(resetSlice.stopReason).toBe("toolUse");
		expect(resetSlice.usage.totalTokens).toBe(0);
	});
});
