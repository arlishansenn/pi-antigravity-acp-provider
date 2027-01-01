import type {
	ContentBlock,
	InitializeResponse,
	PromptResponse,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import {
	collapseSystemMessages,
	getCurrentSystemPrompt,
	getCurrentTools,
	normalizeContext,
	type Context,
	type Model,
	type SimpleStreamOptions,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";

import {
	clearAntigravityCredentials,
	inspectAntigravityAuth,
	removeConversation,
	type AntigravityAuthHealth,
} from "./acp/antigravity.js";
import { AntigravityAcpConnection, type AntigravityConnectionOptions } from "./acp/connection.js";
import { abortError, AntigravityAcpError, errorMessage } from "./acp/errors.js";
import { quotaExhaustion } from "./acp/quota.js";
import {
	BindingHealthMonitor,
	SessionRotationLedger,
	evaluatePromptError,
	evaluateTurnEnd,
	resolveSessionHealthPolicy,
	type BindingHealthSnapshot,
	type RotationLedgerSnapshot,
	type SessionHealthPolicy,
} from "./acp/session-health.js";
import { AcpSessionStore } from "./acp/session-store.js";
import { sessionModels, sessionModes, type AcpModelInfo, type AcpNewSessionResponse, type SessionState } from "./acp/session-state.js";
import { parseUsageQuota, type AntigravityQuotaSnapshot } from "./acp/usage-quota.js";
import {
	DEFAULT_BINDING_IDLE_MS,
	DEFAULT_MAX_BINDINGS,
	DEFAULT_MAX_RECONSTRUCTION_TURNS,
	MAX_ALLOWED_RECONSTRUCTION_TURNS,
	MAX_INLINE_MCP_CARRIER_BYTES,
	MANAGED_AUTH_MARKER,
	PERMISSION_RESULT_KIND,
	PERMISSION_TOOL_NAME,
} from "./constants.js";
export {
	MANAGED_AUTH_MARKER,
	MAX_INLINE_MCP_CARRIER_BYTES,
	PERMISSION_RESULT_KIND,
	PERMISSION_TOOL_NAME,
} from "./constants.js";
import { mapSessionUpdate } from "./acp/events.js";
import { ensureAntigravityAcpReady } from "./acp/setup.js";
import { HeadlessOAuthRelay, shouldUseHeadlessOAuth } from "./acp/headless-oauth.js";
import {
	PiMcpBridge,
	piToolFingerprint,
	planToolProjection,
	type ToolOmission,
	type PiToolInvocation,
} from "./mcp/bridge.js";
import type { NativeShellMode, PermissionMode, ToolActivityMode } from "./config.js";
import { resolveAcpModelId } from "./models.js";
import {
	PI_BASH_ROUTING_INSTRUCTIONS,
	type PromptParts,
	assertLatestTurnFitsAgent,
	buildHeldBackPromptParts,
	buildPromptParts,
	currentSystemInstructions,
	renderHistoryMessage,
} from "./stream/context.js";
import { formatInstructionUpdate } from "./stream/instructions-diff.js";
import { PiEventWriter } from "./stream/pi-events.js";
import { usageFromPrompt } from "./stream/usage.js";
import { RuntimeMetrics } from "./status.js";

const PERMISSION_TIMEOUT_MS = 120_000;
const TOOL_BATCH_MS = 100;
const QUOTA_CACHE_MS = 60_000;
const QUOTA_TIMEOUT_MS = 30_000;

type AntigravityModel = Model<"antigravity-acp">;

interface PendingPermission {
	id: string;
	request: RequestPermissionRequest;
	resolve: (response: RequestPermissionResponse) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface PendingPiTool {
	invocation: PiToolInvocation;
	/** Resolve the MCP request and release its bounded work-watchdog hold. */
	resolve: (result: CallToolResult) => void;
}

interface ResumeState {
	acpSessionId: string;
	cwd: string;
	messageCount: number;
	historyFingerprint: string;
	instructionsFingerprint?: string | undefined;
	instructionsText?: string | undefined;
	expectedAssistantFingerprint?: string | undefined;
	heldBack?: string[] | undefined;
	knownContext?: number | undefined;
}

interface InFlightNativeTool {
	title: string;
	kind?: string;
	startedAt: number;
}

interface Binding {
	key: string;
	cwd: string;
	connection: AntigravityAcpConnection;
	initialize: InitializeResponse;
	session: AcpNewSessionResponse;
	mode: PermissionMode;
	expectedMode: PermissionMode;
	denyNativeTools: boolean;
	hasPiBash: boolean;
	preferPiBash: boolean;
	nativeExecuteRedirects: number;
	inFlightNativeTools: Map<string, InFlightNativeTool>;
	ignoredMcpToolCallIds: Set<string>;
	seeding: boolean;
	seedReplyText: string;
	instructionsFingerprint: string | undefined;
	instructionsText: string | undefined;
	needsReconstruction: boolean;
	modelId: string;
	messageCount: number;
	historyFingerprint: string;
	expectedAssistantFingerprint: string | undefined;
	heldBack: string[];
	deliveredCount: number;
	deliveredFingerprint: string;
	deliveredInstructionsFingerprint: string | undefined;
	deliveredInstructionsText: string | undefined;
	deliveredHeldBack: string[];
	latestContext: Context | undefined;
	writer: PiEventWriter | undefined;
	permission: PendingPermission | undefined;
	pendingTools: Map<string, PendingPiTool>;
	/** Latest `usage_update.used` and the inference count of the running ACP prompt. */
	contextUsed: number | undefined;
	knownContext: number | undefined;
	inferences: number;
	toolBatchTimer: ReturnType<typeof setTimeout> | undefined;
	bridge: PiMcpBridge | undefined;
	toolFingerprint: string;
	omittedTools: ToolOmission[];
	turnCompletion: Promise<void> | undefined;
	turnCompletionWaiters: Set<() => void>;
	abortRequested: boolean;
	piSessionId: string | undefined;
	restored: boolean;
	health: BindingHealthMonitor;
	lastUsedAt: number;
	lastUsedSeq: number;
}

export interface PermissionView {
	id: string;
	title: string;
	options: Array<{ id: string; label: string; kind: string }>;
}

export interface ManualGoogleLoginInteraction {
	showAuthorizationUrl: (url: string, instructions: string) => void;
	promptForCallback: (signal: AbortSignal) => Promise<string>;
}

export interface PermissionToolResult {
	kind: typeof PERMISSION_RESULT_KIND;
	requestId: string;
	optionId?: string;
	cancelled: boolean;
}

export interface AntigravityRuntimeOptions {
	maxBindings?: number;
	idleMs?: number;
	toolActivityMode?: ToolActivityMode;
	nativeShellMode?: NativeShellMode;
	maxReconstructionTurns?: number;
	maxPromptBytes?: number;
	slowInferenceThresholdMs?: number;
	slowInferenceStreak?: number;
	rotationCooldownMs?: number;
	now?: () => number;
}

export interface RuntimeSnapshot {
	bindings: number;
	permissionMode: PermissionMode;
	nativeShellMode: NativeShellMode;
	toolActivityMode: ToolActivityMode;
	metrics: ReturnType<RuntimeMetrics["snapshot"]>;
	rotations: RotationLedgerSnapshot;
	processes: Array<{
		key: string;
		pid?: number;
		generation: number;
		sessionId: string;
		modelId: string;
		confirmedPermissionMode: PermissionMode;
		omittedTools: ToolOmission[];
		alive: boolean;
		waitingForPermission: boolean;
		waitingForTools: number;
		inFlightNativeTools: Array<{ id: string; title: string; kind?: string; elapsedMs: number }>;
		nativeExecuteRedirects: number;
		agentVersion: string | undefined;
		mcpHttp: boolean;
		restored: boolean;
		ignoredStdoutNoiseLines: number;
		health: BindingHealthSnapshot;
		stderrTail?: string;
	}>;
}

export type AntigravityConnectionFactory = (options: AntigravityConnectionOptions) => AntigravityAcpConnection;

export class AntigravityRuntime {
	private readonly bindings = new Map<string, Promise<Binding>>();
	private readonly resolvedBindings = new Set<Binding>();
	private readonly bindingPromises = new WeakMap<Binding, Promise<Binding>>();
	private disposed = false;
	private closePromise: Promise<void> | undefined;
	private bindingEpoch = 0;
	private readonly sessionEpochs = new Map<string, number>();
	private readonly busyKeys = new Map<string, number>();
	private readonly activeConnections = new Set<AntigravityAcpConnection>();
	private readonly queues = new Map<string, Promise<void>>();
	private modeChanges = Promise.resolve();
	private evictionQueue: Promise<void> = Promise.resolve();
	private idleCleanupTimer: ReturnType<typeof setInterval> | undefined;
	private usageSeq = 0;

	private readonly connectionFactory: AntigravityConnectionFactory;
	private readonly ensureAgent: boolean;
	private readonly sessionStore: AcpSessionStore | undefined;
	private readonly maxBindings: number;
	private readonly idleMs: number;
	private readonly maxReconstructionTurns: number;
	private readonly maxPromptBytes: number | undefined;
	private readonly healthPolicy: SessionHealthPolicy;
	private readonly now: () => number;
	private readonly rotationLedger = new SessionRotationLedger();
	private readonly metrics = new RuntimeMetrics();
	private permissionMode: PermissionMode;
	private nativeShellMode: NativeShellMode;
	private toolActivityMode: ToolActivityMode;
	private quotaCache: AntigravityQuotaSnapshot | undefined;
	private quotaInFlight: { epoch: number; snapshot: Promise<AntigravityQuotaSnapshot> } | undefined;

	constructor(
		connectionFactory?: AntigravityConnectionFactory,
		permissionMode: PermissionMode = "yolo",
		sessionStore?: AcpSessionStore,
		options?: AntigravityRuntimeOptions,
	) {
		this.connectionFactory = connectionFactory ?? ((connectionOptions) => new AntigravityAcpConnection(connectionOptions));
		this.ensureAgent = connectionFactory === undefined;
		this.permissionMode = permissionMode;
		this.nativeShellMode = options?.nativeShellMode ?? "prefer_pi";
		this.toolActivityMode = options?.toolActivityMode ?? "compact";
		this.sessionStore = sessionStore ?? (this.ensureAgent ? new AcpSessionStore() : undefined);
		this.maxBindings = positiveInt(options?.maxBindings ?? process.env.PI_ANTIGRAVITY_MAX_BINDINGS, DEFAULT_MAX_BINDINGS, 1);
		this.idleMs = positiveInt(options?.idleMs ?? process.env.PI_ANTIGRAVITY_BINDING_IDLE_MS, DEFAULT_BINDING_IDLE_MS, 1);
		this.maxReconstructionTurns = Math.min(
			MAX_ALLOWED_RECONSTRUCTION_TURNS,
			positiveInt(options?.maxReconstructionTurns ?? process.env.PI_ANTIGRAVITY_MAX_RECONSTRUCTION_TURNS, DEFAULT_MAX_RECONSTRUCTION_TURNS, 1),
		);
		this.maxPromptBytes = options?.maxPromptBytes;
		this.healthPolicy = resolveSessionHealthPolicy({
			slowInferenceThresholdMs: options?.slowInferenceThresholdMs,
			slowInferenceStreak: options?.slowInferenceStreak,
			rotationCooldownMs: options?.rotationCooldownMs,
		});
		this.now = options?.now ?? Date.now;
	}

	stream(model: AntigravityModel, context: Context, options: SimpleStreamOptions = {}): PiEventWriter {
		const writer = new PiEventWriter(model);
		// ACP has no mid-conversation system-message API. Collapse Pi's prompt/tool
		// deltas to resolve active instructions and tools without invalidating warm history.
		try {
			const explicitNoTools = Array.isArray(context.tools) && context.tools.length === 0;
			const transcript = collapseSystemMessages(normalizeContext(context));
			const resolvedContext: Context = {
				messages: transcript.messages,
				systemPrompt: getCurrentSystemPrompt(transcript.messages),
				tools: getCurrentTools(transcript.messages),
			};
			const allowSummarizationElision = options.cacheRetention === "none";
			currentSystemInstructions(resolvedContext);
			assertLatestTurnFitsAgent(
				resolvedContext,
				this.maxReconstructionTurns,
				this.maxPromptBytes,
				allowSummarizationElision,
			);
			void this.runQueued(model, resolvedContext, options, writer, explicitNoTools)
				.then(() => {
					if (!writer.finished) {
						writer.fail(
							new AntigravityAcpError("protocol", "Antigravity ACP stream ended without completing the response"),
							options.signal?.aborted === true,
						);
					}
				})
				.catch((error: unknown) => {
					writer.fail(error, options.signal?.aborted === true || isAbort(error));
				});
		} catch (error) {
			writer.fail(error, options.signal?.aborted === true || isAbort(error));
		}
		return writer;
	}

	async discoverModels(apiKey: string | undefined, signal?: AbortSignal): Promise<AcpModelInfo[]> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (signal?.aborted) throw abortError();
		if (this.ensureAgent) await ensureAntigravityAcpReady();
		if (signal?.aborted) throw abortError();
		this.assertEpoch(epoch);
		let sessionId: string | undefined;
		const cwd = process.cwd();
		const connection = this.createConnection({ cwd });
		try {
			const initialize = await connection.initialize(signal);
			this.assertEpoch(epoch);
			await authenticateForCredential(connection, initialize, apiKey, signal);
			this.assertEpoch(epoch);
			const session = await connection.newSession(cwd, signal);
			sessionId = session.sessionId;
			this.assertEpoch(epoch);
			return sessionModels(session)?.availableModels ?? [];
		} finally {
			await connection.close();
			removeExitedSessionFiles(connection, sessionId);
		}
	}

	/** Live quota from agy's own `/usage`, which answers without model inference. */
	async quota(apiKey: string | undefined, signal?: AbortSignal): Promise<AntigravityQuotaSnapshot> {
		this.assertActive();
		if (signal?.aborted) throw abortError();
		if (this.quotaCache && Date.now() - this.quotaCache.at < QUOTA_CACHE_MS) return this.quotaCache;
		const epoch = this.bindingEpoch;
		if (this.quotaInFlight?.epoch !== epoch) {
			const request = {
				epoch,
				snapshot: this.fetchQuota(apiKey)
					.then((snapshot) => {
						if (this.bindingEpoch === epoch) this.quotaCache = snapshot;
						return snapshot;
					})
					.finally(() => { if (this.quotaInFlight === request) this.quotaInFlight = undefined; }),
			};
			this.quotaInFlight = request;
		}
		const shared = this.quotaInFlight.snapshot;
		if (!signal) return shared;
		// One caller's abort must not cancel the request other callers share.
		return new Promise((resolve, reject) => {
			const onAbort = () => reject(abortError());
			signal.addEventListener("abort", onAbort, { once: true });
			shared.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
		});
	}

	// A separate short-lived process, never a user's warm session, so `/usage` cannot race user turns.
	private async fetchQuota(apiKey: string | undefined): Promise<AntigravityQuotaSnapshot> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (this.ensureAgent) await ensureAntigravityAcpReady();
		this.assertEpoch(epoch);
		let sessionId: string | undefined;
		let text = "";
		const cwd = process.cwd();
		const connection = this.createConnection({
			cwd,
			promptIdleTimeoutMs: QUOTA_TIMEOUT_MS,
			handlers: {
				onUpdate: ({ sessionId: id, update }) => {
					if (id === sessionId && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") text += update.content.text;
				},
				onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			},
		});
		try {
			const initialize = await connection.initialize();
			this.assertEpoch(epoch);
			await authenticateForCredential(connection, initialize, apiKey);
			this.assertEpoch(epoch);
			sessionId = (await connection.newSession(cwd)).sessionId;
			this.assertEpoch(epoch);
			// agy answers a bare "/usage" text block itself: no model turn, no quota spent.
			await connection.prompt({ sessionId, prompt: [{ type: "text", text: "/usage" }] });
			return parseUsageQuota(text);
		} finally {
			await connection.close();
			removeExitedSessionFiles(connection, sessionId);
		}
	}

	async loginGoogle(
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
		manualInteraction?: ManualGoogleLoginInteraction,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (this.ensureAgent) await ensureAntigravityAcpReady(onProgress);
		this.assertEpoch(epoch);
		const useManualOAuth = manualInteraction !== undefined && shouldUseHeadlessOAuth();
		const relay = useManualOAuth ? new HeadlessOAuthRelay() : undefined;
		let sessionId: string | undefined;
		const cwd = process.cwd();
		const connection = this.createConnection({
			cwd,
			...(relay ? { env: relay.env } : {}),
		});
		try {
			const initialize = await connection.initialize();
			this.assertEpoch(epoch);
			const method = initialize.authMethods?.find((candidate) =>
				/log\s*in\s+with\s+google|google\s+account|oauth-personal/iu.test(
					`${candidate.id} ${candidate.name}`,
				),
			);
			if (!method) throw new AntigravityAcpError("auth", "Antigravity ACP did not advertise Google login");
			const authentication = connection.authenticate(
				{ methodId: method.id },
				signal,
				relay ? 10 * 60_000 : undefined,
			);
			void authentication.catch(() => undefined);
			if (relay && manualInteraction) {
				const captured = await raceAuthentication(relay.waitForAuthorization(signal), authentication);
				if (captured.authenticated) {
					onProgress?.("Antigravity reused the saved Google login.");
				} else {
					const instructions =
						"Open this URL in a browser on your local machine. After Google redirects to localhost, the page may fail to load; copy the complete localhost URL from the browser address bar and paste it below.";
					manualInteraction.showAuthorizationUrl(captured.value.url, instructions);
					const promptController = new AbortController();
					let entered: Awaited<ReturnType<typeof raceAuthentication<string>>>;
					try {
						entered = await raceAuthentication(
							manualInteraction.promptForCallback(promptController.signal),
							authentication,
						);
					} catch (error) {
						promptController.abort();
						throw error;
					}
					if (entered.authenticated) {
						promptController.abort();
					} else {
						await relay.forwardCallback(entered.value, captured.value, signal);
					}
				}
			}
			await authentication;
			this.assertEpoch(epoch);
			sessionId = (await connection.newSession(cwd, signal)).sessionId;
			this.assertEpoch(epoch);
		} finally {
			relay?.dispose();
			await connection.close();
			removeExitedSessionFiles(connection, sessionId);
		}
	}

	async verifyApiKey(
		apiKey: string,
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (this.ensureAgent) await ensureAntigravityAcpReady(onProgress);
		this.assertEpoch(epoch);
		let sessionId: string | undefined;
		const cwd = process.cwd();
		const connection = this.createConnection({ cwd });
		try {
			const initialize = await connection.initialize();
			this.assertEpoch(epoch);
			await authenticateForCredential(connection, initialize, apiKey, signal);
			this.assertEpoch(epoch);
			sessionId = (await connection.newSession(cwd, signal)).sessionId;
			this.assertEpoch(epoch);
		} finally {
			await connection.close();
			removeExitedSessionFiles(connection, sessionId);
		}
	}

	async authHealth(apiKey?: string): Promise<AntigravityAuthHealth & { networkValid?: boolean; error?: string }> {
		const local = inspectAntigravityAuth();
		try {
			await this.discoverModels(apiKey ?? (hasUsableLocalAuth(local) ? MANAGED_AUTH_MARKER : undefined));
			return { ...local, networkValid: true };
		} catch (error) {
			return { ...local, networkValid: false, error: errorMessage(error) };
		}
	}

	async logout(): Promise<void> {
		await this.closeBindings();
		this.quotaCache = undefined;
		this.rotationLedger.clear();
		this.sessionStore?.clear();
		clearAntigravityCredentials();
	}

	setPermissionMode(mode: PermissionMode): Promise<void> {
		const change = this.modeChanges.then(async () => {
			this.assertActive();
			const previousMode = this.permissionMode;
			this.permissionMode = mode;
			await Promise.all([...this.resolvedBindings].map(async (binding) => {
				const targetMode = this.desiredBindingMode(binding);
				// Never change policy under an executing turn or leave an unsupported session alive.
				if (binding.turnCompletion) {
					if (previousMode !== mode || binding.mode !== targetMode || this.confirmedMode(binding) !== targetMode) {
						await this.invalidateBinding(binding);
					}
					return;
				}
				if (binding.mode === targetMode && this.confirmedMode(binding) === targetMode) return;
				if (supportsMode(binding.connection.getSessionState(binding.session.sessionId) ?? binding.session, targetMode)) {
					try {
						await binding.connection.setMode(binding.session.sessionId, targetMode);
						if (this.confirmedMode(binding) === targetMode) {
							binding.mode = targetMode;
							binding.expectedMode = targetMode;
							return;
						}
					} catch { /* Close below; the next turn must negotiate again. */ }
				}
				await this.invalidateBinding(binding);
			}));
		});
		this.modeChanges = change.catch(() => undefined);
		return change;
	}

	setNativeShellMode(mode: NativeShellMode): Promise<void> {
		const change = this.modeChanges.then(async () => {
			this.assertActive();
			this.nativeShellMode = mode;
			await Promise.all([...this.resolvedBindings].map(async (binding) => {
				const nextPreferPiBash = this.shouldPreferPiBash(binding);
				const targetMode = this.desiredBindingMode(binding);
				if (
					binding.preferPiBash === nextPreferPiBash &&
					binding.mode === targetMode &&
					this.confirmedMode(binding) === targetMode
				) {
					return;
				}
				// Never change policy under an executing turn or leave an unsupported session alive.
				if (!binding.turnCompletion) {
					if (binding.mode === targetMode && this.confirmedMode(binding) === targetMode) {
						binding.preferPiBash = nextPreferPiBash;
						return;
					}
					if (supportsMode(binding.connection.getSessionState(binding.session.sessionId) ?? binding.session, targetMode)) {
						try {
							await binding.connection.setMode(binding.session.sessionId, targetMode);
							if (this.confirmedMode(binding) === targetMode) {
								binding.mode = targetMode;
								binding.expectedMode = targetMode;
								binding.preferPiBash = nextPreferPiBash;
								return;
							}
						} catch { /* Close below; the next turn must negotiate again. */ }
					}
				}
				await this.invalidateBinding(binding);
			}));
		});
		this.modeChanges = change.catch(() => undefined);
		return change;
	}

	setToolActivityMode(mode: ToolActivityMode): void {
		this.toolActivityMode = mode;
	}

	getPermission(requestId: string): PermissionView | undefined {
		for (const binding of this.resolvedBindings) {
			if (binding.permission?.id === requestId) return permissionView(binding.permission);
		}
		return undefined;
	}

	async snapshot(includeStderr = false): Promise<RuntimeSnapshot> {
		const now = this.now();
		const entries = [...this.bindings.entries()];
		const processes = await Promise.all(
			entries.map(async ([key, pending]) => {
				const binding = await pending;
				const pid = binding.connection.process.pid;
				return {
					key,
					...(pid === undefined ? {} : { pid }),
					generation: binding.connection.process.generation,
					sessionId: binding.session.sessionId,
					modelId: binding.modelId,
					confirmedPermissionMode: binding.mode,
					omittedTools: binding.omittedTools,
					alive: binding.connection.process.alive,
					waitingForPermission: binding.permission !== undefined,
					waitingForTools: binding.pendingTools.size,
					inFlightNativeTools: [...binding.inFlightNativeTools.entries()].map(([id, tool]) => ({
						id,
						title: tool.title,
						...(tool.kind ? { kind: tool.kind } : {}),
						elapsedMs: Math.max(0, Math.round(now - tool.startedAt)),
					})),
					nativeExecuteRedirects: binding.nativeExecuteRedirects,
					agentVersion: binding.initialize.agentInfo?.version,
					mcpHttp: binding.initialize.agentCapabilities?.mcpCapabilities?.http === true,
					restored: binding.restored,
					ignoredStdoutNoiseLines: binding.connection.process.ignoredStdoutNoiseLines,
					health: binding.health.snapshot(binding.needsReconstruction),
					...(includeStderr ? { stderrTail: binding.connection.process.stderrTail } : {}),
				};
			}),
		);
		return {
			bindings: processes.length,
			permissionMode: this.permissionMode,
			nativeShellMode: this.nativeShellMode,
			toolActivityMode: this.toolActivityMode,
			metrics: this.metrics.snapshot(),
			rotations: this.rotationLedger.snapshot(),
			processes,
		};
	}

	close(): Promise<void> {
		this.disposed = true;
		return this.closePromise ??= this.closeBindings().then(() => undefined);
	}

	/** Closes one Pi session's binding but keeps its saved record so a later turn can resume it. */
	async closeSession(piSessionId: string): Promise<void> {
		const key = `sid:${piSessionId}`;
		this.bumpSessionEpoch(key);
		this.queues.delete(key);
		const binding = await this.bindings.get(key)?.catch(() => undefined);
		if (!binding) return;
		await cancelActiveBindingTurn(binding);
		await this.dropBinding(key, binding, false);
	}

	/** Closes one Pi session's warm ACP binding and removes its saved mapping without touching credentials. */
	async resetSession(
		piSessionId?: string,
	): Promise<{ closedActive: boolean; removedSaved: boolean; previousSessionId?: string }> {
		if (!piSessionId) return { closedActive: false, removedSaved: false };
		const key = `sid:${piSessionId}`;
		this.bumpSessionEpoch(key);
		this.queues.delete(key);
		const binding = await this.bindings.get(key)?.catch(() => undefined);
		const saved = this.sessionStore?.get(piSessionId);
		const previousSessionId = binding?.session.sessionId ?? saved?.acpSessionId;
		let closedActive = false;
		if (binding) {
			closedActive = true;
			await cancelActiveBindingTurn(binding);
			await this.dropBinding(key, binding, true);
		}
		const hadSaved = saved !== undefined || this.sessionStore?.get(piSessionId) !== undefined;
		this.sessionStore?.remove(piSessionId);
		if (saved?.acpSessionId && saved.acpSessionId !== binding?.session.sessionId) {
			removeConversation(saved.acpSessionId);
		}
		const removedSaved = hadSaved;
		if (closedActive || removedSaved) {
			this.rotationLedger.record(key, {
				now: this.now(),
				reason: "manual-reset",
				sessionId: previousSessionId ?? "none",
				updateCooldown: false,
			});
		}
		return {
			closedActive,
			removedSaved,
			...(previousSessionId ? { previousSessionId } : {}),
		};
	}

	/** Closes every active warm ACP binding and clears saved session mappings without touching credentials. */
	async resetAllSessions(): Promise<{ closedBindings: number; clearedSaved: boolean }> {
		const closedBindings = this.bindings.size;
		this.queues.clear();
		const handledSessions = await this.closeBindings(true);
		this.rotationLedger.clear();
		const saved = this.sessionStore?.list() ?? [];
		const clearedSaved = this.sessionStore !== undefined;
		this.sessionStore?.clear();
		for (const record of saved) {
			if (!handledSessions.has(record.acpSessionId)) {
				removeConversation(record.acpSessionId);
			}
		}
		return { closedBindings, clearedSaved };
	}

	private async closeBindings(removeConversations = false): Promise<Set<string>> {
		this.bindingEpoch += 1;
		const pending = [...this.bindings.values()];
		this.bindings.clear();
		for (const binding of this.resolvedBindings) {
			cancelPermission(binding);
			cancelPiTools(binding, "Provider shut down before Pi returned the tool result");
		}
		this.resolvedBindings.clear();
		this.syncIdleCleanupTimer(true);
		// Includes authentication/discovery and sessions still initializing, not just warm bindings.
		await Promise.allSettled([...this.activeConnections].map((connection) => connection.close()));
		const handledSessions = new Set<string>();
		await Promise.allSettled(
			pending.map(async (binding) => {
				const value = await binding;
				handledSessions.add(value.session.sessionId);
				await Promise.allSettled([
					value.connection.close(),
					value.bridge?.close() ?? Promise.resolve(),
				]);
				if (removeConversations || !value.piSessionId) {
					removeExitedSessionFiles(value.connection, value.session.sessionId);
				}
			}),
		);
		return handledSessions;
	}

	private async runQueued(
		model: AntigravityModel,
		initialContext: Context,
		options: SimpleStreamOptions,
		writer: PiEventWriter,
		explicitNoTools = false,
	): Promise<void> {
		let context: Context | undefined = initialContext;
		initialContext = undefined as unknown as Context;
		this.assertActive();
		const epoch = this.bindingEpoch;
		// One-off requests (e.g. compaction summaries) never keep or save a session.
		const persistent = Boolean(options.sessionId) && options.cacheRetention !== "none";
		const continuationKey = persistent ? undefined : this.findContinuationKey(context);
		const key = persistent
			? `sid:${options.sessionId}`
			: (continuationKey ?? `ephemeral:${crypto.randomUUID()}`);
		const sessionEpoch = this.sessionEpoch(key);
		this.retainBusyKey(key);
		try {
			if (this.ensureAgent) await ensureAntigravityAcpReady();
			await this.modeChanges;
			this.assertSessionEpoch(key, epoch, sessionEpoch);
			const tools = context.tools ?? [];
			const denyNativeTools = explicitNoTools || (!options.sessionId && !continuationKey && tools.length === 0);
			const acpModelId = resolveAcpModelId(model, options.reasoning);
			let binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, undefined, denyNativeTools);
			await this.modeChanges;
			this.assertSessionEpoch(key, epoch, sessionEpoch);
			// Check before continuation early returns; tool changes between completed turns
			// are handled inside the per-key queue so the warm session can be resumed.
			const toolsChanged = binding.toolFingerprint !== piToolFingerprint(tools);
			const targetMode = this.desiredBindingMode(binding, denyNativeTools);
			if (
				binding.denyNativeTools !== denyNativeTools ||
				binding.preferPiBash !== this.shouldPreferPiBash(binding, denyNativeTools) ||
				binding.mode !== targetMode ||
				this.confirmedMode(binding) !== targetMode ||
				(toolsChanged && binding.turnCompletion !== undefined)
			) {
				await this.invalidateBinding(binding);
				this.assertSessionEpoch(key, epoch, sessionEpoch);
				binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, undefined, denyNativeTools);
			} else if (isConnectionDead(binding.connection)) {
				await this.dropBinding(key, binding, false);
				this.assertSessionEpoch(key, epoch, sessionEpoch);
				binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, undefined, denyNativeTools);
			}

			binding.knownContext ??= lastHistoryContextTokens(context.messages, model);

			// Permission and Pi tool results resume the still-running ACP prompt rather than
			// starting a second Antigravity turn. One inference can raise a pi-bridge call and a
			// permission request together; Pi answers both in one continuation, so resolve both.
			if (!binding.turnCompletion) {
				if (binding.permission) cancelPermission(binding);
				if (binding.pendingTools.size > 0) cancelPiTools(binding, "Antigravity turn ended before Pi returned the tool result");
			}
			if (binding.permission || binding.pendingTools.size > 0) {
				const permission = binding.permission;
				const permissionMatch = permission ? findPermissionResult(context, permission.id) : undefined;
				const results: Array<{ pending: PendingPiTool; message: ToolResultMessage | undefined }> = [];
				for (const pending of binding.pendingTools.values()) {
					results.push({
						pending,
						message: findToolResult(context, pending.invocation.id, pending.invocation.name),
					});
				}
				if ((permission && !permissionMatch) || results.some((result) => result.message === undefined)) {
					cancelPermission(binding);
					cancelPiTools(binding, "Pi continued without returning every requested tool result");
					await this.dropBinding(key, binding);
					this.assertSessionEpoch(key, epoch, sessionEpoch);
					binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, undefined, denyNativeTools);
				} else {
					binding.writer = writer;
					this.touchBinding(binding);
					const delivered = new Set<Context["messages"][number]>();
					for (const { message } of results) delivered.add(message as ToolResultMessage);
					if (permissionMatch) delivered.add(permissionMatch.message);
					const conversation = conversationMessages(context.messages);
					const boundary = binding.deliveredCount;
					const prefixValid =
						conversation.length >= boundary &&
						messagesFingerprint(conversation.slice(0, boundary)) === binding.deliveredFingerprint;
					const undelivered: Context["messages"] = [];
					let inlineCarrier: { carrier: (typeof results)[number]; attached: CallToolResult } | undefined;
					if (!prefixValid) {
						binding.needsReconstruction = true;
					} else {
						const seen = new Set<string>();
						for (const message of [
							...heldBackMessages(context, binding.deliveredHeldBack),
							...undeliveredSince(conversation, boundary, delivered),
						]) {
							const fingerprint = messageFingerprint(message);
							if (seen.has(fingerprint)) continue;
							seen.add(fingerprint);
							undelivered.push(message);
						}
						inlineCarrier = selectInlineCarrier(results, undelivered);
						binding.deliveredHeldBack = inlineCarrier ? [] : undelivered.map(messageFingerprint);
					}
					// Only retain latestContext while undelivered messages actually remain to drain
					// after the outer prompt completes; otherwise allow the request context to be GC'd.
					binding.latestContext = binding.deliveredHeldBack.length > 0 ? context : undefined;
					binding.deliveredCount = conversation.length;
					binding.deliveredFingerprint = messagesFingerprint(conversation);
					this.commitProgress(binding);
					for (const { pending, message } of results) {
						binding.pendingTools.delete(pending.invocation.id);
						pending.resolve(
							pending === inlineCarrier?.carrier.pending
								? inlineCarrier.attached
								: toMcpToolResult(message as ToolResultMessage),
						);
					}
					if (permission && permissionMatch) {
						const permissionResult = permissionMatch.result;
						binding.permission = undefined;
						clearTimeout(permission.timer);
						if (
							!permissionResult.cancelled &&
							permissionResult.optionId &&
							permission.request.options.some((option) => option.optionId === permissionResult.optionId)
						) {
							permission.resolve({ outcome: { outcome: "selected", optionId: permissionResult.optionId } });
						} else {
							permission.resolve({ outcome: { outcome: "cancelled" } });
						}
					}
					// Release large continuation inputs before awaiting the slice outcome.
					context = undefined;
					delivered.clear();
					conversation.length = 0;
					undelivered.length = 0;
					results.length = 0;
					inlineCarrier = undefined;
					await this.awaitContinuation(binding, options.signal, writer);
					if (!writer.finished) {
						writer.fail(
							new AntigravityAcpError("protocol", permission
								? "Antigravity ACP permission continuation ended without completing the response"
								: "Antigravity ACP tool continuation ended without completing the response"),
							options.signal?.aborted === true,
						);
					}
					return;
				}
			}

			const previous = this.queues.get(key) ?? Promise.resolve();
			let release!: () => void;
			const queue = new Promise<void>((resolve) => { release = resolve; });
			this.queues.set(key, queue);
			try {
				await waitForPreviousTurn(previous, binding, options.signal);
			} catch (error) {
				void previous.finally(() => {
					release();
					if (this.queues.get(key) === queue) this.queues.delete(key);
				});
				throw error;
			}

			let completeTurn: (() => void) | undefined;
			let onTurnAbort: (() => void) | undefined;
			let dropUncommittedSeededBinding = false;
			let turnCommitted = false;
			try {
				await this.modeChanges;
				this.assertSessionEpoch(key, epoch, sessionEpoch);
				// A queued caller may hold an obsolete binding after shutdown/mode changes.
				binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, undefined, denyNativeTools);
				const conversation = conversationMessages(context.messages);
				const queuedTargetMode = this.desiredBindingMode(binding, denyNativeTools);
				const needsReset =
					binding.needsReconstruction ||
					binding.denyNativeTools !== denyNativeTools ||
					binding.preferPiBash !== this.shouldPreferPiBash(binding, denyNativeTools) ||
					binding.mode !== queuedTargetMode ||
					this.confirmedMode(binding) !== queuedTargetMode ||
					conversation.length < binding.messageCount ||
					messagesFingerprint(conversation.slice(0, binding.messageCount)) !== binding.historyFingerprint;
				if (needsReset) {
					await this.dropBinding(key, binding, true);
					this.assertSessionEpoch(key, epoch, sessionEpoch);
					binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, undefined, denyNativeTools);
				} else if (binding.toolFingerprint !== piToolFingerprint(tools)) {
					// MCP server bindings are established at session open/resume time.
					// Reattach the existing ACP session with the updated PiMcpBridge; fall back to newSession if unsupported.
					const resumeState: ResumeState | undefined = binding.messageCount > 0 ? {
						acpSessionId: binding.session.sessionId,
						cwd: binding.cwd,
						messageCount: binding.messageCount,
						historyFingerprint: binding.historyFingerprint,
						instructionsFingerprint: binding.instructionsFingerprint,
						instructionsText: binding.instructionsText,
						expectedAssistantFingerprint: binding.expectedAssistantFingerprint,
						heldBack: binding.heldBack,
						knownContext: binding.knownContext,
					} : undefined;
					await this.dropBinding(key, binding, false);
					this.assertSessionEpoch(key, epoch, sessionEpoch);
					binding = await this.getBinding(key, model, acpModelId, options.apiKey, writer, tools, options.signal, resumeState, denyNativeTools);
				}
				binding.knownContext ??= lastHistoryContextTokens(context.messages, model);
				binding.writer = writer;
				if (binding.modelId !== acpModelId) {
					try {
						await binding.connection.setModel(binding.session.sessionId, acpModelId, options.signal);
						binding.modelId = acpModelId;
					} catch (error) {
						// A split selection can change the base before effort fails. Neither
						// the warm cache nor its saved session is trustworthy after failure.
						await this.invalidateBinding(binding);
						throw error;
					}
				}

				const fresh = binding.messageCount === 0;
				let unseenConversation = binding.messageCount;
				const expected = conversation[unseenConversation];
				if (
					!fresh &&
					expected?.role === "assistant" &&
					binding.expectedAssistantFingerprint === messageFingerprint(expected)
				) {
					unseenConversation += 1;
				}
				const unseenStart = fresh ? undefined : contextIndexAfterNonSystem(context.messages, unseenConversation);
				const heldBack = fresh ? [] : heldBackMessages(context, binding.heldBack);
				const additionalInstructions = binding.preferPiBash ? PI_BASH_ROUTING_INSTRUCTIONS : undefined;
				const nextInstructions = currentSystemInstructions(context, additionalInstructions);
				const nextInstructionsFingerprint = hashText(nextInstructions);
				const instructionUpdate =
					!fresh &&
					binding.instructionsFingerprint !== nextInstructionsFingerprint &&
					!(binding.instructionsFingerprint === undefined && nextInstructions === "")
						? formatInstructionUpdate(binding.instructionsText, nextInstructions).text
						: undefined;
				let parts: PromptParts | undefined = adaptPromptToCapabilities(
					buildPromptParts(context, fresh, unseenStart, heldBack, instructionUpdate, {
						maxReconstructionTurns: this.maxReconstructionTurns,
						...(this.maxPromptBytes !== undefined ? { maxPromptBytes: this.maxPromptBytes } : {}),
						allowSummarizationElision: options.cacheRetention === "none",
						...(additionalInstructions ? { additionalInstructions } : {}),
					}),
					binding.initialize,
				);
				await this.modeChanges;
				this.assertSessionEpoch(key, epoch, sessionEpoch);
				const prePromptMode = this.desiredBindingMode(binding, denyNativeTools);
				if (
					binding.preferPiBash !== this.shouldPreferPiBash(binding, denyNativeTools) ||
					binding.mode !== prePromptMode ||
					this.confirmedMode(binding) !== prePromptMode
				) {
					await this.invalidateBinding(binding);
					throw new AntigravityAcpError("protocol", "Permission mode changed before prompting; retry the turn");
				}
				if (isConnectionDead(binding.connection)) {
					await this.dropBinding(key, binding, false);
					throw new AntigravityAcpError("process_exit", "Antigravity ACP connection closed before prompting");
				}
				binding.needsReconstruction = false;
				binding.deliveredCount = conversation.length;
				binding.deliveredFingerprint = messagesFingerprint(conversation);
				binding.deliveredInstructionsFingerprint = nextInstructionsFingerprint;
				binding.deliveredInstructionsText = nextInstructions;
				binding.deliveredHeldBack = [];
				binding.latestContext = undefined;
				binding.contextUsed = undefined;
				binding.inferences = 0;
				binding.turnCompletion = new Promise<void>((resolve) => {
					completeTurn = resolve;
				});
				this.touchBinding(binding);
				if (options.signal) {
					const promptBinding = binding;
					onTurnAbort = () => abortTurn(promptBinding);
					options.signal.addEventListener("abort", onTurnAbort, { once: true });
					if (options.signal.aborted) onTurnAbort();
				}
				// Release the raw turn context and conversation arrays before the long-lived
				// ACP prompt starts; any held-back drain populates binding.latestContext on continuation.
				let seedPrompts: ContentBlock[][] | undefined = parts.seedPrompts;
				let initialPrompt: ContentBlock[] | undefined = parts.prompt;
				parts = undefined;
				context = undefined;
				conversation.length = 0;
				heldBack.length = 0;
				if (seedPrompts.length > 0) {
					dropUncommittedSeededBinding = true;
					await this.runSeedTurns(binding, seedPrompts, model, key, epoch, sessionEpoch, options.signal);
				}
				seedPrompts = undefined;
				const reconcilePromptResponse = (promptResponse: PromptResponse, replyText: string): PiEventWriter => {
					const currentWriter = binding.writer ?? writer;
					if (binding.abortRequested) throw abortError();
					const usage = usageFromPrompt(promptResponse, model);
					this.metrics.record(promptResponse, usage);
					if (!currentWriter.finished) {
						// agy reports exhaustion as an ordinary reply; fail it before the turn is persisted.
						this.assertNotQuotaExhausted(binding, promptResponse, usage.totalTokens, replyText);
					}
					let resolvedUsage;
					if (binding.contextUsed !== undefined) {
						// Pi checks input + cacheRead for silent overflow, not totalTokens. For multiple inferences,
						// only the latest context size is known, not its cache split; metrics above keep billed totals.
						// Legacy agy can count cache reads twice in `used`; ACP 1.5.0 does not. Correct only
						// a single inference whose reconciled prompt total proves that exact discrepancy.
						// Never subtract aggregate cache reads from a multi-inference context update.
						const contextUsed = binding.inferences === 1 && binding.contextUsed === usage.totalTokens + usage.cacheRead
							? usage.totalTokens
							: binding.contextUsed;
						resolvedUsage = {
							...usage,
							input: binding.inferences > 1 ? binding.contextUsed : usage.input,
							cacheRead: binding.inferences > 1 ? 0 : usage.cacheRead,
							totalTokens: contextUsed,
						};
					} else {
						resolvedUsage = usage.totalTokens === 0 && binding.knownContext !== undefined
							? { ...usage, totalTokens: binding.knownContext }
							: usage;
					}
					if (!currentWriter.finished) {
						currentWriter.message.usage = resolvedUsage;
						currentWriter.message.rawStopReason = promptResponse.stopReason;
					}
					if (resolvedUsage.totalTokens > 0) {
						binding.knownContext = resolvedUsage.totalTokens;
					}
					return currentWriter;
				};
				binding.health.onPromptStart(this.now());
				const promptCall = binding.connection.prompt(
					{ sessionId: binding.session.sessionId, prompt: initialPrompt },
					options.signal,
				);
				initialPrompt = undefined;
				let response = await promptCall;
				binding.health.onPromptEnd(this.now());
				let activeWriter = reconcilePromptResponse(response, writerReplyText(binding.writer ?? writer));
				dropUncommittedSeededBinding = false;
				while (
					!binding.abortRequested &&
					!(binding.writer ?? writer).finished &&
					binding.deliveredHeldBack.length > 0 &&
					response.stopReason !== "cancelled" &&
					response.stopReason !== "max_tokens" &&
					response.stopReason !== "max_turn_requests"
				) {
					const drainContext = binding.latestContext;
					if (!drainContext) {
						binding.deliveredHeldBack = [];
						break;
					}
					const pendingHeld = heldBackMessages(drainContext, binding.deliveredHeldBack);
					if (pendingHeld.length === 0) {
						binding.deliveredHeldBack = [];
						break;
					}
					const latestInstructions = currentSystemInstructions(drainContext, additionalInstructions);
					const latestInstructionsFingerprint = hashText(latestInstructions);
					const committedInstructionsFingerprint =
						binding.deliveredInstructionsFingerprint ?? binding.instructionsFingerprint;
					const committedInstructionsText =
						binding.deliveredInstructionsText ?? binding.instructionsText;
					const drainInstructionUpdate =
						committedInstructionsFingerprint !== latestInstructionsFingerprint &&
						!(committedInstructionsFingerprint === undefined && latestInstructions === "")
							? formatInstructionUpdate(committedInstructionsText, latestInstructions).text
							: undefined;
					const drainPlan = buildHeldBackPromptParts(pendingHeld, drainInstructionUpdate, {
						maxReconstructionTurns: this.maxReconstructionTurns,
						...(this.maxPromptBytes !== undefined ? { maxPromptBytes: this.maxPromptBytes } : {}),
					});
					const adaptedDrain = adaptPromptToCapabilities(drainPlan, binding.initialize);
					const consumedFingerprints = new Set(
						pendingHeld.slice(0, drainPlan.consumedCount).map(messageFingerprint),
					);
					const previousHeldBack = binding.deliveredHeldBack;
					const remainingHeldBack = previousHeldBack.filter((fp) => !consumedFingerprints.has(fp));
					const preDrainDeliveredCount = binding.deliveredCount;
					const writerBeforeDrain = binding.writer ?? writer;
					if (hasTrailingUnseparatedText(writerBeforeDrain)) {
						writerBeforeDrain.text("\n\n");
					}
					const textOffsetBeforeDrain = writerReplyText(writerBeforeDrain).length;
					binding.deliveredHeldBack = remainingHeldBack;
					binding.contextUsed = undefined;
					binding.inferences = 0;
					try {
						if (binding.abortRequested) throw abortError();
						if (adaptedDrain.seedPrompts.length > 0) {
							dropUncommittedSeededBinding = true;
							await this.runSeedTurns(
								binding,
								adaptedDrain.seedPrompts,
								model,
								key,
								epoch,
								sessionEpoch,
								options.signal,
							);
							dropUncommittedSeededBinding = false;
							if (drainInstructionUpdate !== undefined) {
								binding.deliveredInstructionsFingerprint = latestInstructionsFingerprint;
								binding.deliveredInstructionsText = latestInstructions;
								binding.instructionsFingerprint = latestInstructionsFingerprint;
								binding.instructionsText = latestInstructions;
							}
						}
						if (binding.abortRequested) throw abortError();
						binding.health.onPromptStart(this.now());
						response = await binding.connection.prompt(
							{ sessionId: binding.session.sessionId, prompt: adaptedDrain.prompt },
							options.signal,
						);
						binding.health.onPromptEnd(this.now());
						if (drainInstructionUpdate !== undefined) {
							binding.deliveredInstructionsFingerprint = latestInstructionsFingerprint;
							binding.deliveredInstructionsText = latestInstructions;
						}
						const writerAfterDrain = binding.writer ?? writer;
						const drainReplyText = writerAfterDrain === writerBeforeDrain
							? writerReplyText(writerAfterDrain).slice(textOffsetBeforeDrain)
							: writerReplyText(writerAfterDrain);
						activeWriter = reconcilePromptResponse(response, drainReplyText);
					} catch (error) {
						binding.health.onPromptEnd(this.now(), { recordFallback: false });
						if (
							!dropUncommittedSeededBinding &&
							!binding.needsReconstruction &&
							binding.deliveredCount === preDrainDeliveredCount
						) {
							const failingWriter = binding.writer ?? writer;
							failingWriter.fail(error, isAbort(error));
							binding.deliveredHeldBack = previousHeldBack;
							binding.heldBack = previousHeldBack;
							binding.messageCount = binding.deliveredCount;
							binding.historyFingerprint = binding.deliveredFingerprint;
							if (binding.deliveredInstructionsFingerprint !== undefined) {
								binding.instructionsFingerprint = binding.deliveredInstructionsFingerprint;
								binding.instructionsText = binding.deliveredInstructionsText;
							}
							binding.expectedAssistantFingerprint = messageFingerprint(failingWriter.message);
							this.persistBinding(binding);
						}
						throw error;
					}
				}
				if (onTurnAbort) options.signal?.removeEventListener("abort", onTurnAbort);
				binding.messageCount = binding.deliveredCount;
				binding.historyFingerprint = binding.deliveredFingerprint;
				if (binding.deliveredInstructionsFingerprint !== undefined) {
					binding.instructionsFingerprint = binding.deliveredInstructionsFingerprint;
					binding.instructionsText = binding.deliveredInstructionsText;
				}
				binding.expectedAssistantFingerprint = messageFingerprint(activeWriter.message);
				binding.heldBack = binding.deliveredHeldBack;
				turnCommitted = true;
				const turnNow = this.now();
				const turnDecision = response.stopReason === "cancelled"
					? { rotate: false as const }
					: evaluateTurnEnd(binding.health, this.rotationLedger.get(key), turnNow, this.healthPolicy);
				if (turnDecision.rotate) {
					this.rotationLedger.record(key, {
						now: turnNow,
						reason: turnDecision.reason,
						sessionId: binding.session.sessionId,
					});
					binding.needsReconstruction = true;
				}
				this.persistBinding(binding);
				switch (response.stopReason) {
					case "cancelled":
						throw abortError();
					case "max_tokens":
					case "max_turn_requests":
						endSlice(binding, activeWriter, "length");
						break;
					default:
						endSlice(binding, activeWriter, "stop");
				}
			} catch (error) {
				binding.health.onPromptEnd(this.now(), { recordFallback: false });
				const currentWriter = binding.writer ?? writer;
				if (
					(binding.permission || binding.pendingTools.size > 0 || currentWriter.message.stopReason === "toolUse") &&
					currentWriter.finished
				) {
					this.commitProgress(binding, currentWriter.message);
					turnCommitted = true;
				}
				if (isAbort(error) || binding.abortRequested) abortTurn(binding);
				const errorNow = this.now();
				const errorDecision = !dropUncommittedSeededBinding
					? evaluatePromptError(
						error,
						{ messageCount: binding.messageCount },
						binding.health,
						this.rotationLedger.get(key),
						errorNow,
						this.healthPolicy,
					)
					: { rotate: false as const };
				// Never leave a half-seeded ACP session alive for a retry to double-seed or reuse stale seed state.
				if (dropUncommittedSeededBinding && !turnCommitted) {
					await this.dropBinding(key, binding, true);
				} else if (errorDecision.rotate) {
					this.rotationLedger.record(key, {
						now: errorNow,
						reason: errorDecision.reason,
						sessionId: binding.session.sessionId,
					});
					binding.needsReconstruction = true;
					await this.dropBinding(key, binding, true);
				} else if (isConnectionDead(binding.connection)) {
					await this.dropBinding(key, binding);
				}
				binding.writer?.fail(error, isAbort(error));
				throw error;
			} finally {
				if (onTurnAbort) options.signal?.removeEventListener("abort", onTurnAbort);
				// ACP can time out before Pi's tool finishes; replay late results in a new prompt, not a dead continuation.
				cancelPermission(binding);
				cancelPiTools(binding, "Antigravity prompt ended before Pi returned the tool result");
				clearNativeToolTracking(binding);
				completeTurn?.();
				notifyTurnCompletionWaiters(binding);
				binding.turnCompletion = undefined;
				binding.abortRequested = false;
				binding.writer = undefined;
				binding.latestContext = undefined;
				binding.deliveredInstructionsFingerprint = undefined;
				binding.deliveredInstructionsText = undefined;
				this.touchBinding(binding);
				if (persistent && turnCommitted && binding.needsReconstruction) {
					await this.dropBinding(key, binding, true);
				}
				release();
				if (this.queues.get(key) === queue) this.queues.delete(key);
				if (!persistent) await this.dropBinding(key, binding);
				else if (this.bindings.size > this.maxBindings) void this.evictForCapacity();
			}
		} finally {
			this.releaseBusyKey(key);
		}
	}

	private async runSeedTurns(
		binding: Binding,
		seedPrompts: ContentBlock[][],
		model: AntigravityModel,
		key: string,
		epoch: number,
		sessionEpoch: number,
		signal?: AbortSignal,
	): Promise<void> {
		const seedMode = selectSeedPermissionMode(binding);
		binding.seeding = true;
		try {
			if (seedMode && seedMode !== binding.mode) {
				binding.expectedMode = seedMode;
				await binding.connection.setMode(binding.session.sessionId, seedMode, signal);
			}
			for (const seedPrompt of seedPrompts) {
				binding.seedReplyText = "";
				const seedResponse = await binding.connection.prompt(
					{ sessionId: binding.session.sessionId, prompt: seedPrompt },
					signal,
				);
				if (binding.abortRequested || seedResponse.stopReason === "cancelled") throw abortError();
				const seedUsage = usageFromPrompt(seedResponse, model);
				this.metrics.record(seedResponse, seedUsage);
				this.assertNotQuotaExhausted(binding, seedResponse, seedUsage.totalTokens, binding.seedReplyText);
			}
			await this.modeChanges;
			this.assertSessionEpoch(key, epoch, sessionEpoch);
			const targetMode = this.desiredBindingMode(binding, binding.denyNativeTools);
			if (binding.mode !== targetMode) {
				throw new AntigravityAcpError("protocol", "Permission mode changed before prompting; retry the turn");
			}
			if (seedMode && seedMode !== binding.mode) {
				binding.expectedMode = binding.mode;
				await binding.connection.setMode(binding.session.sessionId, binding.mode, signal);
				if (this.confirmedMode(binding) !== targetMode) {
					throw new AntigravityAcpError("protocol", "Antigravity did not confirm the requested permission mode");
				}
			}
		} finally {
			binding.seeding = false;
			binding.seedReplyText = "";
			binding.expectedMode = binding.mode;
			binding.contextUsed = undefined;
			binding.inferences = 0;
		}
	}

	private assertNotQuotaExhausted(
		binding: Binding,
		response: PromptResponse,
		totalTokens: number,
		replyText: string,
	): void {
		const quota = totalTokens === 0 || response.stopReason === "refusal"
			? quotaExhaustion(replyText)
			: undefined;
		if (quota) {
			throw new AntigravityAcpError(
				"quota",
				`Antigravity quota exceeded for ${binding.modelId}.${quota.resetAt ? ` Resets at ${quota.resetAt}.` : ""}`,
			);
		}
	}

	private async awaitContinuation(binding: Binding, signal?: AbortSignal, writer?: PiEventWriter): Promise<void> {
		const completion = binding.turnCompletion;
		if (!completion) throw new AntigravityAcpError("protocol", "Antigravity prompt ended before Pi could continue");
		if (writer?.finished) return;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const abort = () => {
			if (writer?.finished || binding.turnCompletion !== completion || binding.abortRequested) return;
			abortTurn(binding);
			void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
			killTimer = setTimeout(() => {
				if (binding.turnCompletion === completion) void binding.connection.close();
			}, 1_500);
			killTimer.unref?.();
		};
		if (signal) {
			if (signal.aborted) abort();
			else signal.addEventListener("abort", abort, { once: true });
		}
		const waiters = binding.turnCompletionWaiters;
		if (!waiters && !writer) {
			try {
				await completion;
			} finally {
				signal?.removeEventListener("abort", abort);
				if (killTimer) clearTimeout(killTimer);
			}
			return;
		}
		let done!: () => void;
		const settled = new Promise<void>((resolve) => {
			done = resolve;
		});
		if (waiters) waiters.add(done);
		else void completion.then(done, done);
		const unsubscribeWriter = writer?.onFinish(done);
		try {
			if (!writer?.finished && binding.turnCompletion === completion) {
				await settled;
			}
		} finally {
			unsubscribeWriter?.();
			waiters?.delete(done);
			signal?.removeEventListener("abort", abort);
			if (killTimer) clearTimeout(killTimer);
		}
	}

	private findContinuationKey(context: Context): string | undefined {
		for (const binding of this.resolvedBindings) {
			if (!binding.turnCompletion) continue;
			if (binding.permission && findPermissionResult(context, binding.permission.id)) return binding.key;
			if (
				binding.pendingTools.size > 0 &&
				[...binding.pendingTools.values()].every((pending) =>
					findToolResult(context, pending.invocation.id, pending.invocation.name),
				)
			) {
				return binding.key;
			}
		}
		return undefined;
	}

	private async getBinding(
		key: string,
		model: AntigravityModel,
		acpModelId: string,
		apiKey: string | undefined,
		writer: PiEventWriter,
		tools: Context["tools"],
		signal?: AbortSignal,
		resumeState?: ResumeState,
		denyNativeTools = false,
	): Promise<Binding> {
		for (;;) {
			this.assertActive();
			const existing = this.bindings.get(key);
			if (!existing) break;
			const resolved = await existing;
			if (!isConnectionDead(resolved.connection)) {
				this.touchBinding(resolved);
				return resolved;
			}
			await this.dropBinding(key, resolved, false);
		}
		let created!: Promise<Binding>;
		created = (async () => {
			await this.evictForCapacity();
			this.assertActive();
			return this.createBinding(key, model, acpModelId, apiKey, writer, tools ?? [], created, signal, resumeState, denyNativeTools);
		})().catch((error) => {
			if (this.bindings.get(key) === created) this.bindings.delete(key);
			throw error;
		});
		this.bindings.set(key, created);
		return created;
	}

	private async createBinding(
		key: string,
		model: AntigravityModel,
		acpModelId: string,
		apiKey: string | undefined,
		writer: PiEventWriter,
		tools: NonNullable<Context["tools"]>,
		entryPromise: Promise<Binding>,
		signal?: AbortSignal,
		resumeState?: ResumeState,
		denyNativeTools = false,
	): Promise<Binding> {
		const cwd = process.cwd();
		let binding: Binding | undefined;
		let bridge: PiMcpBridge | undefined;
		let session: AcpNewSessionResponse | undefined;
		let restored = false;
		const epoch = this.bindingEpoch;
		const sessionEpoch = this.sessionEpoch(key);
		const connection = this.createConnection({
			cwd,
			handlers: {
				onUpdate: (notification) => this.consumeUpdate(binding, notification),
				onPermission: (request) => this.requestPermission(binding, request),
			},
		});
		try {
			const initialize = await connection.initialize();
			this.assertSessionEpoch(key, epoch, sessionEpoch);
			await authenticateForCredential(connection, initialize, apiKey, signal);
			this.assertSessionEpoch(key, epoch, sessionEpoch);
			const omittedTools = initialize.agentCapabilities?.mcpCapabilities?.http === true
				? planToolProjection(tools)
				: tools.filter((tool) => tool.name !== PERMISSION_TOOL_NAME).map((tool) => ({ name: tool.name, reason: "Agent did not advertise MCP over HTTP" }));
			let mcpServer;
			if (tools.length > 0 && initialize.agentCapabilities?.mcpCapabilities?.http === true) {
				bridge = new PiMcpBridge({
					tools,
					onCall: (invocation) => this.requestPiTool(binding, invocation),
				});
				mcpServer = await bridge.start();
			}
			const mcpServers = mcpServer ? [mcpServer] : [];
			const piSessionId = key.startsWith("sid:") ? key.slice(4) : undefined;
			const saved = resumeState ?? (piSessionId ? this.sessionStore?.get(piSessionId) : undefined);
			if (saved?.cwd === cwd) {
				if (initialize.agentCapabilities?.sessionCapabilities?.resume) {
					try {
						const resumed = await connection.resumeSession(saved.acpSessionId, cwd, mcpServers, signal);
						session = { sessionId: saved.acpSessionId, ...resumed };
						restored = true;
					} catch {
						// Some Antigravity builds advertise the draft method before implementing it.
					}
				}
				if (!session && initialize.agentCapabilities?.loadSession === true) {
					try {
						const loaded = await connection.loadSession(saved.acpSessionId, cwd, mcpServers, signal);
						session = { sessionId: saved.acpSessionId, ...loaded };
						restored = true;
					} catch {
						// Fall back to a fresh session below.
					}
				}
				if (!session && piSessionId) {
					this.sessionStore?.remove(piSessionId);
				}
			}
			session ??= await connection.newSession(cwd, signal, mcpServers);
			this.assertSessionEpoch(key, epoch, sessionEpoch);
			const configuredMode = this.permissionMode;
			const configuredNativeShell = this.nativeShellMode;
			const hasPiBash = bridge?.hasTool("bash") === true;
			const preferPiBash = !denyNativeTools && configuredNativeShell === "prefer_pi" && hasPiBash;
			const mode = denyNativeTools && configuredMode !== "default" && supportsMode(session, "default")
				? "default"
				: preferPiBash && configuredMode === "yolo" && supportsMode(session, "auto_edit")
					? "auto_edit"
					: configuredMode;
			if (!supportsMode(session, mode)) {
				if (piSessionId) this.sessionStore?.remove(piSessionId);
				throw new AntigravityAcpError("protocol", `Antigravity ${restored ? "restored" : "new"} session did not advertise permission mode '${mode}'; refusing to prompt`);
			}
			if (sessionModes(session)?.currentModeId !== mode) await connection.setMode(session.sessionId, mode, signal);
			if (sessionModes(connection.getSessionState(session.sessionId))?.currentModeId !== mode) {
				throw new AntigravityAcpError("protocol", "Antigravity did not confirm the requested permission mode");
			}
			const currentModel = sessionModels(session)?.currentModelId;
			if (currentModel !== acpModelId) await connection.setModel(session.sessionId, acpModelId, signal);
			this.assertSessionEpoch(key, epoch, sessionEpoch);
			if (configuredMode !== this.permissionMode || configuredNativeShell !== this.nativeShellMode) {
				throw new AntigravityAcpError("protocol", "Permission mode changed during session setup; retry the turn");
			}
			const createdBinding: Binding = {
				key,
				cwd,
				connection,
				initialize,
				session,
				mode,
				expectedMode: mode,
				denyNativeTools,
				hasPiBash,
				preferPiBash,
				nativeExecuteRedirects: 0,
				inFlightNativeTools: new Map(),
				ignoredMcpToolCallIds: new Set(),
				seeding: false,
				seedReplyText: "",
				instructionsFingerprint: restored && saved ? saved.instructionsFingerprint : undefined,
				instructionsText: restored && resumeState ? resumeState.instructionsText : undefined,
				needsReconstruction: false,
				modelId: acpModelId,
				messageCount: restored && saved ? saved.messageCount : 0,
				historyFingerprint: restored && saved ? saved.historyFingerprint : messagesFingerprint([]),
				expectedAssistantFingerprint: restored ? saved?.expectedAssistantFingerprint : undefined,
				heldBack: restored && saved ? saved.heldBack ?? [] : [],
				deliveredCount: 0,
				deliveredFingerprint: messagesFingerprint([]),
				deliveredInstructionsFingerprint: undefined,
				deliveredInstructionsText: undefined,
				deliveredHeldBack: [],
				latestContext: undefined,
				writer,
				permission: undefined,
				pendingTools: new Map(),
				contextUsed: undefined,
				knownContext: restored ? (resumeState?.knownContext ?? saved?.knownContext) : undefined,
				inferences: 0,
				toolBatchTimer: undefined,
				bridge,
				toolFingerprint: piToolFingerprint(tools),
				omittedTools,
				turnCompletion: undefined,
				turnCompletionWaiters: new Set(),
				abortRequested: false,
				piSessionId,
				restored,
				health: new BindingHealthMonitor(this.healthPolicy),
				lastUsedAt: Date.now(),
				lastUsedSeq: ++this.usageSeq,
			};
			binding = createdBinding;
			this.bindingPromises.set(createdBinding, entryPromise);
			this.persistBinding(createdBinding);
			this.resolvedBindings.add(createdBinding);
			this.syncIdleCleanupTimer();
			void connection.process.exited.then(() => {
				cancelPermission(createdBinding);
				cancelPiTools(createdBinding, "Antigravity process exited before Pi returned the tool result");
				clearNativeToolTracking(createdBinding);
				this.resolvedBindings.delete(createdBinding);
				this.syncIdleCleanupTimer();
				void bridge?.close().catch(() => undefined);
				if (this.bindings.get(key) === entryPromise) this.bindings.delete(key);
			}).catch(() => undefined);
			return createdBinding;
		} catch (error) {
			await Promise.allSettled([connection.close(), bridge?.close() ?? Promise.resolve()]);
			if (session && !restored) removeExitedSessionFiles(connection, session.sessionId);
			throw error;
		}
	}

	private commitProgress(binding: Binding, assistantMessage?: Context["messages"][number]): void {
		if (binding.deliveredCount <= 0) return;
		binding.messageCount = binding.deliveredCount;
		binding.historyFingerprint = binding.deliveredFingerprint;
		if (binding.deliveredInstructionsFingerprint !== undefined) {
			binding.instructionsFingerprint = binding.deliveredInstructionsFingerprint;
			binding.instructionsText = binding.deliveredInstructionsText;
		}
		binding.expectedAssistantFingerprint = assistantMessage ? messageFingerprint(assistantMessage) : undefined;
		binding.heldBack = binding.deliveredHeldBack;
		this.persistBinding(binding);
	}

	private persistBinding(binding: Binding): void {
		if (!binding.piSessionId) return;
		if (binding.needsReconstruction || binding.health.hasPendingRotation()) {
			this.sessionStore?.remove(binding.piSessionId);
			return;
		}
		this.sessionStore?.save({
			piSessionId: binding.piSessionId,
			acpSessionId: binding.session.sessionId,
			acpModelId: binding.modelId,
			cwd: binding.cwd,
			messageCount: binding.messageCount,
			historyFingerprint: binding.historyFingerprint,
			...(binding.instructionsFingerprint !== undefined
				? { instructionsFingerprint: binding.instructionsFingerprint }
				: {}),
			...(binding.expectedAssistantFingerprint
				? { expectedAssistantFingerprint: binding.expectedAssistantFingerprint }
				: {}),
			...(binding.heldBack.length > 0 ? { heldBack: binding.heldBack } : {}),
			...(binding.knownContext !== undefined ? { knownContext: binding.knownContext } : {}),
			lastActive: Date.now(),
		});
	}

	private requestPiTool(
		binding: Binding | undefined,
		invocation: PiToolInvocation,
	): Promise<CallToolResult> {
		const batchWriter = binding?.writer;
		if (
			!binding ||
			invocation.signal?.aborted ||
			binding.seeding ||
			binding.denyNativeTools ||
			!batchWriter ||
			batchWriter.finished ||
			binding.permission ||
			binding.abortRequested
		) {
			return Promise.resolve({
				content: [{
					type: "text",
					text: binding?.seeding
						? "History restoration in progress; do not call tools. Reply with ACK."
						: binding?.denyNativeTools
							? "Tools are disabled for this request; answer directly without calling tools."
							: "Pi cannot accept this tool call in the current turn",
				}],
				isError: true,
			});
		}
		return new Promise<CallToolResult>((resolve) => {
			const workId = `mcp:${invocation.id}`;
			let release: (() => void) | undefined;
			let onAbort: (() => void) | undefined;
			let ended = false;
			const endWork = () => {
				if (ended) return;
				ended = true;
				binding.health?.onWorkEnd(workId, this.now());
			};
			try {
				binding.health?.onWorkStart(workId, this.now());
				release = binding.connection.holdPromptWatchdog(binding.session.sessionId);
				const held = release;
				binding.pendingTools.set(invocation.id, {
					invocation,
					resolve: (result) => {
						if (onAbort) invocation.signal?.removeEventListener("abort", onAbort);
						endWork();
						held();
						resolve(result);
					},
				});
				// End the slice that received this call; by the time the timer fires Pi may already
				// be streaming the continuation through a newer writer.
				batchWriter.toolCall(invocation.id, invocation.name, invocation.arguments);
				if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
				const batchTimer = setTimeout(() => {
					if (binding.toolBatchTimer === batchTimer) binding.toolBatchTimer = undefined;
					endSlice(binding, batchWriter, "toolUse");
				}, TOOL_BATCH_MS);
				binding.toolBatchTimer = batchTimer;
				binding.toolBatchTimer.unref();
				if (invocation.signal) {
					onAbort = () => {
						if (!binding.pendingTools.has(invocation.id)) return;
						if (!batchWriter.finished) {
							if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
							binding.toolBatchTimer = undefined;
							endSlice(binding, batchWriter, "toolUse");
						}
						cancelPiTools(binding, "Antigravity MCP tool request ended before Pi returned the tool result");
					};
					invocation.signal.addEventListener("abort", onAbort, { once: true });
					if (invocation.signal.aborted) onAbort();
				}
			} catch {
				if (onAbort) invocation.signal?.removeEventListener("abort", onAbort);
				binding.pendingTools.delete(invocation.id);
				endWork();
				release?.();
				resolve({ content: [{ type: "text", text: "Pi could not accept the tool call" }], isError: true });
			}
		});
	}

	private requestPermission(
		binding: Binding | undefined,
		request: RequestPermissionRequest,
	): Promise<RequestPermissionResponse> {
		if (
			!binding ||
			binding.seeding ||
			binding.denyNativeTools ||
			binding.abortRequested ||
			request.sessionId !== binding.session.sessionId
		) {
			return Promise.resolve({ outcome: { outcome: "cancelled" } });
		}
		if (binding.preferPiBash && isNativeExecutePermission(request)) {
			binding.nativeExecuteRedirects += 1;
			if (this.toolActivityMode !== "off" && binding.writer && !binding.writer.finished) {
				binding.writer.thinking("\n[Antigravity native shell blocked -> use Pi bash (pi_bash)]\n");
			}
			return Promise.resolve(selectPermissionOption(request.options, ["reject_once", "reject_always"]));
		}
		// Wire mode was downgraded from yolo to auto_edit solely to intercept native execute;
		// preserve yolo semantics for all non-execute requests (including pi-bridge MCP calls).
		if (binding.preferPiBash && this.permissionMode === "yolo" && binding.mode !== "yolo") {
			return Promise.resolve(selectPermissionOption(request.options, ["allow_once", "allow_always"]));
		}
		if (!binding.writer || binding.writer.finished || binding.permission) {
			return Promise.resolve({ outcome: { outcome: "cancelled" } });
		}
		const id = crypto.randomUUID();
		const workId = `perm:${id}`;
		return new Promise<RequestPermissionResponse>((resolve) => {
			let settled = false;
			const finish = (response: RequestPermissionResponse) => {
				if (settled) return;
				settled = true;
				binding.health?.onWorkEnd(workId, this.now());
				resolve(response);
			};
			binding.health?.onWorkStart(workId, this.now());
			const timer = setTimeout(() => {
				if (binding.permission?.id !== id) return;
				binding.permission = undefined;
				finish({ outcome: { outcome: "cancelled" } });
			}, PERMISSION_TIMEOUT_MS);
			timer.unref();
			binding.permission = { id, request, resolve: finish, timer };
			try {
				binding.writer?.toolCall(id, PERMISSION_TOOL_NAME, { requestId: id });
				// This ends the slice, including any Pi tool calls still in the batching window.
				if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
				binding.toolBatchTimer = undefined;
				if (binding.writer) endSlice(binding, binding.writer, "toolUse");
			} catch {
				clearTimeout(timer);
				if (binding.permission?.id === id) binding.permission = undefined;
				finish({ outcome: { outcome: "cancelled" } });
			}
		});
	}

	private consumeUpdate(binding: Binding | undefined, notification: SessionNotification): void {
		if (!binding || notification.sessionId !== binding.session.sessionId) return;
		const expectedMode = binding.seeding ? binding.expectedMode : this.desiredBindingMode(binding, binding.denyNativeTools);
		if ((notification.update.sessionUpdate === "config_option_update" || notification.update.sessionUpdate === "current_mode_update") &&
			this.confirmedMode(binding) !== expectedMode) {
			binding.writer?.fail(new AntigravityAcpError("protocol", "Antigravity changed the permission mode unexpectedly; session closed"), false);
			void this.invalidateBinding(binding).catch(() => undefined);
			return;
		}
		if (binding.seeding) {
			for (const activity of mapSessionUpdate(notification)) {
				if (activity.type === "text" && binding.seedReplyText.length < 2_048) {
					binding.seedReplyText += activity.delta.slice(0, 2_048 - binding.seedReplyText.length);
				}
			}
			return;
		}
		const now = this.now();
		binding.health.onSessionUpdate(notification.update, now);
		trackInFlightNativeTool(binding, notification.update, now);
		if (!binding.writer) return;
		for (const activity of mapSessionUpdate(notification)) {
			if (activity.type === "text") binding.writer.text(activity.delta);
			else if (activity.type === "thought") binding.writer.thinking(activity.delta);
			else if (activity.type === "plan") binding.writer.thinking(activity.text);
			else if (activity.type === "tool") {
				if (this.toolActivityMode === "full") {
					binding.writer.thinking(activity.text);
				} else if (this.toolActivityMode === "compact" && !activity.isUpdate) {
					binding.writer.thinking(activity.compactText);
				}
			} else if (activity.type === "usage") {
				binding.contextUsed = activity.used;
				if (activity.used > 0) binding.knownContext = activity.used;
				binding.inferences += 1;
				if (!binding.writer.finished) binding.writer.message.usage.totalTokens = activity.used;
			}
		}
	}

	private async dropBinding(key: string, binding: Binding, removeSaved = false): Promise<void> {
		this.resolvedBindings.delete(binding);
		this.syncIdleCleanupTimer();
		const entryPromise = this.bindingPromises.get(binding);
		const current = this.bindings.get(key);
		const isCurrent = current !== undefined && (entryPromise
			? entryPromise === current
			: (await current.catch(() => undefined)) === binding && this.bindings.get(key) === current);
		if (isCurrent) {
			this.bindings.delete(key);
		}
		// process.exited may have already deleted the map entry on 502/timeout; still remove the poisoned saved mapping.
		if (removeSaved && binding.piSessionId && (isCurrent || current === undefined)) {
			this.sessionStore?.remove(binding.piSessionId);
		}
		cancelPermission(binding);
		cancelPiTools(binding, "Antigravity session closed before Pi returned the tool result");
		clearNativeToolTracking(binding);
		await Promise.allSettled([binding.connection.close(), binding.bridge?.close() ?? Promise.resolve()]);
		const shouldRemoveConversation =
			!binding.piSessionId ||
			(removeSaved && this.sessionStore?.get(binding.piSessionId)?.acpSessionId !== binding.session.sessionId);
		if (shouldRemoveConversation) {
			removeExitedSessionFiles(binding.connection, binding.session.sessionId);
		}
	}

	private touchBinding(binding: Binding): void {
		binding.lastUsedAt = Date.now();
		binding.lastUsedSeq = ++this.usageSeq;
	}

	private isBindingIdle(binding: Binding): boolean {
		return (
			binding.turnCompletion === undefined &&
			binding.permission === undefined &&
			binding.pendingTools.size === 0 &&
			!this.queues.has(binding.key) &&
			(this.busyKeys.get(binding.key) ?? 0) === 0
		);
	}

	private syncIdleCleanupTimer(forceStop = false): void {
		if (forceStop || this.disposed || this.resolvedBindings.size === 0) {
			if (this.idleCleanupTimer) {
				clearInterval(this.idleCleanupTimer);
				this.idleCleanupTimer = undefined;
			}
			return;
		}
		if (this.idleCleanupTimer) return;
		const intervalMs = Math.max(10, Math.min(Math.floor(this.idleMs / 2), 30_000));
		this.idleCleanupTimer = setInterval(() => {
			void this.evictExpiredBindings();
		}, intervalMs);
		this.idleCleanupTimer.unref();
	}

	private runEviction(task: () => Promise<void>): Promise<void> {
		const next = this.evictionQueue.then(task, task);
		this.evictionQueue = next.catch(() => undefined);
		return next;
	}

	private evictExpiredBindings(): Promise<void> {
		return this.runEviction(async () => {
			if (this.disposed) return;
			const now = Date.now();
			const expired = [...this.resolvedBindings].filter(
				(binding) => this.isBindingIdle(binding) && now - binding.lastUsedAt >= this.idleMs,
			);
			await Promise.all(
				expired.map((binding) =>
					this.dropBinding(binding.key, binding, binding.needsReconstruction || binding.health.hasPendingRotation()),
				),
			);
		});
	}

	private evictForCapacity(): Promise<void> {
		return this.runEviction(async () => {
			if (this.disposed || this.bindings.size <= this.maxBindings) return;
			const excess = this.bindings.size - this.maxBindings;
			const candidates = [...this.resolvedBindings]
				.filter((binding) => this.isBindingIdle(binding))
				.sort((left, right) => left.lastUsedAt - right.lastUsedAt || left.lastUsedSeq - right.lastUsedSeq)
				.slice(0, excess);
			await Promise.all(
				candidates.map((binding) =>
					this.dropBinding(binding.key, binding, binding.needsReconstruction || binding.health.hasPendingRotation()),
				),
			);
		});
	}

	private confirmedMode(binding: Binding): string | undefined {
		return sessionModes(binding.connection.getSessionState(binding.session.sessionId))?.currentModeId;
	}

	private shouldPreferPiBash(
		binding: Pick<Binding, "hasPiBash" | "denyNativeTools">,
		denyNativeTools = binding.denyNativeTools,
	): boolean {
		return !denyNativeTools && this.nativeShellMode === "prefer_pi" && binding.hasPiBash;
	}

	private desiredBindingMode(binding: Binding, denyNativeTools = binding.denyNativeTools): PermissionMode {
		const state = binding.connection.getSessionState(binding.session.sessionId) ?? binding.session;
		if (denyNativeTools && this.permissionMode !== "default" && supportsMode(state, "default")) {
			return "default";
		}
		if (
			this.shouldPreferPiBash(binding, denyNativeTools) &&
			this.permissionMode === "yolo" &&
			supportsMode(state, "auto_edit")
		) {
			return "auto_edit";
		}
		return this.permissionMode;
	}

	private async invalidateBinding(binding: Binding): Promise<void> {
		if (binding.turnCompletion) abortTurn(binding);
		await this.dropBinding(binding.key, binding, true);
	}

	private createConnection(options: AntigravityConnectionOptions): AntigravityAcpConnection {
		this.assertActive();
		const connection = this.connectionFactory(options);
		this.activeConnections.add(connection);
		void connection.process.exited.then(() => this.activeConnections.delete(connection)).catch(() => undefined);
		return connection;
	}

	private sessionEpoch(key: string): number {
		return this.sessionEpochs.get(key) ?? 0;
	}

	private bumpSessionEpoch(key: string): void {
		this.sessionEpochs.set(key, this.sessionEpoch(key) + 1);
	}

	private retainBusyKey(key: string): void {
		this.busyKeys.set(key, (this.busyKeys.get(key) ?? 0) + 1);
	}

	private releaseBusyKey(key: string): void {
		const count = this.busyKeys.get(key) ?? 0;
		if (count <= 1) this.busyKeys.delete(key);
		else this.busyKeys.set(key, count - 1);
	}

	private assertSessionEpoch(key: string, epoch: number, sessionEpoch: number): void {
		this.assertEpoch(epoch);
		if (this.sessionEpoch(key) !== sessionEpoch) {
			throw new AntigravityAcpError("process_exit", "Antigravity session was closed during setup");
		}
	}

	private assertEpoch(epoch: number): void {
		this.assertActive();
		if (epoch !== this.bindingEpoch) throw new AntigravityAcpError("process_exit", "Antigravity session was closed during setup");
	}

	private assertActive(): void {
		if (this.disposed) throw new AntigravityAcpError("process_exit", "Antigravity ACP runtime is closed");
	}
}

