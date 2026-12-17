import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import path from "node:path";

import { AntigravityAcpError } from "./errors.js";

export const DEFAULT_SLOW_INFERENCE_MS = 120_000;
export const DEFAULT_SLOW_INFERENCE_STREAK = 2;
export const DEFAULT_ROTATION_COOLDOWN_MS = 600_000;

const RECENT_INFERENCE_LIMIT = 5;
const MAX_LEDGER_ENTRIES = 256;
const NATIVE_VIEW_FILE_TITLE = /\bview_file\b/iu;
const MCP_TOOL_TITLE = /\bcall_mcp_tool\b/iu;
const HEAVY_BINARY_EXTENSION = /\.(?:pdf|mp4|mov|webm|mkv|avi|mp3|wav|m4a|flac|ogg)$/iu;
const GATEWAY_STATUS_PATTERN =
	/\b(?:HTTP\s*(?:502|504)|Error\s*(?:502|504)|502\s+Bad\s+Gateway|504\s+Gateway\s+Timeout)\b|The model is currently unreachable/iu;
const MODEL_GATEWAY_PATTERN =
	/\b(?:502|504)\b|Bad Gateway|Gateway Timeout|The model is currently unreachable/iu;
const BUSY_TIMEOUT_PATTERN = /no tool\/permission progress/iu;
const MODEL_TIMEOUT_MS_PATTERN = /no progress for (\d+)ms/iu;

export interface SessionHealthPolicy {
	readonly slowInferenceThresholdMs: number;
	readonly slowInferenceStreak: number;
	readonly rotationCooldownMs: number;
}

export interface SessionHealthPolicyOptions {
	slowInferenceThresholdMs?: number | undefined;
	slowInferenceStreak?: number | undefined;
	rotationCooldownMs?: number | undefined;
}

export type InferenceClockState =
	| { phase: "idle" }
	| { phase: "inferring"; startedAt: number; accumulatedMs: number }
	| { phase: "paused_for_work"; accumulatedMs: number; activeWork: Set<string> };

export interface SessionPollution {
	readonly kind: "native-binary";
	readonly file: string;
}

export interface BindingHealthSnapshot {
	inferences: number;
	lastInferenceMs?: number;
	recentInferenceMs: number[];
	maxInferenceMs?: number;
	consecutiveSlowInferences: number;
	pollution?: string;
	pendingRotation?: boolean;
}

export interface RotationLedgerEntry {
	count: number;
	lastRotatedAt: number;
	lastAutoRotatedAt?: number;
	lastReason?: string;
	lastSessionId?: string;
}

export interface RotationLedgerSnapshot {
	total: number;
	entries: Array<{
		key: string;
		count: number;
		lastReason: string;
		lastSessionId: string;
		lastRotatedAt: string;
	}>;
}

export type RotationDecision =
	| { rotate: false; reason?: string; deferredByCooldown?: boolean }
	| { rotate: true; reason: string };

export function resolveSessionHealthPolicy(
	options?: SessionHealthPolicyOptions,
	env: NodeJS.ProcessEnv = process.env,
): SessionHealthPolicy {
	return {
		slowInferenceThresholdMs: boundedInt(
			options?.slowInferenceThresholdMs ?? env.PI_ANTIGRAVITY_SLOW_INFERENCE_MS,
			DEFAULT_SLOW_INFERENCE_MS,
			1,
		),
		slowInferenceStreak: boundedInt(
			options?.slowInferenceStreak ?? env.PI_ANTIGRAVITY_SLOW_INFERENCE_STREAK,
			DEFAULT_SLOW_INFERENCE_STREAK,
			1,
		),
		rotationCooldownMs: boundedInt(
			options?.rotationCooldownMs ?? env.PI_ANTIGRAVITY_ROTATION_COOLDOWN_MS,
			DEFAULT_ROTATION_COOLDOWN_MS,
			0,
		),
	};
}

export class BindingHealthMonitor {
	private clock: InferenceClockState = { phase: "idle" };
	private stepRecordedInPrompt = false;
	private _inferences = 0;
	private _lastInferenceMs: number | undefined;
	private readonly _recentInferenceMs: number[] = [];
	private _maxInferenceMs: number | undefined;
	private _consecutiveSlowInferences = 0;
	private _pollution: SessionPollution | undefined;
	private readonly nativeViewFileCallIds = new Set<string>();
	private readonly pendingNativeBinaryCalls = new Map<string, string>();

