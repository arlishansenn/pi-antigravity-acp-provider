import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { acquireSharedRuntime, releaseSharedRuntime, type SharedRuntime } from "../src/shared-runtime.js";

const acquire = acquireSharedRuntime;

let root: string;
const held: SharedRuntime[] = [];
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "invariant-runtime-version-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "agent"));
});
afterEach(async () => {
	for (const shared of held.splice(0)) await releaseSharedRuntime(shared, "quit");
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

describe("version invariant: a runtime from another build is never reused after /reload", () => {
	it("shares one runtime between extension instances of the same build", async () => {
		const first = acquire(undefined, "build-a");
		const second = acquire(undefined, "build-a");
		held.push(second);
		expect(second.runtime).toBe(first.runtime);
		await releaseSharedRuntime(first, "reload");
	});

	it("builds a fresh runtime when a reload loads a different build with the same package version", async () => {
		const before = acquire(undefined, "build-a");
		await releaseSharedRuntime(before, "reload");
		const after = acquire(undefined, "build-b");
		held.push(after);
		expect(after.runtime).not.toBe(before.runtime);
	});

	it("derives the build identity from the shipped sources, not from package.json's version", async () => {
		const { sourceFingerprint } = await import("../src/build-fingerprint.js");
		const pkg = path.join(root, "pkg");
		fs.mkdirSync(path.join(pkg, "src", "stream"), { recursive: true });
		fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ version: "0.1.22" }));
		fs.writeFileSync(path.join(pkg, "src", "stream", "usage.ts"), "export const a = 1;\n");
		const original = sourceFingerprint(pkg);
		expect(sourceFingerprint(pkg)).toBe(original);
		fs.writeFileSync(path.join(pkg, "src", "stream", "usage.ts"), "export const a = 2;\n");
		expect(sourceFingerprint(pkg)).not.toBe(original);
	});
});