function positiveInt(value: number | string | undefined, fallback: number, minimum = 1): number {
	if (value === undefined || value === "") return fallback;
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isFinite(parsed) && parsed >= minimum ? Math.floor(parsed) : fallback;
}

async function authenticateForCredential(
	connection: AntigravityAcpConnection,
	initialize: InitializeResponse,
	apiKey: string | undefined,
	signal?: AbortSignal,
): Promise<void> {
	if (!apiKey || apiKey === MANAGED_AUTH_MARKER) return;
	const method = initialize.authMethods?.find((candidate) => {
		const meta = candidate._meta as Record<string, unknown> | null | undefined;
		return "api-key" in (meta ?? {}) || /api key/iu.test(candidate.name);
	});
	if (!method) throw new AntigravityAcpError("auth", "Antigravity ACP did not advertise API-key authentication");
	await connection.authenticate({ methodId: method.id, _meta: { "api-key": apiKey } }, signal);
}

function adaptBlocksToCapabilities(blocks: ContentBlock[], initialize: InitializeResponse): ContentBlock[] {
	const capabilities = initialize.agentCapabilities?.promptCapabilities;
	const output: ContentBlock[] = [];
	for (const block of blocks) {
		if (block.type === "image" && capabilities?.image !== true) {
			throw new AntigravityAcpError("invalid_input", "This Antigravity ACP runtime did not advertise image input");
		}
		if (block.type === "resource" && capabilities?.embeddedContext !== true) {
			const resource = block.resource;
			if ("text" in resource) output.push({ type: "text", text: resource.text });
			continue;
		}
		output.push(block);
	}
	return output;
}

