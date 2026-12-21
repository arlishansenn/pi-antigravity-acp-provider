import type { Context, Model, Tool } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityRuntime, PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME } from "../src/runtime.js";
import { PI_BASH_ROUTING_INSTRUCTIONS } from "../src/stream/context.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = {
	id: "gemini-test",
	name: "Gemini Test",
	api: "antigravity-acp",
	provider: "antigravity-acp",
	baseUrl: "",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000000,
	maxTokens: 8192,
};

const bashTool: Tool = {
	name: "bash",
	description: "Run shell commands via Pi",
	parameters: Type.Object({ command: Type.String() }),
};

const echoTool: Tool = {
	name: "echo",
	description: "Echo text",
	parameters: Type.Object({ text: Type.String() }),
};

const runtimes: AntigravityRuntime[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
	while (runtimes.length > 0) await runtimes.pop()?.close();
	while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createRuntime(options?: {
	permissionMode?: "default" | "auto_edit" | "yolo";
	nativeShellMode?: "prefer_pi" | "allow";
	toolActivityMode?: "off" | "compact" | "full";
	scenario?: string;
	now?: () => number;
}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-shell-routing-"));
	tempDirs.push(dir);
	const logFile = path.join(dir, "agent.jsonl");
	fs.writeFileSync(logFile, "");
	const runtime = new AntigravityRuntime(
		(connOptions) =>
			new AntigravityAcpConnection({
				...connOptions,
				command: process.execPath,
				args: [fakeAgent, ...(options?.scenario ? [options.scenario] : [])],
				env: { ...process.env, FAKE_AGENT_LOG_FILE: logFile },
			}),
		options?.permissionMode ?? "yolo",
		undefined,
		{
			nativeShellMode: options?.nativeShellMode ?? "prefer_pi",
			toolActivityMode: options?.toolActivityMode ?? "compact",
			...(options?.now ? { now: options.now } : {}),
		},
	);
	runtimes.push(runtime);
	const readLog = () =>
		fs
			.readFileSync(logFile, "utf8")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	return { runtime, readLog };
}

function promptText(entry: Record<string, unknown>): string {
	const prompt = (entry.prompt as Array<{ type: string; text?: string; resource?: { text?: string } }> | undefined) ?? [];
	return prompt.map((block) => (block.type === "resource" ? block.resource?.text ?? "" : block.text ?? "")).join("\n");
}

describe("native shell routing (prefer Pi bash)", () => {
	it("downgrades yolo to auto_edit, injects routing guidance, rejects native execute, and auto-allows pi-bridge bash", async () => {
		const { runtime, readLog } = createRuntime({ permissionMode: "yolo", nativeShellMode: "prefer_pi" });
		const context: Context = {
			systemPrompt: "Base Pi instructions.",
			tools: [bashTool],
			messages: [{ role: "user", content: "native shell then pi_bash", timestamp: 1 }],
		};

		const slice1 = await runtime.stream(model, context, { sessionId: "s-prefer-pi", apiKey: "k" }).stream.result();
		expect(slice1.stopReason).toBe("toolUse");
		const thinking1 = slice1.content
			.filter((block) => block.type === "thinking")
			.map((block) => block.thinking)
			.join("\n");
		expect(thinking1).toContain("[Antigravity native shell blocked -> use Pi bash (pi_bash)]");

		const toolCall = slice1.content.find((block) => block.type === "toolCall");
		if (toolCall?.type !== "toolCall") throw new Error("expected pi bash toolCall");
		expect(toolCall.name).toBe("bash");
		expect(toolCall.arguments).toEqual({ command: "echo hi" });

		const continued: Context = {
			...context,
			messages: [
				...context.messages,
				slice1,
				{
					role: "toolResult",
					toolCallId: toolCall.id,
					toolName: "bash",
					content: [{ type: "text", text: "hi-from-pi-bash" }],
					isError: false,
					timestamp: 2,
				},
			],
		};
		const final = await runtime.stream(model, continued, { sessionId: "s-prefer-pi", apiKey: "k" }).stream.result();
		expect(final.stopReason).toBe("stop");
		const reply = final.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join("");
		expect(reply).toBe("native=reject-once|mcp=allow-once|out=hi-from-pi-bash");

		const snap = await runtime.snapshot();
		expect(snap.permissionMode).toBe("yolo");
		expect(snap.nativeShellMode).toBe("prefer_pi");
		expect(snap.processes).toHaveLength(1);
		expect(snap.processes[0]!.confirmedPermissionMode).toBe("auto_edit");
		expect(snap.processes[0]!.nativeExecuteRedirects).toBe(1);
		expect(snap.processes[0]!.inFlightNativeTools).toEqual([]);

		const prompts = readLog().filter((entry) => entry.method === "session/prompt");
		expect(prompts).toHaveLength(1);
		expect(prompts[0]!.mode).toBe("auto_edit");
		expect(promptText(prompts[0]!)).toContain(PI_BASH_ROUTING_INSTRUCTIONS);
	});

	it("suppresses the redirect thinking notice when toolActivityMode is off", async () => {
		const { runtime } = createRuntime({
			permissionMode: "yolo",
			nativeShellMode: "prefer_pi",
			toolActivityMode: "off",
		});
		const context: Context = {
			tools: [bashTool],
			messages: [{ role: "user", content: "native shell then pi_bash", timestamp: 1 }],
		};

		const slice1 = await runtime.stream(model, context, { sessionId: "s-off", apiKey: "k" }).stream.result();
		expect(slice1.stopReason).toBe("toolUse");
		const thinking1 = slice1.content
			.filter((block) => block.type === "thinking")
			.map((block) => block.thinking)
			.join("\n");
		expect(thinking1).not.toContain("native shell blocked");
	});

	it("keeps yolo and skips routing instructions when bash is not in Pi tools", async () => {
		const { runtime, readLog } = createRuntime({ permissionMode: "yolo", nativeShellMode: "prefer_pi" });
		const context: Context = {
			systemPrompt: "Base instructions.",
			tools: [echoTool],
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		};

		const reply = await runtime.stream(model, context, { sessionId: "s-no-bash", apiKey: "k" }).stream.result();
		expect(reply.stopReason).toBe("stop");

		const snap = await runtime.snapshot();
		expect(snap.processes[0]!.confirmedPermissionMode).toBe("yolo");

		const prompts = readLog().filter((entry) => entry.method === "session/prompt");
		expect(prompts[0]!.mode).toBe("yolo");
		expect(promptText(prompts[0]!)).not.toContain(PI_BASH_ROUTING_INSTRUCTIONS);
	});

	it("toggles idle bindings cleanly between prefer_pi (auto_edit) and allow (yolo) with instruction updates", async () => {
		const { runtime, readLog } = createRuntime({ permissionMode: "yolo", nativeShellMode: "prefer_pi" });
		const messages: Context["messages"] = [{ role: "user", content: "turn 1", timestamp: 1 }];
		const turn1 = await runtime
			.stream(model, { systemPrompt: "Base.", tools: [bashTool], messages }, { sessionId: "s-toggle", apiKey: "k" })
			.stream.result();
		expect(turn1.stopReason).toBe("stop");
		expect((await runtime.snapshot()).processes[0]!.confirmedPermissionMode).toBe("auto_edit");

		await runtime.setNativeShellMode("allow");
		expect((await runtime.snapshot()).processes[0]!.confirmedPermissionMode).toBe("yolo");

		const turn2 = await runtime
			.stream(
				model,
				{
					systemPrompt: "Base.",
					tools: [bashTool],
					messages: [...messages, turn1, { role: "user", content: "turn 2", timestamp: 2 }],
				},
				{ sessionId: "s-toggle", apiKey: "k" },
			)
			.stream.result();
		expect(turn2.stopReason).toBe("stop");

		await runtime.setNativeShellMode("prefer_pi");
		expect((await runtime.snapshot()).processes[0]!.confirmedPermissionMode).toBe("auto_edit");

		const turn3 = await runtime
			.stream(
				model,
				{
					systemPrompt: "Base.",
					tools: [bashTool],
					messages: [...messages, turn1, { role: "user", content: "turn 2", timestamp: 2 }, turn2, { role: "user", content: "turn 3", timestamp: 3 }],
				},
				{ sessionId: "s-toggle", apiKey: "k" },
			)
			.stream.result();
		expect(turn3.stopReason).toBe("stop");

		const prompts = readLog().filter((entry) => entry.method === "session/prompt");
		expect(prompts).toHaveLength(3);
		expect(prompts[0]!.mode).toBe("auto_edit");
		expect(promptText(prompts[0]!)).toContain(PI_BASH_ROUTING_INSTRUCTIONS);
		expect(prompts[1]!.mode).toBe("yolo");
		expect(promptText(prompts[1]!)).toContain("Updated Pi session instructions");
		expect(prompts[2]!.mode).toBe("auto_edit");
		expect(promptText(prompts[2]!)).toContain(PI_BASH_ROUTING_INSTRUCTIONS);
	});

	it("still blocks native execute under auto_edit while preserving interactive Pi permission broker for MCP tools", async () => {
		const { runtime } = createRuntime({ permissionMode: "auto_edit", nativeShellMode: "prefer_pi" });
		const context: Context = {
			tools: [bashTool],
			messages: [{ role: "user", content: "native shell then pi_bash", timestamp: 1 }],
		};

		// Native execute is auto-rejected, then the non-execute MCP permission request must still park on Pi's broker.
		const slice1 = await runtime.stream(model, context, { sessionId: "s-auto-edit", apiKey: "k" }).stream.result();
		expect(slice1.stopReason).toBe("toolUse");
		const permCall = slice1.content.find((block) => block.type === "toolCall");
		if (permCall?.type !== "toolCall") throw new Error("expected permission broker call");
		expect(permCall.name).toBe(PERMISSION_TOOL_NAME);

		const slice2 = await runtime
			.stream(
				model,
				{
					...context,
					messages: [
						...context.messages,
						slice1,
						{
							role: "toolResult",
							toolCallId: permCall.id,
							toolName: PERMISSION_TOOL_NAME,
							content: [{ type: "text", text: "Allowed" }],
							details: {
								kind: PERMISSION_RESULT_KIND,
								requestId: permCall.id,
								optionId: "allow-once",
								cancelled: false,
							},
							isError: false,
							timestamp: 2,
						},
					],
				},
				{ sessionId: "s-auto-edit", apiKey: "k" },
			)
			.stream.result();
		expect(slice2.stopReason).toBe("toolUse");
		const bashCall = slice2.content.find((block) => block.type === "toolCall");
		if (bashCall?.type !== "toolCall") throw new Error("expected pi bash toolCall after approval");
		expect(bashCall.name).toBe("bash");

		const final = await runtime
			.stream(
				model,
				{
					...context,
					messages: [
						...context.messages,
						slice1,
						{
							role: "toolResult",
							toolCallId: permCall.id,
							toolName: PERMISSION_TOOL_NAME,
							content: [{ type: "text", text: "Allowed" }],
							details: {
								kind: PERMISSION_RESULT_KIND,
								requestId: permCall.id,
								optionId: "allow-once",
								cancelled: false,
							},
							isError: false,
							timestamp: 2,
						},
						slice2,
						{
							role: "toolResult",
							toolCallId: bashCall.id,
							toolName: "bash",
							content: [{ type: "text", text: "ok-approved" }],
							isError: false,
							timestamp: 3,
						},
					],
				},
				{ sessionId: "s-auto-edit", apiKey: "k" },
			)
			.stream.result();
		expect(final.stopReason).toBe("stop");
		expect(final.content.filter((b) => b.type === "text").map((b) => b.text).join("")).toBe(
			"native=reject-once|mcp=allow-once|out=ok-approved",
		);
	});

	it("tracks in-flight native tools excluding bridged MCP calls and clears them when finished", async () => {
		let clock = 1_000;
		const { runtime } = createRuntime({
			permissionMode: "yolo",
			nativeShellMode: "prefer_pi",
			now: () => clock,
		});
		const context: Context = {
			tools: [bashTool],
			messages: [{ role: "user", content: "native-in-flight", timestamp: 1 }],
		};

		const slice1 = await runtime.stream(model, context, { sessionId: "s-inflight", apiKey: "k" }).stream.result();
		expect(slice1.stopReason).toBe("toolUse");
		const bashCall = slice1.content.find((block) => block.type === "toolCall");
		if (bashCall?.type !== "toolCall") throw new Error("expected bash call");

		clock = 2_500;
		const midSnapshot = await runtime.snapshot();
		expect(midSnapshot.processes[0]!.inFlightNativeTools).toEqual([
			{ id: "native-1", title: "run_command: npm run dev", kind: "execute", elapsedMs: 1_500 },
		]);

		const final = await runtime
			.stream(
				model,
				{
					...context,
					messages: [
						...context.messages,
						slice1,
						{
							role: "toolResult",
							toolCallId: bashCall.id,
							toolName: "bash",
							content: [{ type: "text", text: "probed" }],
							isError: false,
							timestamp: 2,
						},
					],
				},
				{ sessionId: "s-inflight", apiKey: "k" },
			)
			.stream.result();
		expect(final.stopReason).toBe("stop");
		expect(final.content.filter((b) => b.type === "text").map((b) => b.text).join("")).toBe("done:probed");

		const endSnapshot = await runtime.snapshot();
		expect(endSnapshot.processes[0]!.inFlightNativeTools).toEqual([]);
	});
});