	constructor(readonly policy: SessionHealthPolicy) {}

	get clockState(): InferenceClockState {
		return this.clock;
	}

	get inferences(): number {
		return this._inferences;
	}

	get lastInferenceMs(): number | undefined {
		return this._lastInferenceMs;
	}

	get recentInferenceMs(): readonly number[] {
		return this._recentInferenceMs;
	}

	get maxInferenceMs(): number | undefined {
		return this._maxInferenceMs;
	}

	get consecutiveSlowInferences(): number {
		return this._consecutiveSlowInferences;
	}

	get pollution(): SessionPollution | undefined {
		return this._pollution;
	}

	onPromptStart(now: number): void {
		this.clock = { phase: "inferring", startedAt: now, accumulatedMs: 0 };
		this.stepRecordedInPrompt = false;
		this.nativeViewFileCallIds.clear();
		this.pendingNativeBinaryCalls.clear();
	}

	onWorkStart(workId: string, now: number): void {
		if (this.clock.phase === "idle") return;
		if (this.clock.phase === "paused_for_work") {
			this.clock.activeWork.add(workId);
			return;
		}
		const elapsed = Math.max(0, now - this.clock.startedAt);
		this.clock = {
			phase: "paused_for_work",
			accumulatedMs: this.clock.accumulatedMs + elapsed,
			activeWork: new Set([workId]),
		};
	}

	onWorkEnd(workId: string, now: number): void {
		if (this.clock.phase !== "paused_for_work") return;
		this.clock.activeWork.delete(workId);
		if (this.clock.activeWork.size === 0) {
			this.clock = {
				phase: "inferring",
				startedAt: now,
				accumulatedMs: this.clock.accumulatedMs,
			};
		}
	}

	onInferenceComplete(now: number): void {
		if (this.clock.phase === "idle") return;
		const stepMs = this.currentStepMs(now);
		this.recordStep(stepMs);
		this.stepRecordedInPrompt = true;
		this.clock =
			this.clock.phase === "inferring"
				? { phase: "inferring", startedAt: now, accumulatedMs: 0 }
				: { phase: "paused_for_work", accumulatedMs: 0, activeWork: this.clock.activeWork };
	}

	onSessionUpdate(update: SessionNotification["update"], now: number): void {
		if (update.sessionUpdate === "usage_update") {
			// agy emits used === 0 during session setup; only post-inference updates carry positive used tokens.
			if (update.used > 0) this.onInferenceComplete(now);
			return;
		}
		if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
		const workId = `native:${update.toolCallId}`;
		const terminal = update.status === "completed" || update.status === "failed";
		if (terminal) {
			this.onWorkEnd(workId, now);
		} else if (
			update.sessionUpdate === "tool_call" ||
			update.status === "pending" ||
			update.status === "in_progress"
		) {
			this.onWorkStart(workId, now);
		}
		this.trackNativeBinaryViewFile(update);
	}

	onPromptEnd(now: number, options?: { recordFallback?: boolean }): void {
		const recordFallback = options?.recordFallback ?? true;
		if (recordFallback && this.clock.phase !== "idle" && !this.stepRecordedInPrompt) {
			this.recordStep(this.currentStepMs(now));
		}
		if (recordFallback && !this._pollution && this.pendingNativeBinaryCalls.size > 0) {
			const firstFile = this.pendingNativeBinaryCalls.values().next().value;
			if (firstFile) this._pollution = { kind: "native-binary", file: firstFile };
		}
		this.pendingNativeBinaryCalls.clear();
		this.nativeViewFileCallIds.clear();
		this.stepRecordedInPrompt = false;
		this.clock = { phase: "idle" };
	}

	hasPendingRotation(): boolean {
		return (
			this._pollution !== undefined ||
			this._consecutiveSlowInferences >= this.policy.slowInferenceStreak
		);
	}

	snapshot(needsReconstruction = false): BindingHealthSnapshot {
		const pendingRotation = needsReconstruction || this.hasPendingRotation();
		return {
			inferences: this._inferences,
			...(this._lastInferenceMs !== undefined ? { lastInferenceMs: this._lastInferenceMs } : {}),
			recentInferenceMs: [...this._recentInferenceMs],
			...(this._maxInferenceMs !== undefined ? { maxInferenceMs: this._maxInferenceMs } : {}),
			consecutiveSlowInferences: this._consecutiveSlowInferences,
			...(this._pollution ? { pollution: `${this._pollution.kind}:${this._pollution.file}` } : {}),
			...(pendingRotation ? { pendingRotation: true } : {}),
		};
	}

