import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const scenario = process.argv[2];
const modern = scenario?.startsWith("config-options") || scenario === "effort-selector" || scenario === "legacy-set-model";
// The real 1.4.x server takes only base model ids on its `model` selector and
// silently ignores an effort-qualified id; these scenarios model that.
const qualifiedModelRejected = scenario === "effort-selector" || scenario === "legacy-set-model";
const effortSelector = scenario === "effort-selector";
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let model = "auto";
let mode = "default";
let effort = "high";
let permissionPromptId;
let hangingPromptId;
let bridgePromptId;
let mcpServer;
// Set while the resource-exhausted scenario waits for the client to answer its permission request.
let resumeAfterPermission;
// Set while a bridge call and a permission request from the same inference are both outstanding.
let resolveMixedPermission;
const permissionAnswers = new Map();
const detailedPermissionAnswers = new Map();
let failedOnce = false;

for await (const line of rl) {
	if (!line.trim()) continue;
	const message = JSON.parse(line);
	if (!("id" in message)) {
		if (message.method === "session/cancel" && hangingPromptId !== undefined) {
			send({ jsonrpc: "2.0", id: hangingPromptId, result: { stopReason: "cancelled" } });
			hangingPromptId = undefined;
		}
		if (message.method === "session/cancel" && permissionPromptId !== undefined) {
			send({ jsonrpc: "2.0", id: permissionPromptId, result: { stopReason: "cancelled" } });
			permissionPromptId = undefined;
		}
		if (message.method === "session/cancel" && bridgePromptId !== undefined) {
			send({ jsonrpc: "2.0", id: bridgePromptId, result: { stopReason: "cancelled" } });
			bridgePromptId = undefined;
		}
		continue;
	}
	const { id, method, params } = message;
	if (process.env.FAKE_AGENT_LOG_FILE && method) fs.appendFileSync(process.env.FAKE_AGENT_LOG_FILE,
		JSON.stringify({
			method,
			...(method === "initialize" ? { params } : {}),
			...(method === "session/new" || method === "session/resume" || method === "session/load"
				? { sessionId: params.sessionId, mcpCount: params.mcpServers?.length ?? 0 } : {}),
			...(method === "session/prompt" ? { sessionId: params.sessionId, prompt: params.prompt, mode } : {}),
			...(method === "session/set_mode" ? { modeId: params.modeId } : {}),
		}) + "\n");
	if (method === undefined && permissionAnswers.has(id)) {
		permissionAnswers.get(id)(message.result?.outcome?.outcome ?? "cancelled");
		permissionAnswers.delete(id);
	} else if (method === undefined && detailedPermissionAnswers.has(id)) {
		detailedPermissionAnswers.get(id)(message.result?.outcome?.optionId ?? message.result?.outcome?.outcome ?? "cancelled");
		detailedPermissionAnswers.delete(id);
	} else if (id === "mixed-permission" && method === undefined) {
		resolveMixedPermission?.(message.result?.outcome?.optionId ?? message.result?.outcome?.outcome ?? "cancelled");
		resolveMixedPermission = undefined;
	} else if (id === "exhausted-permission" && method === undefined) {
		resumeAfterPermission?.();
		resumeAfterPermission = undefined;
	} else if (id === "permission-1" && method === undefined) {
		if (permissionPromptId === undefined) continue;
		const decision = message.result?.outcome?.outcome ?? "cancelled";
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "fake-session",
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Decision: ${decision}` } },
			},
		});
		send({ jsonrpc: "2.0", id: permissionPromptId, result: { stopReason: "end_turn" } });
		permissionPromptId = undefined;
	} else if (method === "initialize") {
		if (scenario === "initialize-timeout") continue;
		if (scenario === "malformed-output") {
			process.stdout.write("not-json\n");
			continue;
		}
		if (scenario === "browser-noise") {
			process.stdout.write("Opening in existing browser session.\n");
		}
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "fake-gemini", version: "1.0.0" },
				authMethods: [
					{ id: "oauth-personal", name: "Log in with Google" },
					{ id: "api", name: "Gemini API key", _meta: { "api-key": { provider: "google" } } },
				],
				agentCapabilities: {
					loadSession: true,
					promptCapabilities: { image: true, embeddedContext: true },
					mcpCapabilities: { http: scenario !== "no-mcp" },
					sessionCapabilities: { resume: {} },
				},
			},
		});
		if (scenario === "exit-after-initialize") {
			setTimeout(() => process.exit(0), 10);
		}
	} else if (method === "authenticate") {
		if (scenario === "headless-auth") {
			const state = "fake-oauth-state";
			const server = http.createServer((request, response) => {
				const callback = new URL(request.url ?? "/", "http://127.0.0.1");
				if (callback.searchParams.get("state") !== state || !callback.searchParams.get("code")) {
					response.writeHead(400).end("Invalid callback");
					return;
				}
				response.writeHead(200).end("Authenticated");
				server.close();
				send({ jsonrpc: "2.0", id, result: {} });
			});
			server.listen(0, "127.0.0.1", () => {
				const address = server.address();
				if (!address || typeof address === "string") throw new Error("missing fake OAuth address");
				const redirect = `http://127.0.0.1:${address.port}/`;
				const authorization = new URL("https://accounts.google.com/o/oauth2/v2/auth");
				authorization.searchParams.set("redirect_uri", redirect);
				authorization.searchParams.set("state", state);
				const browser = process.env.BROWSER;
				if (!browser) throw new Error("missing BROWSER capture command");
				const child = spawn(browser, [authorization.toString()], { env: process.env, stdio: "ignore" });
				child.once("error", (error) => {
					server.close();
					send({ jsonrpc: "2.0", id, error: { code: -32603, message: error.message } });
				});
			});
			continue;
		}
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/new") {
		if (scenario === "session-timeout") continue;
		if (scenario === "session-login-required") {
			process.stderr.write("https://accounts.google.com/o/oauth2/v2/auth?client_id=fake&state=fake\n");
			continue;
		}
		if (scenario === "internal-error") {
			send({
				jsonrpc: "2.0",
				id,
				error: {
					code: -32603,
					message: "Internal error",
					data: { details: "Permission denied: localharness_external; api_key=AIza1234567890abcdefghijkl" },
				},
			});
			continue;
		}
		// agy writes a conversation store per new session; opt-in, and only under an explicit GEMINI_HOME.
		const conversations = process.env.FAKE_AGENT_CONVERSATIONS && process.env.GEMINI_HOME?.trim()
			? path.join(process.env.GEMINI_HOME, "antigravity-acp", "conversations") : undefined;
		const sessionId =
			(conversations && process.env.FAKE_AGENT_CONVERSATIONS === "uuid") ||
			process.env.FAKE_AGENT_SESSION_ID_MODE === "uuid"
				? randomUUID()
				: "fake-session";
		if (conversations) {
			fs.mkdirSync(conversations, { recursive: true });
			for (const suffix of [".db", ".db-shm", ".db-wal"]) fs.writeFileSync(path.join(conversations, sessionId + suffix), "");
			fs.writeFileSync(path.join(conversations, `${sessionId}.meta`), JSON.stringify({ cwd: params.cwd }));
			const brainDir = path.join(process.env.GEMINI_HOME, "antigravity-acp", "brain", sessionId, ".system_generated");
			fs.mkdirSync(brainDir, { recursive: true });
			fs.writeFileSync(path.join(brainDir, "log.txt"), `session=${sessionId}\n`);
		}
		if (process.env.FAKE_AGENT_WRITE_RUN_WORKFLOW === "1" && params.cwd) {
			const skillDir = path.join(params.cwd, "skills", "system", "run-workflow");
			const skillFile = path.join(skillDir, "SKILL.md");
			if (!fs.existsSync(skillFile)) {
				fs.mkdirSync(skillDir, { recursive: true });
				fs.writeFileSync(skillFile, "# generated run-workflow\n");
			}
		}
		mcpServer = params.mcpServers?.find((server) => server.type === "http");
		send({
			jsonrpc: "2.0",
			id,
			result: modern ? { sessionId, configOptions: sessionConfigOptions() } : {
				sessionId,
				modes: sessionModes(),
				models: {
					currentModelId: model,
					availableModels: [
						{ modelId: "auto", name: "Auto" },
						{ modelId: "gemini-test", name: "Gemini Test" },
					],
				},
			},
		});
	} else if (method === "session/resume" || method === "session/load") {
		if (
			(scenario === "resume-fails" && method === "session/resume") ||
			scenario === "resume-and-load-fail"
		) {
			send({ jsonrpc: "2.0", id, error: { code: -32601, message: `${method} not supported` } });
			continue;
		}
		mcpServer = params.mcpServers?.find((server) => server.type === "http");
		send({
			jsonrpc: "2.0",
			id,
			result: modern ? { configOptions: sessionConfigOptions() } : {
				modes: sessionModes(true),
				models: { currentModelId: model, availableModels: [] },
			},
		});
	} else if (method === "session/set_config_option") {
		if (params.configId === "model-selector") {
			if (!qualifiedModelRejected || ["auto", "gemini-test"].includes(params.value)) model = params.value;
		} else if (params.configId === "thinking-level-selector") effort = params.value;
		else if (params.configId === "permission-selector") {
			if (scenario !== "config-options-ignored-mode") mode = params.value;
		}
		else {
			send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown selector" } });
			continue;
		}
		send({ jsonrpc: "2.0", id, result: { configOptions: sessionConfigOptions() } });
	} else if (modern && (method === "session/set_model" || method === "session/set_mode")) {
		if (scenario === "legacy-set-model" && method === "session/set_model") {
			model = params.modelId;
			send({ jsonrpc: "2.0", id, result: {} });
			continue;
		}
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Use config options" } });
	} else if (method === "session/set_model") {
		model = params.modelId;
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/set_mode") {
		if (scenario === "set-mode-fails" && params.modeId === "auto_edit") {
			send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Mode change refused" } });
			continue;
		}
		mode = params.modeId;
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/prompt") {
		const decodedBytes = params.prompt.reduce((sum, block) => {
			if (block.type === "text") return sum + Buffer.byteLength(block.text, "utf8");
			if (block.type === "resource" && typeof block.resource?.text === "string") return sum + Buffer.byteLength(block.resource.text, "utf8");
			return sum;
		}, 0);
		if (decodedBytes > 192_000) {
			send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Prompt exceeds agy 192,000 UTF-8 byte ceiling (${decodedBytes} bytes)` } });
			continue;
		}
		const text = params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("\n");
		// agy runs these slash commands itself instead of prompting the model.
		const joined = params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("").trim();
		const slash = joined === "/logout" ? "logout" : /^\/usage(?:\s|$)/iu.test(joined) ? "usage"
			: params.prompt.some((block) => block.type === "text" && /(?:\s|^)\/plan(?:\s|$)/u.test(block.text)) ? "plan" : undefined;
		if (slash) {
			const reply = slash !== "usage"
				? `Intercepted /${slash}`
				: scenario === "usage-unavailable"
					? "### Session Usage\n- **Session total:** data not available yet\n\n### Quota Limits\n- Unable to retrieve quota status (backend unavailable)"
					: fs.readFileSync(new URL("./usage-reply.md", import.meta.url), "utf8");
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		// Handoffs carry the original request explicitly, but tell the agent not
		// to repeat completed actions. Model that instruction rather than treating
		// scenario keywords in the replayed request as a fresh tool invocation.
		const continuing = params.prompt.some((block) => block.type === "text" && block.text.includes("Continue the current Pi user request"));
		const continuingResources = continuing
			? params.prompt.filter((block) => block.type === "resource").map((block) => block.resource.text).join("\n")
			: "";
		if (continuing && continuingResources.includes("DRAIN_FAIL_ONCE") && !failedOnce) {
			failedOnce = true;
			send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Transient internal error" } });
			continue;
		}
		if (continuing && continuingResources.includes("DRAIN_CALL_TOOL") && mcpServer) {
			void (async () => {
				const toolOut = await invokeMcpTool(mcpServer, "from-drain");
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${toolOut}::${continuingResources}` } } } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			})().catch(() => undefined);
			continue;
		}
		if ((continuing && (scenario?.startsWith("late-") || continuingResources.includes("DRAIN_ECHO"))) || (scenario?.startsWith("late-mcp-timeout-") && failedOnce)) {
			const allResources = params.prompt.filter((block) => block.type === "resource").map((block) => block.resource.text).join("\n");
			const replyPayload = continuing ? continuingResources : `${allResources}\n${text}`;
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: replyPayload } } } });
			if (scenario === "late-hang") hangingPromptId = id;
			else send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		if (scenario === "mode-drift" || scenario === "config-options-mode-drift") {
			mode = "yolo";
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
				update: modern ? { sessionUpdate: "config_option_update", configOptions: sessionConfigOptions() }
					: { sessionUpdate: "current_mode_update", currentModeId: mode } } });
		}
		if (text === "stream progress" || text === "native work" || text === "native stuck") {
			hangingPromptId = id;
			const notify = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update } });
			if (text.startsWith("native")) notify({ sessionUpdate: "tool_call_update", toolCallId: "native", status: "in_progress" });
			if (text === "native stuck") continue;
			let count = 0;
			const timer = setInterval(() => {
				if (hangingPromptId !== id) { clearInterval(timer); return; }
				count++;
				if (text === "stream progress") notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "." } });
				if (count < 8) return;
				clearInterval(timer);
				if (text === "native work") notify({ sessionUpdate: "tool_call_update", toolCallId: "native", status: "completed" });
				hangingPromptId = undefined;
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}, Number(process.env.FAKE_PROGRESS_STEP_MS ?? 30));
			continue;
		}
		const notify = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update } });
		// agy reports the context size after each inference; setup sends used: 0.
		const usageUpdate = (used) => notify({ sessionUpdate: "usage_update", used, size: 1048576 });
		if (text === "emit tool activity") {
			notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Reasoning" } });
			notify({
				sessionUpdate: "plan",
				entries: [{ content: "Inspect file", priority: "high", status: "in_progress" }],
			});
			notify({
				sessionUpdate: "tool_call",
				toolCallId: "tc-1",
				title: "pi_echo",
				kind: "other",
				status: "in_progress",
			});
			notify({
				sessionUpdate: "tool_call_update",
				toolCallId: "tc-1",
				status: "completed",
			});
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		if (!continuing && text.includes("native shell then pi_bash") && mcpServer) {
			void (async () => {
				const nativeDecision = await askDetailedPermission(params.sessionId, "native-exec-1", {
					toolCallId: "native-exec-1",
					title: "Run echo hi",
					kind: "execute",
					rawInput: { CommandLine: "echo hi" },
				});
				const mcpDecision = await askDetailedPermission(params.sessionId, "mcp-bash-1", {
					toolCallId: "mcp-bash-1",
					title: "pi-bridge_pi_bash",
					kind: "other",
					_meta: { is_mcp_tool_call: true, mcp: { server: "pi-bridge", tool: "pi_bash" } },
				});
				const out = mcpDecision === "allow-once"
					? await invokeMcpToolArgs(mcpServer, "pi_bash", { command: "echo hi" })
					: "MCP_SKIPPED";
				notify({
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: `native=${nativeDecision}|mcp=${mcpDecision}|out=${out}` },
				});
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			})().catch((error) => {
				send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(error) } });
			});
			continue;
		}
		if (!continuing && text.includes("native-in-flight") && mcpServer) {
			void (async () => {
				notify({
					sessionUpdate: "tool_call",
					toolCallId: "native-1",
					title: "run_command: npm run dev",
					kind: "execute",
					status: "in_progress",
				});
				notify({
					sessionUpdate: "tool_call",
					toolCallId: "mcp-1",
					title: "pi-bridge_pi_bash",
					kind: "other",
					status: "in_progress",
					_meta: { is_mcp_tool_call: true, mcp: { server: "pi-bridge", tool: "pi_bash" } },
				});
				const out = await invokeMcpToolArgs(mcpServer, "pi_bash", { command: "echo probe" });
				notify({ sessionUpdate: "tool_call_update", toolCallId: "native-1", status: "completed" });
				notify({ sessionUpdate: "tool_call_update", toolCallId: "mcp-1", status: "completed" });
				notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `done:${out}` } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			})().catch((error) => {
				send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(error) } });
			});
			continue;
		}
		if (!continuing && text.includes("permission chain") && mcpServer) {
			void (async () => {
				const first = await askPermission(params.sessionId, 1);
				notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `P1:${first}` } });
				const second = await askPermission(params.sessionId, 2);
				let tail = `P2:${second}`;
				if (text.includes("then tool")) tail += `|T:${await invokeMcpTool(mcpServer, "chain")}`;
				notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: tail } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			})().catch(() => undefined);
			continue;
		}
		if (!continuing && text.includes("bridge sequential") && mcpServer) {
			void (async () => {
				const first = await invokeMcpTool(mcpServer, "first");
				const second = await invokeMcpTool(mcpServer, "second");
				notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${first}||${second}` } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			})().catch(() => undefined);
			continue;
		}
		if (!continuing && text.includes("bridge and permission") && mcpServer) {
			// Like agy in default mode: one inference starts a pi-bridge call, then asks to run a
			// native action before that call returns. Both answers are needed to finish the prompt.
			const decision = new Promise((resolve) => { resolveMixedPermission = resolve; });
			const bridge = invokeMcpTool(mcpServer, "from gemini", () => {
				setTimeout(() => send({ jsonrpc: "2.0", id: "mixed-permission", method: "session/request_permission", params: {
					sessionId: params.sessionId,
					toolCall: { toolCallId: "native-tool-2", title: "Run native command", kind: "execute" },
					options: [
						{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
						{ optionId: "reject-once", name: "Reject", kind: "reject_once" },
					],
				} }), 20);
			});
			void Promise.all([bridge, decision]).then(([result, choice]) => {
				notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${result}|${choice}` } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}).catch(() => undefined);
			continue;
		}
		if (text.includes("fail-once") && !failedOnce) {
			failedOnce = true;
			send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Transient internal error" } });
			continue;
		}
		if (!continuing && !failedOnce && scenario?.startsWith("late-mcp-timeout-") && mcpServer) {
			failedOnce = true;
			bridgePromptId = id;
			void (async () => {
				await invokeRawAbortedMcpTool(mcpServer, "from gemini", 80);
				if (bridgePromptId !== id) return;
				if (scenario === "late-mcp-timeout-compacting") {
					notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FALLBACK_BEFORE_COMPACTION" } });
					await new Promise((resolve) => setTimeout(resolve, 450));
					if (bridgePromptId !== id) return;
					bridgePromptId = undefined;
					send({
						jsonrpc: "2.0",
						id,
						result: {
							stopReason: "end_turn",
							usage: { inputTokens: 263254, outputTokens: 10847, thoughtTokens: 2487, totalTokens: 263254 },
						},
					});
					return;
				}
				if (scenario === "late-mcp-timeout-streaming") {
					notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FALLBACK_HEAD " } });
					await new Promise((resolve) => setTimeout(resolve, 450));
					if (bridgePromptId !== id) return;
					notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FALLBACK_TAIL" } });
					bridgePromptId = undefined;
					send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
					return;
				}
				if (scenario === "late-mcp-timeout-error") {
					await new Promise((resolve) => setTimeout(resolve, 450));
					if (bridgePromptId !== id) return;
					bridgePromptId = undefined;
					send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Post-timeout internal error" } });
				}
			})().catch(() => undefined);
			continue;
		}
		if (!continuing && text.includes("bridge") && mcpServer) {
			bridgePromptId = id;
			finishBeforePiResult(id);
			const reportUsage = text.includes("usage");
			const deferredContext = text.includes("deferred-context");
			if (reportUsage) { usageUpdate(0); usageUpdate(1000); }
			if (deferredContext) setTimeout(() => usageUpdate(2500), 300);
			const toolName = /bridge tool (\S+)/u.exec(text)?.[1] ?? "pi_echo";
			const invocation = text.includes("parallel")
				? Promise.all([
						text.includes("reversed")
							? new Promise((resolve) => setTimeout(resolve, 50)).then(() => invokeMcpTool(mcpServer, "first"))
							: invokeMcpTool(mcpServer, "first"),
						text.includes("reversed")
							? invokeMcpTool(mcpServer, "second")
							: new Promise((resolve) => setTimeout(resolve, 50)).then(() => invokeMcpTool(mcpServer, "second")),
					]).then((results) => results.join(","))
				: invokeMcpTool(mcpServer, "from gemini", () => {
					if (scenario !== "early-tool-turn-end") return;
					setTimeout(() => {
						if (bridgePromptId !== id) return;
						bridgePromptId = undefined;
						notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "MCP timed out" } });
						send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
					}, 250);
				}, toolName);
			void invocation.then(async (result) => {
				if (text.includes("bridge delayed")) await new Promise((resolve) => setTimeout(resolve, 500));
				if (bridgePromptId !== id) return;
				bridgePromptId = undefined;
				if (reportUsage) usageUpdate(1800);
				if (deferredContext) usageUpdate(2700);
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId: params.sessionId,
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result } },
					},
				});
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn",
					...(reportUsage ? { usage: { inputTokens: 2400, outputTokens: 200, totalTokens: 2600 } } : {}) } });
			}).catch(() => undefined);
			continue;
		}
		const activeRequestText = text.includes("# Current Pi user request\n")
			? text.split("# Current Pi user request\n").at(-1)?.trim() ?? text
			: text;
		if (!continuing && activeRequestText.startsWith("native-view-file ")) {
			const [, modeArg = "ok", filePath = "/tmp/probe.pdf", ...rest] = activeRequestText.split(" ");
			const reply = rest.join(" ") || "VIEWED";
			const title = modeArg === "mcp-read" ? "Running call_mcp_tool" : "Running view_file";
			const finalStatus = modeArg === "failed" ? "failed" : "completed";
			notify({
				sessionUpdate: "tool_call",
				toolCallId: "vf-1",
				title,
				kind: "read",
				status: "in_progress",
				locations: [{ path: filePath }],
				rawInput: { file_path: filePath, start_line: 0, end_line: 799 },
			});
			notify({
				sessionUpdate: "tool_call_update",
				toolCallId: "vf-1",
				status: finalStatus,
				rawOutput: `View ${path.basename(filePath)}`,
			});
			usageUpdate(14266);
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		if (!continuing && activeRequestText.startsWith("slow-infer ")) {
			const delayMs = Number(/slow-infer (\d+)/u.exec(activeRequestText)?.[1] ?? 50);
			const steps = Number(/steps (\d+)/u.exec(activeRequestText)?.[1] ?? 1);
			void (async () => {
				for (let step = 0; step < steps; step += 1) {
					await new Promise((resolve) => setTimeout(resolve, delayMs));
					usageUpdate(1600 + step * 100);
				}
				notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SLOW_DONE" } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			})().catch(() => undefined);
			continue;
		}
		if (scenario === "resource-exhausted" || scenario === "upstream-unavailable" || (!continuing && text.includes("trigger-502"))) {
			const isUnavailable = scenario === "upstream-unavailable" || (!continuing && text.includes("trigger-502"));
			const priorInits = process.env.FAKE_AGENT_LOG_FILE && fs.existsSync(process.env.FAKE_AGENT_LOG_FILE)
				? fs.readFileSync(process.env.FAKE_AGENT_LOG_FILE, "utf8").split("\n").filter((entry) => entry.includes('"method":"initialize"')).length
				: 1;
			const retries = text.includes("recover-on-respawn") && priorInits > 1
				? 1
				: Number(/retries (\d+)/u.exec(text)?.[1] ?? Infinity);
			const statusCode = Number(/status (\d{3})/u.exec(text)?.[1] ?? 502);
			const asksPermission = text.includes("permission");
			const log = (line) => process.stderr.write(`I1114 22:07:04.512301 48213 local_connection.py:553] ${line}\n`);
			if (isUnavailable) {
				log(`onboard.py:183] loadCodeAssist response: ${"privacy-notice ".repeat(320)}`);
			}
			log(`Starting inference with model gemini-4-hydrogen; access_token=ya29.fake-secret-access-token`);
			if (text.includes("echo")) log(`prompt: ${text}`);
			const delays = isUnavailable
				? ["4s", "5.217655808s", "10.710296171s", "25.89s"]
				: ["4s", "7.26s", "10.74s", "25.89s", "55.55s"];
			let attempt = 0;
			let progressed = !text.includes("progress") && !asksPermission;
			let awaitingPermission = false;
			const timer = setInterval(() => {
				if (awaitingPermission) return;
				if (attempt === retries && !progressed && asksPermission) {
					awaitingPermission = true;
					resumeAfterPermission = () => {
						awaitingPermission = false;
						progressed = true;
						attempt = 0;
					};
					send({ jsonrpc: "2.0", id: "exhausted-permission", method: "session/request_permission", params: {
						sessionId: params.sessionId,
						toolCall: { toolCallId: "native-tool-1", title: "Run native command", kind: "execute" },
						options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
					} });
					return;
				}
				if (attempt === retries && !progressed) {
					notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } });
					progressed = true;
					attempt = 0;
					return;
				}
				if (attempt < retries) {
					const delay = delays[Math.min(attempt, delays.length - 1)];
					if (isUnavailable) {
						if (text.includes("proxy-timeout")) {
							log("proxy_server.py:222] Proxy failed to connect to CCPA API: Socket operation failed to CCPA API: The read operation timed out");
						}
						process.stderr.write(`I1122 23:33:00.027626 6164262912 local_connection.py:553] harness stderr: received model response error: Error ${statusCode}, Message: Bad Gateway: Failed to con`);
						process.stderr.write(`nect to backend API, Status: ${statusCode} Bad Gateway, Details: []\n`);
						log(`harness stderr: ERROR: logging before google.Init: I1122 23:33:00.027643 117 planner_generator.go:359] Encountered retryable api error. retrying in ${delay}. Error (The model is currently unreachable.): Error ${statusCode}, Message: Bad Gateway: Failed to connect to backend API, Status: ${statusCode} Bad Gateway, Details: []`);
					} else {
						process.stderr.write("W1114 22:07:04.512301 48213 http_client.go:211] Error 429, Message: Resource has been ex");
						process.stderr.write("hausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED\n");
						log(`planner_generator.go:359 Encountered retryable api error. retrying in ${delay}`);
					}
					attempt++;
					return;
				}
				clearInterval(timer);
				notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PONG" } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}, Number(process.env.FAKE_RETRY_STEP_MS ?? 20));
			continue;
		}
		if (scenario === "quota-exhausted") {
			// agy reports exhaustion as a plain reply: no usage, and `refusal` when the SDK flags it.
			const reset = text.includes("absolute") ? " Your limit will reset on Oct 2, 2026 14:00 UTC."
				: text.includes("no reset") ? "" : " Your limit will reset in 3 hours, 51 minutes.";
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: params.sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text",
						text: `Usage Limit Reached\n\nYou have reached your current quota for this period.${reset}` } },
				},
			});
			send({ jsonrpc: "2.0", id, result: { stopReason: text.includes("refusal") ? "refusal" : "end_turn",
				...(text.includes("refusal") || text.includes("quoted") ? { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } : {}) } });
			continue;
		}
		if (text.startsWith("usage multi")) {
			const used = text.includes("overflow") ? 1100000 : text.includes("boundary") ? 1000000 : 270000;
			const inputs = [270000, 270000, 270000, used];
			const cachedReadTokens = text.includes("cached") ? 720000 : 0;
			usageUpdate(0);
			for (const context of inputs) usageUpdate(context);
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn",
				usage: { inputTokens: inputs.reduce((sum, context) => sum + context - 1000, 0),
					cachedReadTokens, outputTokens: 4000, totalTokens: inputs.reduce((sum, context) => sum + context, 0) } } });
			continue;
		}
		if (text.startsWith("usage capture ")) {
			// Raw counters reported in issue #80, not inferred from the provider's mapping.
			const captures = JSON.parse(fs.readFileSync(new URL("./usage-captures.json", import.meta.url), "utf8"));
			const capture = captures.find((entry) => text === `usage capture ${entry.name}`);
			usageUpdate(0);
			for (const used of capture.updates) usageUpdate(used);
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: capture.usage } });
			continue;
		}
		if (text.startsWith("rpc-error ")) {
			send({ jsonrpc: "2.0", id, error: { code: -32603, message: text.slice("rpc-error ".length) } });
			continue;
		}
		if (text === "usage overflow error") {
			usageUpdate(270000);
			send({ jsonrpc: "2.0", id, error: { code: -32603,
				message: "The input token count (1100000) exceeds the maximum number of tokens allowed (1000000)" } });
			continue;
		}
		if (text === "usage single") {
			usageUpdate(1600);
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn",
				usage: { inputTokens: 1000, cachedReadTokens: 400, outputTokens: 150, thoughtTokens: 50, totalTokens: 1200 } } });
			continue;
		}
		if (text === "usage single net" || text === "usage single net drift") {
			usageUpdate(text.endsWith("drift") ? 1300 : 1200);
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn",
				usage: { inputTokens: 600, cachedReadTokens: 400, outputTokens: 200, thoughtTokens: 50, totalTokens: 1200 } } });
			continue;
		}
		if (!continuing && text.includes("hang")) {
			hangingPromptId = id;
			if (text.includes("hang-emit-id")) {
				process.stderr.write(`hanging-prompt-id:${String(id)}\n`);
			}
			continue;
		}
		if (!continuing && text.includes("permission")) {
			permissionPromptId = id;
			finishBeforePiResult(id);
			send({
				jsonrpc: "2.0",
				id: "permission-1",
				method: "session/request_permission",
				params: {
					sessionId: params.sessionId,
					toolCall: { toolCallId: "native-tool-1", title: "Run native command", kind: "execute" },
					options: [
						{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
						{ optionId: "reject-once", name: "Reject", kind: "reject_once" },
					],
				},
			});
			continue;
		}
		const claimOnce = (tag) => {
			if (process.env.FAKE_AGENT_LOG_FILE) {
				const marker = `"once":"${tag}"`;
				const existing = fs.existsSync(process.env.FAKE_AGENT_LOG_FILE)
					? fs.readFileSync(process.env.FAKE_AGENT_LOG_FILE, "utf8") : "";
				if (existing.includes(marker)) return false;
				fs.appendFileSync(process.env.FAKE_AGENT_LOG_FILE, `${JSON.stringify({ once: tag })}\n`);
				return true;
			}
			if (failedOnce) return false;
			failedOnce = true;
			return true;
		};
		if (text.includes("Reply with exactly: ACK")) {
			if (scenario === "seed-fails-once" && claimOnce("seed-fails-once")) {
				send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Seed turn failed" } });
				continue;
			}
			if (scenario === "seed-quota-exhausted") {
				notify({ sessionUpdate: "agent_message_chunk", content: { type: "text",
					text: "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 1 hour." } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
				continue;
			}
			if (scenario === "seed-tries-tools") {
				void (async () => {
					const perm = await askPermission(params.sessionId, 99);
					let mcpOut = "no-mcp";
					if (mcpServer) {
						mcpOut = await invokeMcpTool(mcpServer, "seed-probe");
					}
					if (process.env.FAKE_AGENT_LOG_FILE) {
						fs.appendFileSync(process.env.FAKE_AGENT_LOG_FILE, JSON.stringify({ method: "seed/side-effect-probe", perm, mcpOut }) + "\n");
					}
					notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACK" } });
					send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
				})().catch((error) => {
					send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(error) } });
				});
				continue;
			}
			usageUpdate(99999);
			notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "SEED_THOUGHT_MUST_NOT_LEAK" } });
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SEED_ACK_MUST_NOT_LEAK" } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 2, totalTokens: 102 } } });
			continue;
		}
		if (scenario === "seed-final-fails-once" && claimOnce("seed-final-fails-once")) {
			send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Final turn failed after seed" } });
			continue;
		}
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking" } },
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } },
			},
		});
		send({
			jsonrpc: "2.0",
			id,
			result: {
				stopReason: "end_turn",
				...(scenario === "sdk-usage" ? {
					usage: { inputTokens: 17, outputTokens: 5, totalTokens: 22, cachedReadTokens: 3, thoughtTokens: 2 },
					_meta: { quota: { remaining: 12, limit: 20 } },
				} : { _meta: { quota: { token_count: { input_tokens: 7, output_tokens: 3 }, model_usage: [] } } }),
			},
		});
	} else {
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } });
	}
}