function lastHistoryContextTokens(messages: Context["messages"], model: AntigravityModel): number | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (
			!message ||
			message.role !== "assistant" ||
			message.stopReason === "error" ||
			message.stopReason === "aborted" ||
			(message.api !== model.api && message.provider !== model.provider)
		) {
			continue;
		}
		const usage = message.usage;
		if (!usage) continue;
		const tokens = usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
		if (tokens > 0) return tokens;
	}
	return undefined;
}

function notifyTurnCompletionWaiters(binding: Binding): void {
	if (binding.turnCompletionWaiters.size === 0) return;
	const waiters = [...binding.turnCompletionWaiters];
	binding.turnCompletionWaiters.clear();
	for (const wake of waiters) {
		wake();
	}
}

function endSlice(binding: Binding, writer: PiEventWriter, reason: "stop" | "length" | "toolUse"): void {
	if (!writer.finished && writer.message.usage.totalTokens === 0 && binding.knownContext !== undefined) {
		writer.message.usage.totalTokens = binding.knownContext;
	}
	writer.done(reason);
}

function writerReplyText(writer: PiEventWriter): string {
	return writer.message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

function hasTrailingUnseparatedText(writer: PiEventWriter): boolean {
	for (let index = writer.message.content.length - 1; index >= 0; index--) {
		const block = writer.message.content[index];
		if (block?.type === "text" && block.text.length > 0) {
			return !block.text.endsWith("\n");
		}
	}
	return false;
}

function adaptPromptToCapabilities(parts: PromptParts, initialize: InitializeResponse): PromptParts {
	return {
		...parts,
		seedPrompts: parts.seedPrompts.map((seed) => adaptBlocksToCapabilities(seed, initialize)),
		prompt: adaptBlocksToCapabilities(parts.prompt, initialize),
	};
}

function hasUsableLocalAuth(health: AntigravityAuthHealth): boolean {
	return health.status === "api-key-env" || health.status === "oauth-refreshable";
}

function supportsMode(session: SessionState, mode: PermissionMode): boolean {
	return sessionModes(session)?.availableModes.some((candidate) => candidate.id === mode) === true;
}

function selectSeedPermissionMode(binding: Binding): PermissionMode | undefined {
	if (binding.mode === "default") return undefined;
	const state = binding.connection.getSessionState(binding.session.sessionId) ?? binding.session;
	return supportsMode(state, "default") ? "default" : undefined;
}

function permissionView(permission: PendingPermission): PermissionView {
	const call = permission.request.toolCall;
	const details = {
		kind: call.kind,
		locations: call.locations,
		content: call.content,
		rawInput: call.rawInput,
	};
	const visibleDetails = JSON.stringify(details, null, 2).slice(0, 8_000);
	return {
		id: permission.id,
		title: `${call.title ?? "Antigravity requests permission"}\n\n${visibleDetails}`,
		options: permission.request.options.map((option) => ({
			id: option.optionId,
			label: option.name,
			kind: option.kind,
		})),
	};
}

function findPermissionResult(
	context: Context,
	requestId: string,
): { message: ToolResultMessage; result: PermissionToolResult } | undefined {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (
			message?.role !== "toolResult" ||
			message.toolName !== PERMISSION_TOOL_NAME ||
			message.toolCallId !== requestId
		) {
			continue;
		}
		const details = message.details as Partial<PermissionToolResult> | undefined;
		if (
			details?.kind === PERMISSION_RESULT_KIND &&
			details.requestId === requestId &&
			typeof details.cancelled === "boolean"
		) {
			return { message, result: details as PermissionToolResult };
		}
		// A missing/disabled tool or malformed output is an immediate denial,
		// never an implicit approval and never a hung ACP request.
		return {
			message,
			result: {
				kind: PERMISSION_RESULT_KIND,
				requestId,
				cancelled: true,
			},
		};
	}
	return undefined;
}