	private currentStepMs(now: number): number {
		if (this.clock.phase === "inferring") {
			return Math.round(this.clock.accumulatedMs + Math.max(0, now - this.clock.startedAt));
		}
		if (this.clock.phase === "paused_for_work") {
			return Math.round(this.clock.accumulatedMs);
		}
		return 0;
	}

	private recordStep(stepMs: number): void {
		this._inferences += 1;
		this._lastInferenceMs = stepMs;
		this._maxInferenceMs = this._maxInferenceMs === undefined ? stepMs : Math.max(this._maxInferenceMs, stepMs);
		this._recentInferenceMs.push(stepMs);
		if (this._recentInferenceMs.length > RECENT_INFERENCE_LIMIT) {
			this._recentInferenceMs.shift();
		}
		if (stepMs >= this.policy.slowInferenceThresholdMs) {
			this._consecutiveSlowInferences += 1;
		} else {
			this._consecutiveSlowInferences = 0;
		}
	}

	private trackNativeBinaryViewFile(
		update: Extract<SessionNotification["update"], { sessionUpdate: "tool_call" | "tool_call_update" }>,
	): void {
		const id = update.toolCallId;
		const title = typeof update.title === "string" ? update.title : undefined;
		if (title !== undefined) {
			if (isNativeViewFileTitle(title)) {
				this.nativeViewFileCallIds.add(id);
			} else if (MCP_TOOL_TITLE.test(title)) {
				this.nativeViewFileCallIds.delete(id);
				this.pendingNativeBinaryCalls.delete(id);
				return;
			}
		}
		const isNativeViewFile = this.nativeViewFileCallIds.has(id);
		if (isNativeViewFile) {
			const binaryFile = findHeavyBinaryBasename(update.locations, update.rawInput);
			if (binaryFile) {
				if (update.status === "failed") {
					this.pendingNativeBinaryCalls.delete(id);
				} else if (update.status === "completed") {
					this.pendingNativeBinaryCalls.delete(id);
					this._pollution ??= { kind: "native-binary", file: binaryFile };
				} else {
					this.pendingNativeBinaryCalls.set(id, binaryFile);
				}
			}
		}
		if (update.status === "failed") {
			this.pendingNativeBinaryCalls.delete(id);
			this.nativeViewFileCallIds.delete(id);
		} else if (update.status === "completed") {
			const pendingFile = this.pendingNativeBinaryCalls.get(id);
			if (pendingFile) {
				this.pendingNativeBinaryCalls.delete(id);
				this._pollution ??= { kind: "native-binary", file: pendingFile };
			}
			this.nativeViewFileCallIds.delete(id);
		}
	}
}

export class SessionRotationLedger {
	private readonly entries = new Map<string, RotationLedgerEntry>();

	get(key: string): RotationLedgerEntry {
		return this.entries.get(key) ?? { count: 0, lastRotatedAt: 0 };
	}

	record(
		key: string,
		event: { now: number; reason: string; sessionId: string; updateCooldown?: boolean },
	): RotationLedgerEntry {
		const existing = this.entries.get(key);
		if (existing) {
			this.entries.delete(key);
		} else if (this.entries.size >= MAX_LEDGER_ENTRIES) {
			const oldest = this.entries.keys().next().value;
			if (oldest !== undefined) this.entries.delete(oldest);
		}
		const updateCooldown = event.updateCooldown ?? true;
		const previousAuto = existing?.lastAutoRotatedAt ?? existing?.lastRotatedAt ?? 0;
		const next: RotationLedgerEntry = {
			count: (existing?.count ?? 0) + 1,
			lastRotatedAt: event.now,
			lastAutoRotatedAt: updateCooldown ? event.now : previousAuto,
			lastReason: event.reason,
			lastSessionId: event.sessionId,
		};
		this.entries.set(key, next);
		return next;
	}

	clear(): void {
		this.entries.clear();
	}