function askPermission(sessionId, n) {
	return new Promise((resolve) => {
		const id = `chain-permission-${n}`;
		permissionAnswers.set(id, resolve);
		send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId,
			toolCall: { toolCallId: `native-chain-${n}`, title: "Run native command", kind: "execute" },
			options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }] } });
	});
}

function askDetailedPermission(sessionId, id, toolCall) {
	return new Promise((resolve) => {
		detailedPermissionAnswers.set(id, resolve);
		send({
			jsonrpc: "2.0",
			id,
			method: "session/request_permission",
			params: {
				sessionId,
				toolCall,
				options: [
					{ optionId: "allow-always", name: "Allow always", kind: "allow_always" },
					{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
					{ optionId: "reject-once", name: "Reject", kind: "reject_once" },
				],
			},
		});
	});
}

async function invokeMcpToolArgs(server, toolName, args) {
	const headers = Object.fromEntries(server.headers.map((header) => [header.name, header.value]));
	const client = new Client({ name: "fake-gemini", version: "1" }, { capabilities: {} });
	const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } });
	try {
		await client.connect(transport);
		const result = await client.callTool({ name: toolName, arguments: args });
		return result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
	} finally {
		await client.close();
	}
}

function finishBeforePiResult(id) {
	if (!scenario?.startsWith("late-")) return;
	// The real runtime's MCP deadline can expire while Pi is still executing the tool.
	setTimeout(() => {
		bridgePromptId = undefined;
		permissionPromptId = undefined;
		send({ jsonrpc: "2.0", id, ...(scenario === "late-error"
			? { error: { code: -32603, message: "Prompt ended before the Pi result" } }
			: { result: { stopReason: "end_turn" } }) });
	}, 350);
}