function messagesFingerprint(messages: Context["messages"]): string {
	const fingerprints = messages.map(messageFingerprint);
	return createHash("sha256").update(fingerprints.join("\n")).digest("hex");
}

function messageFingerprint(message: Context["messages"][number]): string {
	let value: unknown;
	if (message.role === "user") {
		value = { role: message.role, content: message.content };
	} else if (message.role === "assistant") {
		value = {
			role: message.role,
			provider: message.provider,
			model: message.model,
			content: message.content,
		};
	} else if (message.role === "system") {
		value = {
			role: message.role,
			content: message.content,
			sections: message.sections,
			toolsAdded: message.toolsAdded,
			toolsRemoved: message.toolsRemoved,
		};
	} else {
		value = {
			role: message.role,
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			content: message.content,
			isError: message.isError,
		};
	}
	return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.filter(([, child]) => child !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function findToolResult(
	context: Context,
	toolCallId: string,
	toolName: string,
): ToolResultMessage | undefined {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (
			message?.role === "toolResult" &&
			message.toolCallId === toolCallId &&
			message.toolName === toolName
		) {
			return message;
		}
	}
	return undefined;
}

function toMcpToolResult(message: ToolResultMessage): CallToolResult {
	return {
		content: message.content.map((block) =>
			block.type === "text"
				? { type: "text" as const, text: block.text }
				: { type: "image" as const, data: block.data, mimeType: block.mimeType },
		),
		isError: message.isError,
	};
}

function heldBackMessages(context: Context, fingerprints: readonly string[]): Context["messages"] {
	if (fingerprints.length === 0) return [];
	const wanted = new Set(fingerprints);
	const matched: Context["messages"] = [];
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (!message || message.role === "system" || message.role === "assistant") continue;
		const fingerprint = messageFingerprint(message);
		if (!wanted.has(fingerprint)) continue;
		wanted.delete(fingerprint);
		matched.unshift(message);
	}
	return matched;
}

