import type { Provider } from "@earendil-works/pi-ai";

import { BUILD_FINGERPRINT } from "./build-fingerprint.js";
import { loadConfig } from "./config.js";
import { createAntigravityProvider } from "./provider.js";
import { AntigravityRuntime, type AntigravityConnectionFactory } from "./runtime.js";

export interface SharedRuntime {
	runtime: AntigravityRuntime;
	provider: Provider<"antigravity-acp">;
	refs: number;
	version: string;
}

// Pi loads every extension instance without a module cache, so the record lives on globalThis.
const KEY = Symbol.for("pi-antigravity-acp:runtime");
const slots = globalThis as unknown as Record<symbol, SharedRuntime | undefined>;

export function acquireSharedRuntime(connectionFactory?: AntigravityConnectionFactory, build = BUILD_FINGERPRINT): SharedRuntime {
	let shared = slots[KEY];
	if (shared?.version !== build) {
		// A different build never shares; an unreferenced old stack would otherwise leak.
		if (shared && shared.refs === 0) void shared.runtime.close();
		const config = loadConfig();
		const runtime = new AntigravityRuntime(connectionFactory, config.permissions, undefined, {
			toolActivityMode: config.toolActivity,
			nativeShellMode: config.nativeShell,
		});
		shared = { runtime, provider: createAntigravityProvider(runtime).provider, refs: 0, version: build };
		slots[KEY] = shared;
	}
	shared.refs += 1;
	return shared;
}

// Children loaded without extensions stream through the runtime without a ref, so only quit closes it.
export async function releaseSharedRuntime(shared: SharedRuntime, reason: string): Promise<void> {
	shared.refs = Math.max(0, shared.refs - 1);
	if (shared.refs > 0 || reason !== "quit") return;
	if (slots[KEY] === shared) delete slots[KEY];
	await shared.runtime.close();
}
