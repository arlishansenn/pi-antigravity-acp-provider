import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk/unstable";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

import type { AntigravityAcpConnection, AntigravityConnectionOptions } from "../src/acp/connection.js";
import { FALLBACK_MODELS } from "../src/models.js";
import {
	AntigravityRuntime,
	MANAGED_AUTH_MARKER,
	PERMISSION_RESULT_KIND,
	PERMISSION_TOOL_NAME,
} from "../src/runtime.js";
import { PiEventWriter } from "../src/stream/pi-events.js";
import { emptyUsage } from "../src/stream/usage.js";

const model = FALLBACK_MODELS[0]!;

async function drain(writer: PiEventWriter): Promise<AssistantMessage> {
	for await (const event of writer.stream) {
		if (event.type === "done") return event.message;
		if (event.type === "error") return event.error;
	}
	return writer.message;
}

function createPermissionMockRuntime(permissionRounds: number, options?: { onCancel?: () => void }) {
	let handlers: NonNullable<AntigravityConnectionOptions["handlers"]> | undefined;
	const cancel = vi.fn(async () => {
		options?.onCancel?.();
	});
	const close = vi.fn(async () => undefined);
	const connection = {
		process: { exited: new Promise<void>(() => undefined), alive: true, pid: 12345 },
		generation: 1,
		agentVersion: "test",
		ignoredStdoutNoiseLines: 0,
		stderrTail: () => "",
		holdPromptWatchdog: () => () => undefined,
		initialize: async () => ({
			protocolVersion: 1,
			agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } },
		}),
		authenticate: async () => undefined,
		newSession: async () => ({
			sessionId: "sess-mem",
			modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
			models: { currentModelId: model.id, availableModels: [{ modelId: model.id, name: model.name }] },
		}),
		getSessionState: () => ({
			modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
			models: { currentModelId: model.id, availableModels: [{ modelId: model.id, name: model.name }] },
		}),
		setMode: async () => undefined,
		setModel: async () => undefined,
		cancel,
		close,
		prompt: async () => {
			for (let index = 0; index < permissionRounds; index += 1) {
				const request: RequestPermissionRequest = {
					sessionId: "sess-mem",
					toolCall: { toolCallId: `tc-${index}`, title: "mcp__pi_bridge__bash", kind: "other", rawInput: {} },
					options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
				};
				const response: RequestPermissionResponse | undefined = await handlers?.onPermission?.(request);
				if (!response || response.outcome.outcome !== "selected") {
					return { stopReason: "cancelled" as const };
				}
			}
			return { stopReason: "end_turn" as const };
		},
	} as unknown as AntigravityAcpConnection;

	const runtime = new AntigravityRuntime(
		(connOptions) => {
			handlers = connOptions.handlers;
			return connection;
		},
		"default",
		undefined,
		{ maxBindings: 2 },
	);

	return { runtime, cancel, close };
}