function conversationMessages(messages: Context["messages"]): Context["messages"] {
	return messages.filter((message) => message.role !== "system");
}

function contextIndexAfterNonSystem(messages: Context["messages"], count: number): number {
	if (count <= 0) return 0;
	let seen = 0;
	for (let index = 0; index < messages.length; index++) {
		if (messages[index]?.role === "system") continue;
		seen += 1;
		if (seen === count) return index + 1;
	}
	return messages.length;
}

function undeliveredSince(
	messages: Context["messages"],
	boundary: number,
	delivered: Set<Context["messages"][number]>,
): Context["messages"] {
	return messages
		.slice(boundary)
		.filter((message) => message.role !== "system" && message.role !== "assistant" && !delivered.has(message));
}

function mcpToolResultBytes(result: CallToolResult): number {
	let total = 0;
	for (const block of result.content) {
		if (total > 0) total += 1;
		if (block.type === "text") total += Buffer.byteLength(block.text, "utf8");
		else if (block.type === "image") total += Buffer.byteLength(block.data, "utf8");
		else total += Buffer.byteLength(JSON.stringify(block), "utf8");
	}
	return total;
}

function selectInlineCarrier<T extends { message: ToolResultMessage | undefined }>(
	results: readonly T[],
	undelivered: Context["messages"],
): { carrier: T; attached: CallToolResult } | undefined {
	if (undelivered.length === 0 || results.length === 0) return undefined;
	const ordered = [
		...results.filter(({ message }) => !message?.isError).reverse(),
		...results.filter(({ message }) => Boolean(message?.isError)).reverse(),
	];
	for (const candidate of ordered) {
		if (!candidate.message) continue;
		const attached = attachUndelivered(toMcpToolResult(candidate.message), undelivered);
		if (mcpToolResultBytes(attached) <= MAX_INLINE_MCP_CARRIER_BYTES) {
			return { carrier: candidate, attached };
		}
	}
	return undefined;
}

