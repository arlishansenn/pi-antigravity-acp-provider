import type { Context, Model, ToolResultMessage } from "@earendil-works/pi-ai";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityRuntime, PERMISSION_RESULT_KIND } from "../src/runtime.js";

const fixture = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = {
	id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp",
	baseUrl: "", reasoning: true, input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 8192,
};

describe("Pi results arriving after the ACP prompt ended", () => {
	it.each([
		["bridge", "late-stop", false],
		["bridge", "late-error", false],
		["bridge parallel", "late-stop", false],
		["permission", "late-stop", false],
		["bridge", "late-hang", true],
		["permission", "late-hang", true],
	] as const)("recovers %s after %s (cancel recovery: %s)", async (request, scenario, cancel) => {
		let ended!: () => void;
		const originalEnded = new Promise<void>((resolve) => { ended = resolve; });
		const controller = new AbortController();
		let prompts = 0;
		const runtime = new AntigravityRuntime((options) => {
			const connection = new AntigravityAcpConnection({
				...options, command: process.execPath, args: [fixture, scenario],
				handlers: {
					...options.handlers,
					onUpdate(notification) {
						options.handlers?.onUpdate?.(notification);
						if (cancel && prompts === 2 && notification.update.sessionUpdate === "agent_message_chunk") {
							controller.abort();
						}
					},
				},
			});
			const prompt = connection.prompt.bind(connection);
			connection.prompt = async (...args) => {
				const original = ++prompts === 1;
				try { return await prompt(...args); }
				finally {
					// Let the runtime finish processing the original response before returning Pi's result.
					if (original) setImmediate(ended);
				}
			};
			return connection;
		});
		try {
			const context: Context = {
				messages: [{ role: "user", content: `use ${request}`, timestamp: 1 }],
				tools: [{ name: "echo", description: "Echo", parameters: Type.Object({ text: Type.String() }) }],
			};
			const options = { sessionId: "late-result", apiKey: "test-key" };
			const first = await runtime.stream(model, context, options).stream.result();
			expect(first.stopReason).toBe("toolUse");
			const calls = first.content.filter((block) => block.type === "toolCall");
			expect(calls).toHaveLength(request.includes("parallel") ? 2 : 1);
			await originalEnded;
			expect((await runtime.snapshot()).processes[0]).toMatchObject({ waitingForTools: 0, waitingForPermission: false });

			const results: ToolResultMessage[] = calls.map((call, index) => ({
				role: "toolResult", toolCallId: call.id, toolName: call.name,
				content: [{ type: "text", text: `REJECT_LATE_${index}` }], isError: false, timestamp: 2,
				...(request === "permission" ? { details: {
					kind: PERMISSION_RESULT_KIND, requestId: call.id, cancelled: true,
				} } : {}),
			}));
			const recovered = await runtime.stream(model, {
				...context, messages: [...context.messages, first, ...results],
			}, { ...options, signal: controller.signal }).stream.result();
			expect(recovered.stopReason).toBe(cancel ? "aborted" : "stop");
			if (!cancel) {
				const text = recovered.content.filter((b) => b.type === "text").map((b) => b.text).join("");
				for (let index = 0; index < results.length; index++) expect(text).toContain(`REJECT_LATE_${index}`);
				expect(recovered.content.some((b) => b.type === "toolCall")).toBe(false);
			}
			expect(prompts).toBe(2);
			const snapshot = await runtime.snapshot();
			expect(snapshot.processes[0]).toMatchObject({ waitingForTools: 0, waitingForPermission: false });
		} finally {
			controller.abort();
			await runtime.close();
		}
	}, 3000);

	it.each([
		"late-mcp-timeout-compacting",
		"late-mcp-timeout-streaming",
		"late-mcp-timeout-error",
	] as const)(
		"replays Pi toolResult in a second prompt when MCP disconnects mid-turn while ACP is still finishing (%s)",
		async (scenario) => {
			let prompts = 0;
			let firstPromptFinished = false;
			const runtime = new AntigravityRuntime((options) => {
				const connection = new AntigravityAcpConnection({
					...options,
					command: process.execPath,
					args: [fixture, scenario],
				});
				const prompt = connection.prompt.bind(connection);
				connection.prompt = async (...args) => {
					const current = ++prompts;
					try {
						return await prompt(...args);
					} finally {
						if (current === 1) firstPromptFinished = true;
					}
				};
				return connection;
			});
			try {
				const context: Context = {
					messages: [{ role: "user", content: "ask user decision", timestamp: 1 }],
					tools: [{ name: "echo", description: "Ask user", parameters: Type.Object({ text: Type.String() }) }],
				};
				const options = { sessionId: `active-timeout-${scenario}`, apiKey: "test-key" };
				const first = await runtime.stream(model, context, options).stream.result();
				expect(first.stopReason).toBe("toolUse");
				const call = first.content.find((block) => block.type === "toolCall");
				if (call?.type !== "toolCall") throw new Error("expected toolCall");

				await new Promise((resolve) => setTimeout(resolve, 120));
				expect(firstPromptFinished).toBe(false);
				const midSnapshot = await runtime.snapshot();

				const toolResult: ToolResultMessage = {
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: "ASK_USER_DECISION_KEEP_BFF_PURE" }],
					isError: false,
					timestamp: 2,
				};
				const recovered = await runtime.stream(
					model,
					{ ...context, messages: [...context.messages, first, toolResult] },
					options,
				).stream.result();

				expect(recovered.stopReason).toBe("stop");
				const text = recovered.content.filter((b) => b.type === "text").map((b) => b.text).join("");
				expect(text).toContain("ASK_USER_DECISION_KEEP_BFF_PURE");
				expect(text).not.toContain("FALLBACK_");
				expect(prompts).toBe(2);
				expect(midSnapshot.processes[0]?.waitingForTools).toBe(0);
			} finally {
				await runtime.close();
			}
		},
		4000,
	);
	it("aborts a queued toolResult turn promptly when Escape fires during post-timeout compaction and preserves the session", async () => {
		let prompts = 0;
		const runtime = new AntigravityRuntime((options) => {
			const connection = new AntigravityAcpConnection({
				...options,
				command: process.execPath,
				args: [fixture, "late-mcp-timeout-compacting"],
			});
			const prompt = connection.prompt.bind(connection);
			connection.prompt = async (...args) => {
				prompts += 1;
				return await prompt(...args);
			};
			return connection;
		});
		try {
			const context: Context = {
				messages: [{ role: "user", content: "ask user decision", timestamp: 1 }],
				tools: [{ name: "echo", description: "Ask user", parameters: Type.Object({ text: Type.String() }) }],
			};
			const options = { sessionId: "active-timeout-queue-abort", apiKey: "test-key" };
			const first = await runtime.stream(model, context, options).stream.result();
			expect(first.stopReason).toBe("toolUse");
			const call = first.content.find((block) => block.type === "toolCall");
			if (call?.type !== "toolCall") throw new Error("expected toolCall");

			await new Promise((resolve) => setTimeout(resolve, 120));

			const toolResult: ToolResultMessage = {
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: "ASK_USER_DECISION_KEEP_BFF_PURE" }],
				isError: false,
				timestamp: 2,
			};
			const abortController = new AbortController();
			const abortTimer = setTimeout(() => abortController.abort(), 30);
			const startedAt = Date.now();
			let aborted: Awaited<ReturnType<ReturnType<typeof runtime.stream>["stream"]["result"]>>;
			try {
				aborted = await runtime.stream(
					model,
					{ ...context, messages: [...context.messages, first, toolResult] },
					{ ...options, signal: abortController.signal },
				).stream.result();
			} finally {
				clearTimeout(abortTimer);
			}
			expect(aborted.stopReason).toBe("aborted");
			expect(Date.now() - startedAt).toBeLessThan(220);

			const followUp = await runtime.stream(
				model,
				{
					...context,
					messages: [
						...context.messages,
						first,
						toolResult,
						{ role: "user", content: "RESUME_AFTER_ABORT", timestamp: 3 },
					],
				},
				options,
			).stream.result();
			expect(followUp.stopReason).toBe("stop");
			const text = followUp.content.filter((b) => b.type === "text").map((b) => b.text).join("");
			expect(text).toContain("ASK_USER_DECISION_KEEP_BFF_PURE");
			expect(text).toContain("RESUME_AFTER_ABORT");
			expect(prompts).toBe(2);
		} finally {
			await runtime.close();
		}
	}, 4000);
});