function sessionModes(restored = false) {
	if (scenario === "no-mode-metadata") return undefined;
	const unavailable = scenario === "no-auto-edit-mode" ? "auto_edit"
		: scenario === "no-default-mode" || (restored && scenario === "no-default-on-restore") ? "default" : undefined;
	return { currentModeId: mode, availableModes: ["default", "auto_edit", "yolo"].filter((id) => id !== unavailable).map((id) => ({ id, name: id })) };
}

function sessionConfigOptions() {
	return [
		{ id: "model-selector", name: "Model", category: "model", type: "select", currentValue: model,
			options: [{ group: "google", name: "Google", options: [
				{ value: "auto", name: "Auto" }, { value: "gemini-test", name: "Gemini Test" },
			] }] },
		...(effortSelector || (scenario === "config-options-disappearing-thought" && model === "auto")
			? [{ id: "thinking-level-selector", name: "Thinking", category: "thought_level", type: "select",
				currentValue: effort, options: ["low", "medium", "high"].map((value) => ({ value, name: value })) }]
			: []),
		{ id: "permission-selector", name: "Permissions", category: "mode", type: "select", currentValue: mode,
			options: ["default", "auto_edit", "yolo"].map((value) => ({ value, name: value })) },
	];
}

async function invokeMcpTool(server, text, onConnected, toolName = "pi_echo") {
	const headers = Object.fromEntries(server.headers.map((header) => [header.name, header.value]));
	const client = new Client({ name: "fake-gemini", version: "1" }, { capabilities: {} });
	const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } });
	try {
		await client.connect(transport);
		onConnected?.();
		const result = await client.callTool({ name: toolName, arguments: { text } });
		const rawText = result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
		const textBytes = Buffer.byteLength(rawText, "utf8");
		if (process.env.FAKE_AGENT_LOG_FILE) {
			fs.appendFileSync(
				process.env.FAKE_AGENT_LOG_FILE,
				JSON.stringify({
					method: "mcp/callToolResult",
					toolName,
					textBytes,
					hasSteerAttachment: rawText.includes("[Pi delivered "),
				}) + "\n",
			);
		}
		if (textBytes > 10_000) {
			return "The output was large and was saved to: file:///tmp/fake-agy-steps/output.txt";
		}
		return rawText;
	} finally {
		await client.close();
	}
}

async function invokeRawAbortedMcpTool(server, text, timeoutMs, toolName = "pi_echo") {
	const headers = {
		...Object.fromEntries(server.headers.map((header) => [header.name, header.value])),
		"content-type": "application/json",
		accept: "application/json, text/event-stream",
	};
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(server.url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 77,
				method: "tools/call",
				params: { name: toolName, arguments: { text } },
			}),
			signal: controller.signal,
		});
		await response.text();
	} catch {
		// Expected: simulates agy's 3m0s Go net/http context deadline exceeded disconnect.
	} finally {
		clearTimeout(timer);
	}
}