function attachUndelivered(result: CallToolResult, messages: Context["messages"]): CallToolResult {
	const content: CallToolResult["content"] = [
		...result.content,
		{
			type: "text",
			text: `[Pi delivered ${messages.length} message(s) while this tool ran. They are not tool output.]`,
		},
	];
	for (const message of messages) {
		const rendered = renderHistoryMessage(message, "attached");
		if (rendered) content.push({ type: "text", text: rendered });
		if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) {
			continue;
		}
		for (const block of message.content) {
			if (block.type === "image") {
				content.push({ type: "image", data: block.data, mimeType: block.mimeType });
			}
		}
	}
	return { ...result, content };
}

function cancelPermission(binding: Binding): void {
	if (!binding.permission) return;
	clearTimeout(binding.permission.timer);
	binding.permission.resolve({ outcome: { outcome: "cancelled" } });
	binding.permission = undefined;
}

function hashText(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function abortTurn(binding: Binding): void {
	binding.abortRequested = true;
	cancelPermission(binding);
	cancelPiTools(binding, "Pi turn was aborted before returning the tool result");
	clearNativeToolTracking(binding);
}

async function waitForPreviousTurn(
	previous: Promise<void>,
	binding: Binding,
	signal?: AbortSignal,
): Promise<void> {
	if (!signal) {
		await previous;
		return;
	}
	if (signal.aborted) {
		if (binding.turnCompletion && (binding.writer?.finished ?? true)) {
			void cancelActiveBindingTurn(binding);
		}
		throw abortError();
	}
	await new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			if (binding.turnCompletion && (binding.writer?.finished ?? true)) {
				void cancelActiveBindingTurn(binding);
			}
			reject(abortError());
		};
		signal.addEventListener("abort", onAbort, { once: true });
		previous.then(
			() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

async function cancelActiveBindingTurn(binding: Binding): Promise<void> {
	const completion = binding.turnCompletion;
	if (!completion) return;
	abortTurn(binding);
	void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		completion,
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, 1_500);
			timer.unref?.();
		}),
	]);
	clearTimeout(timer);
}

