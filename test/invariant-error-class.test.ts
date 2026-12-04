import { isRetryableAssistantError, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityAcpError } from "../src/acp/errors.js";
import { classifyFailure, FAILURE_CLASSES } from "../src/acp/failure-classes.js";
import { AntigravityRuntime } from "../src/runtime.js";
import { PiEventWriter } from "../src/stream/pi-events.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model: Model<"antigravity-acp"> = { id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 8192 };

const transientSamples: Record<string, string> = {
	"capacity-exhausted": "Internal error: No capacity available for model gemini-test on the server",
	"ccpa-read-timeout": "Internal error: Socket operation failed to CCPA API: The read operation timed out",
	"ccpa-connection-reset": "Internal error: Socket operation failed to CCPA API: [Errno 54] Connection reset by peer",
	"ccpa-remote-closed": "Internal error: Socket operation failed to CCPA API: Remote end closed connection without response",
	"ccpa-tls-eof": "Internal error: Network connection failed to CCPA API: EOF occurred in violation of protocol (_ssl.c:1105)",
	"oauth-unreachable": "Internal error: HTTPSConnectionPool(host='oauth2.googleapis.com', port=443): Max retries exceeded",
};
const retryableTransportClasses = FAILURE_CLASSES.filter((failure) => failure.piRetryable && failure.layer !== "user");

let root: string;
const runtimes: AntigravityRuntime[] = [];
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "invariant-error-class-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", root);
});
afterEach(async () => {
	await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

function diagnosticLogs(): string[] {
	const directory = path.join(root, "antigravity-acp-provider", "errors");
	return fs.existsSync(directory) ? fs.readdirSync(directory).map((name) => fs.readFileSync(path.join(directory, name), "utf8")) : [];
}

function unwrappedFinal(sample: string): AssistantMessage {
	const writer = new PiEventWriter(model);
	writer.fail(new AntigravityAcpError("model", `Antigravity model service temporarily unavailable (HTTP 502): ${sample}; agy retried 3 times, next retry in 6s, without a reply.`));
	return writer.message;
}

async function wrappedFinal(sample: string): Promise<AssistantMessage> {
	const runtime = new AntigravityRuntime((options) => new AntigravityAcpConnection({
		...options, command: process.execPath, args: [fakeAgent],
	}), "yolo");
	runtimes.push(runtime);
	const writer = runtime.stream(model, { messages: [{ role: "user", content: `rpc-error ${sample}`, timestamp: 1 }] }, { sessionId: "rpc-error", apiKey: "test-key" });
	for await (const _event of writer.stream) void _event;
	return writer.message;
}

describe("error classification invariant: a -32603 carrying a retryable upstream failure is handled like its unwrapped form", () => {
	it("covers every retryable transport class in the table", () => {
		expect(new Set(Object.keys(transientSamples))).toEqual(new Set(retryableTransportClasses.map((failure) => failure.id)));
	});

	it.each(Object.entries(transientSamples))("%s: the connection types the wrapped error like the stderr-derived failure", async (id, sample) => {
		expect(classifyFailure(sample)?.id).toBe(id);
		const connection = new AntigravityAcpConnection({ cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent] });
		try {
			const session = await connection.newSession(process.cwd());
			const error = await connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: `rpc-error ${sample}` }] })
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(AntigravityAcpError);
			expect((error as AntigravityAcpError).code).toBe("model");
			expect(classifyFailure((error as AntigravityAcpError).message)?.id).toBe(id);
		} finally {
			await connection.close();
		}
	});

	it.each(Object.entries(transientSamples))("%s: the final Pi message is retryable and gateway-logged in both forms", async (id, sample) => {
		const unwrapped = unwrappedFinal(sample);
		expect(isRetryableAssistantError(unwrapped)).toBe(true);
		const unwrappedLogs = diagnosticLogs().length;
		expect(unwrappedLogs).toBe(1);

		const wrapped = await wrappedFinal(sample);
		expect(wrapped.stopReason).toBe("error");
		expect(isRetryableAssistantError(wrapped)).toBe(true);
		const logs = diagnosticLogs();
		expect(logs).toHaveLength(unwrappedLogs + 1);
		expect(logs.some((log) => log.includes("-32603") && classifyFailure(log)?.id === id)).toBe(true);
	});
});