	snapshot(): RotationLedgerSnapshot {
		let total = 0;
		const entries: RotationLedgerSnapshot["entries"] = [];
		for (const [key, entry] of this.entries.entries()) {
			total += entry.count;
			entries.push({
				key,
				count: entry.count,
				lastReason: entry.lastReason ?? "unknown",
				lastSessionId: entry.lastSessionId ?? "unknown",
				lastRotatedAt: new Date(entry.lastRotatedAt).toISOString(),
			});
		}
		return { total, entries };
	}
}

export function evaluateTurnEnd(
	monitor: BindingHealthMonitor,
	ledger: RotationLedgerEntry,
	now: number,
	policy: SessionHealthPolicy,
): RotationDecision {
	let reason: string | undefined;
	if (monitor.pollution) {
		reason = `${monitor.pollution.kind}:${monitor.pollution.file}`;
	} else if (monitor.consecutiveSlowInferences >= policy.slowInferenceStreak) {
		reason = `slow-inference:${monitor.consecutiveSlowInferences}x>=${policy.slowInferenceThresholdMs}ms(last=${monitor.lastInferenceMs ?? 0}ms)`;
	}
	if (!reason) return { rotate: false };
	return applyCooldown(reason, ledger, now, policy);
}

export function evaluatePromptError(
	error: unknown,
	binding: { messageCount: number },
	monitor: BindingHealthMonitor,
	ledger: RotationLedgerEntry,
	now: number,
	policy: SessionHealthPolicy,
): RotationDecision {
	const isWarm =
		binding.messageCount > 0 ||
		monitor.pollution !== undefined ||
		monitor.consecutiveSlowInferences > 0;
	if (!isWarm) return { rotate: false };

	const message = error instanceof Error ? error.message : String(error);
	const code = error instanceof AntigravityAcpError ? error.code : undefined;

	let reason: "gateway-502" | "model-timeout" | undefined;
	if (
		(code === "model" && MODEL_GATEWAY_PATTERN.test(message)) ||
		GATEWAY_STATUS_PATTERN.test(message)
	) {
		reason = "gateway-502";
	} else if (code === "timeout" && !BUSY_TIMEOUT_PATTERN.test(message)) {
		const timeoutMatch = MODEL_TIMEOUT_MS_PATTERN.exec(message);
		const timeoutMs = timeoutMatch ? Number(timeoutMatch[1]) : undefined;
		const alreadyDegraded =
			monitor.pollution !== undefined || monitor.consecutiveSlowInferences > 0;
		if (
			alreadyDegraded ||
			(timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= policy.slowInferenceThresholdMs)
		) {
			reason = "model-timeout";
		}
	}
	if (!reason) return { rotate: false };
	return applyCooldown(reason, ledger, now, policy);
}

function applyCooldown(
	reason: string,
	ledger: RotationLedgerEntry,
	now: number,
	policy: SessionHealthPolicy,
): RotationDecision {
	const cooldownAnchor = ledger.lastAutoRotatedAt ?? ledger.lastRotatedAt;
	if (cooldownAnchor !== 0 && now - cooldownAnchor < policy.rotationCooldownMs) {
		return { rotate: false, reason, deferredByCooldown: true };
	}
	return { rotate: true, reason };
}

function isNativeViewFileTitle(title: string): boolean {
	return NATIVE_VIEW_FILE_TITLE.test(title) && !MCP_TOOL_TITLE.test(title);
}

function findHeavyBinaryBasename(
	locations: ReadonlyArray<{ path?: unknown }> | null | undefined,
	rawInput: unknown,
): string | undefined {
	const candidates: string[] = [];
	if (Array.isArray(locations)) {
		for (const location of locations) {
			if (location && typeof location.path === "string" && location.path.trim()) {
				candidates.push(location.path.trim());
			}
		}
	}
	if (rawInput && typeof rawInput === "object") {
		const record = rawInput as Record<string, unknown>;
		for (const field of ["file_path", "AbsolutePath", "path"]) {
			const value = record[field];
			if (typeof value === "string" && value.trim()) {
				candidates.push(value.trim());
			}
		}
	}
	for (const candidate of candidates) {
		const cleaned = candidate.replace(/[?#].*$/u, "");
		if (HEAVY_BINARY_EXTENSION.test(cleaned)) {
			return path.basename(cleaned);
		}
	}
	return undefined;
}

function boundedInt(value: number | string | undefined, fallback: number, minimum: number): number {
	if (value === undefined || value === "") return fallback;
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isFinite(parsed) && parsed >= minimum ? Math.floor(parsed) : fallback;
}