function cancelPiTools(binding: Binding, reason: string): void {
	if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
	binding.toolBatchTimer = undefined;
	for (const pending of binding.pendingTools.values()) {
		pending.resolve({ content: [{ type: "text", text: reason }], isError: true });
	}
	binding.pendingTools.clear();
}

function isMcpToolCall(meta: unknown, title?: string): boolean {
	if (meta && typeof meta === "object") {
		const record = meta as Record<string, unknown>;
		if (record.is_mcp_tool_call === true) return true;
		if (record.mcp && typeof record.mcp === "object") return true;
	}
	if (typeof title === "string" && (/^pi-bridge_/u.test(title) || /\bcall_mcp_tool\b/iu.test(title))) {
		return true;
	}
	return false;
}

function isNativeExecutePermission(request: RequestPermissionRequest): boolean {
	const call = request.toolCall;
	if (!call) return false;
	if (isMcpToolCall((call as { _meta?: unknown })._meta, call.title ?? undefined)) return false;
	if (call.kind === "execute") return true;
	return typeof call.title === "string" && /\brun_command\b/iu.test(call.title);
}

function selectPermissionOption(
	options: RequestPermissionRequest["options"],
	preferredKinds: readonly string[],
): RequestPermissionResponse {
	for (const kind of preferredKinds) {
		const match = options.find((option) => option.kind === kind);
		if (match) {
			return { outcome: { outcome: "selected", optionId: match.optionId } };
		}
	}
	return { outcome: { outcome: "cancelled" } };
}

