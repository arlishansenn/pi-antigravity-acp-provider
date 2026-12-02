import { isRetryableAssistantError, type Api, type Model } from "@earendil-works/pi-ai";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { AntigravityAcpError } from "../src/acp/errors.js";
import { PiEventWriter } from "../src/stream/pi-events.js";

const model: Model<Api> = {
	id: "test",
	name: "Test",
	api: "antigravity-acp",
	provider: "antigravity-acp",
	baseUrl: "",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000,
	maxTokens: 100,
};

describe("PiEventWriter", () => {
	it("balances blocks when switching thought and text", async () => {
		const writer = new PiEventWriter(model);
		writer.thinking("think");
		writer.text("answer");
		writer.done("stop");
		const events = [];
		for await (const event of writer.stream) events.push(event);
		expect(events.map((event) => event.type)).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_end",
			"done",
		]);
	});

	it("never inlines gateway diagnostics when log storage is unavailable", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-error-"));
		try {
			const blocked = path.join(root, "file");
			fs.writeFileSync(blocked, "");
			vi.stubEnv("PI_CODING_AGENT_DIR", blocked);
			const writer = new PiEventWriter(model);
			writer.fail(new AntigravityAcpError("model", "Antigravity model service temporarily unavailable (HTTP 502): PRIVATE_DETAIL"));
			expect(writer.message.errorMessage).toBe("Gateway service unavailable (HTTP 502); could not write diagnostic log.");
		} finally {
			vi.unstubAllEnvs();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps a short retryable capacity hint and writes the 503 diagnostics to a private file", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "capacity-error-"));
		try {
			vi.stubEnv("PI_CODING_AGENT_DIR", root);
			const writer = new PiEventWriter(model);
			const detail = "Antigravity model service temporarily unavailable (HTTP 503): No capacity available for model.\n" +
				"upstream diagnostic ".repeat(120) + "\naccess_token=ya29.fake-secret-access-token";
			writer.fail(new AntigravityAcpError("model", detail));
			const summary = writer.message.errorMessage!;
			expect(summary.length).toBeLessThan(400);
			expect(summary).toContain("/model");
			expect(summary).not.toContain("upstream diagnostic");
			expect(isRetryableAssistantError(writer.message)).toBe(true);
			const log = fileURLToPath(summary.split("\n").at(-1)!);
			const diagnostics = fs.readFileSync(log, "utf8");
			expect(diagnostics).toContain("upstream diagnostic");
			expect(diagnostics).toContain("access_token=<redacted>");
			expect(diagnostics).not.toContain("ya29.fake-secret-access-token");
			if (process.platform !== "win32") expect(fs.statSync(log).mode & 0o777).toBe(0o600);
		} finally {
			vi.unstubAllEnvs();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("leaves an unrelated 503 unchanged", () => {
		const writer = new PiEventWriter(model);
		const detail = "Antigravity model service temporarily unavailable (HTTP 503): maintenance";
		writer.fail(new AntigravityAcpError("model", detail));
		expect(writer.message.errorMessage).toBe(detail);
	});

	it("emits a valid empty response", async () => {
		const writer = new PiEventWriter(model);
		writer.done("stop");
		const events = [];
		for await (const event of writer.stream) events.push(event);
		expect(events.map((event) => event.type)).toEqual(["start", "text_start", "text_end", "done"]);
	});

	it("emits a complete synthetic tool call", async () => {
		const writer = new PiEventWriter(model);
		writer.toolCall("call-1", "permission", { requestId: "one" });
		writer.done("toolUse");
		const events = [];
		for await (const event of writer.stream) events.push(event);
		expect(events.map((event) => event.type)).toEqual([
			"start",
			"toolcall_start",
			"toolcall_delta",
			"toolcall_end",
			"done",
		]);
		expect(writer.message.stopReason).toBe("toolUse");
	});

	it("preserves nested JSON tool arguments", () => {
		const writer = new PiEventWriter(model);
		const args = { nested: [null, true, 4, { text: "value" }] };
		writer.toolCall("call-json", "echo", args);
		expect(writer.message.content[0]).toMatchObject({ arguments: args });
	});

	it.each([undefined, NaN, Infinity, 1n, () => true, new Date()])("rejects non-JSON tool input: %s", (value) => {
		const writer = new PiEventWriter(model);
		expect(() => writer.toolCall("call-invalid", "echo", { value })).toThrow("valid JSON object");
		expect(writer.message.content).toHaveLength(0);
	});

	it("rejects cyclic tool input without overflowing the stack", () => {
		const args: Record<string, unknown> = {};
		args.self = args;
		expect(() => new PiEventWriter(model).toolCall("call-cycle", "echo", args)).toThrow("valid JSON object");
	});

	it("terminates errors once", async () => {
		const writer = new PiEventWriter(model);
		writer.fail(new Error("failed"));
		writer.done("stop");
		const events = [];
		for await (const event of writer.stream) events.push(event);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ type: "error", reason: "error" });
	});
});

describe("mapSessionUpdate tool activity", () => {
	it("normalizes multiline tool_call titles into single-line compactText and marks updates", async () => {
		const { mapSessionUpdate } = await import("../src/acp/events.js");
		const start = mapSessionUpdate({
			sessionId: "s1",
			update: {
				sessionUpdate: "tool_call",
				toolCallId: "tc-1",
				title: "Run\n  npm\ttest",
				kind: "execute",
				status: "in_progress",
			},
		});
		expect(start).toEqual([
			{
				type: "tool",
				isUpdate: false,
				text: "\n[Antigravity tool: Run\n  npm\ttest — in_progress]\n",
				compactText: "\n[Antigravity tool: Run npm test — in_progress]\n",
			},
		]);

		const update = mapSessionUpdate({
			sessionId: "s1",
			update: {
				sessionUpdate: "tool_call_update",
				toolCallId: "tc-1",
				status: "completed",
				content: [{ type: "content", content: { type: "text", text: "huge output" } }],
			},
		});
		expect(update[0]).toMatchObject({
			type: "tool",
			isUpdate: true,
		});
		if (update[0]?.type === "tool") {
			expect(update[0].text).toContain("huge output");
			expect(update[0].compactText).toBe("\n[Antigravity tool update: tc-1 — completed]\n");
		}
	});
});