describe("continuation slice lifecycle and memory release", () => {
	it("invokes PiEventWriter.onFinish once on done/fail and honors unsubscribe", () => {
		const writerA = new PiEventWriter(model);
		let callsA = 0;
		writerA.onFinish(() => {
			callsA += 1;
		});
		const unsub = writerA.onFinish(() => {
			callsA += 100;
		});
		unsub();
		writerA.done("toolUse");
		writerA.done("stop");
		expect(callsA).toBe(1);

		// Already-finished writer fires immediately.
		let immediate = 0;
		writerA.onFinish(() => {
			immediate += 1;
		});
		expect(immediate).toBe(1);

		const writerB = new PiEventWriter(model);
		let callsB = 0;
		writerB.onFinish(() => {
			callsB += 1;
		});
		writerB.fail(new Error("boom"), false);
		expect(callsB).toBe(1);
	});

	it("releases finished continuation slices before turnCompletion instead of pinning every context", async () => {
		const rounds = 25;
		const { runtime, cancel } = createPermissionMockRuntime(rounds);
		const internals = runtime as unknown as {
			resolvedBindings: Set<{
				turnCompletionWaiters: Set<() => void>;
				latestContext: Context | undefined;
			}>;
			busyKeys: Map<string, number>;
		};

		try {
			const messages: Context["messages"] = [{ role: "user", content: "start", timestamp: 0 }];
			const previousControllers: AbortController[] = [];

			for (let step = 0; step <= rounds; step += 1) {
				const controller = new AbortController();
				const assistant = await drain(
					runtime.stream(
						model,
						{
							messages: [...messages],
							systemPrompt: "sys",
							tools: [{ name: "bash", description: "run", parameters: { type: "object", properties: {} } as never }],
						},
						{ sessionId: "s-mem", apiKey: MANAGED_AUTH_MARKER, signal: controller.signal },
					),
				);

				// Give the continuation microtask queue a tick to settle its finally block.
				await Promise.resolve();
				await Promise.resolve();

				if (step < rounds) {
					expect(assistant.stopReason).toBe("toolUse");
					const [binding] = [...internals.resolvedBindings];
					expect(binding).toBeDefined();
					// Finished continuation slices must immediately detach from turnCompletionWaiters,
					// drop busyKeys back to the outer prompt's single hold, and not pin latestContext
					// when there are no held-back messages.
					expect(binding!.turnCompletionWaiters.size).toBe(0);
					expect(binding!.latestContext).toBeUndefined();
					expect(internals.busyKeys.get("sid:s-mem")).toBe(1);

					// Aborting a finished continuation slice's AbortController must NOT cancel the active turn.
					if (step >= 1) {
						previousControllers.push(controller);
						controller.abort();
						expect(cancel).not.toHaveBeenCalled();
					}

					const permCall = assistant.content.find((block) => block.type === "toolCall");
					if (permCall?.type !== "toolCall") throw new Error("expected permission tool call");
					const requestId = String(permCall.arguments.requestId);
					messages.push(
						{
							role: "assistant",
							content: [permCall],
							api: model.api,
							provider: model.provider,
							model: model.id,
							usage: emptyUsage(),
							stopReason: "toolUse",
							timestamp: step + 1,
						},
						{
							role: "toolResult",
							toolCallId: permCall.id,
							toolName: PERMISSION_TOOL_NAME,
							content: [
								{
									type: "text",
									text: JSON.stringify({
										kind: PERMISSION_RESULT_KIND,
										requestId,
										optionId: "allow",
										cancelled: false,
									}),
								},
							],
							details: {
								kind: PERMISSION_RESULT_KIND,
								requestId,
								optionId: "allow",
								cancelled: false,
							},
							isError: false,
							timestamp: step + 1,
						},
					);
				} else {
					expect(assistant.stopReason).toBe("stop");
				}
			}
			expect(cancel).not.toHaveBeenCalled();
			expect(internals.busyKeys.size).toBe(0);
		} finally {
			await runtime.close();
		}
	});

	it("still aborts the active turn when the current unfinished continuation signal aborts", async () => {
		let handlers: NonNullable<AntigravityConnectionOptions["handlers"]> | undefined;
		const cancel = vi.fn(async () => undefined);
		let releasePrompt!: () => void;
		const connection = {
			process: { exited: new Promise<void>(() => undefined), alive: true, pid: 12345 },
			generation: 1,
			agentVersion: "test",
			ignoredStdoutNoiseLines: 0,
			stderrTail: () => "",
			holdPromptWatchdog: () => () => undefined,
			initialize: async () => ({
				protocolVersion: 1,
				agentCapabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: true } },
			}),
			authenticate: async () => undefined,
			newSession: async () => ({
				sessionId: "sess-abort",
				modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
				models: { currentModelId: model.id, availableModels: [{ modelId: model.id, name: model.name }] },
			}),
			getSessionState: () => ({
				modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
				models: { currentModelId: model.id, availableModels: [{ modelId: model.id, name: model.name }] },
			}),
			setMode: async () => undefined,
			setModel: async () => undefined,
			cancel,
			close: async () => undefined,
			prompt: async () => {
				await handlers?.onPermission?.({
					sessionId: "sess-abort",
					toolCall: { toolCallId: "tc-0", title: "mcp__pi_bridge__bash", kind: "other", rawInput: {} },
					options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
				});
				await new Promise<void>((resolve) => {
					releasePrompt = resolve;
				});
				return { stopReason: "cancelled" as const };
			},
		} as unknown as AntigravityAcpConnection;

		const runtime = new AntigravityRuntime(
			(connOptions) => {
				handlers = connOptions.handlers;
				return connection;
			},
			"default",
			undefined,
			{ maxBindings: 2 },
		);

		try {
			const first = await drain(
				runtime.stream(
					model,
					{ messages: [{ role: "user", content: "go", timestamp: 0 }], systemPrompt: "sys" },
					{ sessionId: "s-abort", apiKey: MANAGED_AUTH_MARKER },
				),
			);
			const permCall = first.content.find((block) => block.type === "toolCall");
			if (permCall?.type !== "toolCall") throw new Error("expected permission tool call");
			const requestId = String(permCall.arguments.requestId);

			const activeController = new AbortController();
			const secondWriter = runtime.stream(
				model,
				{
					messages: [
						{ role: "user", content: "go", timestamp: 0 },
						first,
						{
							role: "toolResult",
							toolCallId: permCall.id,
							toolName: PERMISSION_TOOL_NAME,
							content: [{ type: "text", text: "allow" }],
							details: { kind: PERMISSION_RESULT_KIND, requestId, optionId: "allow", cancelled: false },
							isError: false,
							timestamp: 1,
						},
					],
					systemPrompt: "sys",
				},
				{ sessionId: "s-abort", apiKey: MANAGED_AUTH_MARKER, signal: activeController.signal },
			);

			await vi.waitFor(() => {
				expect(releasePrompt).toBeTypeOf("function");
			});
			activeController.abort();
			expect(cancel).toHaveBeenCalledTimes(1);
			releasePrompt();
			const result = await drain(secondWriter);
			expect(result.stopReason).toBe("aborted");
		} finally {
			await runtime.close();
		}
	});
});