function trackInFlightNativeTool(
	binding: Binding,
	update: SessionNotification["update"],
	now: number,
): void {
	if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
	const id = update.toolCallId;
	if (!id || !binding.inFlightNativeTools || !binding.ignoredMcpToolCallIds) return;
	const terminal = update.status === "completed" || update.status === "failed";
	if (terminal) {
		binding.inFlightNativeTools.delete(id);
		binding.ignoredMcpToolCallIds.delete(id);
		return;
	}
	const meta = (update as { _meta?: unknown })._meta;
	const title = typeof update.title === "string" ? update.title : undefined;
	if (isMcpToolCall(meta, title)) {
		binding.inFlightNativeTools.delete(id);
		binding.ignoredMcpToolCallIds.add(id);
		return;
	}
	if (binding.ignoredMcpToolCallIds.has(id)) return;
	const cleanTitle = (title ?? id).replace(/\s+/gu, " ").trim().slice(0, 120) || "tool";
	const existing = binding.inFlightNativeTools.get(id);
	if (existing) {
		if (title) existing.title = cleanTitle;
		if (update.kind) existing.kind = update.kind;
		return;
	}
	if (update.sessionUpdate === "tool_call" || update.status === "pending" || update.status === "in_progress") {
		binding.inFlightNativeTools.set(id, {
			title: cleanTitle,
			...(update.kind ? { kind: update.kind } : {}),
			startedAt: now,
		});
	}
}

function clearNativeToolTracking(binding: Binding): void {
	binding.inFlightNativeTools?.clear();
	binding.ignoredMcpToolCallIds?.clear();
}

async function raceAuthentication<T>(
	step: Promise<T>,
	authentication: Promise<void>,
): Promise<{ authenticated: true } | { authenticated: false; value: T }> {
	return Promise.race([
		step.then((value) => ({ authenticated: false as const, value })),
		authentication.then(() => ({ authenticated: true as const })),
	]);
}

function removeExitedSessionFiles(
	connection: AntigravityAcpConnection,
	sessionId: string | undefined,
): void {
	if (sessionId && !connection.process.alive) removeConversation(sessionId);
}

function isConnectionDead(connection: AntigravityAcpConnection): boolean {
	return connection.closed === true || !connection.process.alive;
}

function isAbort(error: unknown): boolean {
	return error instanceof AntigravityAcpError
		? error.code === "aborted"
		: error instanceof DOMException && error.name === "AbortError";
}
