import { describe, expect, it } from "vitest";

import { formatInstructionUpdate } from "../src/stream/instructions-diff.js";

/** Applies a unified diff produced by formatInstructionUpdate back onto `base` to verify exact reconstruction. */
function applyUnifiedDiff(base: string, formatted: string): string {
	const match = /(`{3,})diff\n([\s\S]*?)\n\1$/u.exec(formatted);
	if (!match) throw new Error("missing diff fence");
	const hunks = match[2]!.split("\n");
	const source = base.split("\n");
	const output: string[] = [];
	let cursor = 0;

	for (let i = 0; i < hunks.length; ) {
		const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/u.exec(hunks[i]!);
		if (!header) throw new Error(`unexpected hunk line: ${hunks[i]}`);
		const oldStart = Number(header[1]);
		const oldCount = Number(header[2]);
		const targetIndex = oldCount === 0 ? oldStart : oldStart - 1;
		while (cursor < targetIndex) output.push(source[cursor++]!);
		i++;
		while (i < hunks.length && !hunks[i]!.startsWith("@@ ")) {
			const line = hunks[i]!;
			const tag = line[0];
			const body = line.slice(1);
			if (tag === " ") {
				expect(source[cursor]).toBe(body);
				output.push(source[cursor++]!);
			} else if (tag === "-") {
				expect(source[cursor]).toBe(body);
				cursor++;
			} else if (tag === "+") {
				output.push(body);
			} else {
				throw new Error(`unexpected diff marker: ${line}`);
			}
			i++;
		}
	}
	while (cursor < source.length) output.push(source[cursor++]!);
	return output.join("\n");
}

describe("formatInstructionUpdate", () => {
	it("produces a compact unified diff for a small edit in a large prompt and reconstructs identically", () => {
		const lines = Array.from({ length: 1200 }, (_, i) => `Section ${i}: ${"x".repeat(80)}`);
		const previous = lines.join("\n");
		const updatedLines = [...lines];
		updatedLines[600] = "Section 600: UPDATED_DIRECTIVE_VALUE";
		const current = updatedLines.join("\n");

		const result = formatInstructionUpdate(previous, current);
		expect(result.mode).toBe("delta");
		expect(result.text.length).toBeLessThan(2_000);
		expect(result.text).toContain("# Updated Pi session instructions (diff)");
		expect(result.text).toContain("-Section 600:");
		expect(result.text).toContain("+Section 600: UPDATED_DIRECTIVE_VALUE");
		expect(applyUnifiedDiff(previous, result.text)).toBe(current);
	});

	it("emits multiple separate hunks for distant edits and reconstructs identically", () => {
		const lines = Array.from({ length: 120 }, (_, i) => `Rule line ${i}: standard policy details here.`);
		const previous = lines.join("\n");
		const updatedLines = [...lines];
		updatedLines[10] = "Rule line 10: CHANGED_NEAR_TOP";
		updatedLines.splice(95, 1);
		updatedLines.splice(100, 0, "Rule line 100b: INSERTED_NEAR_BOTTOM");
		const current = updatedLines.join("\n");

		const result = formatInstructionUpdate(previous, current);
		expect(result.mode).toBe("delta");
		expect(result.text.match(/^@@ /gmu)?.length).toBe(3);
		expect(applyUnifiedDiff(previous, result.text)).toBe(current);
	});

	it("falls back to full replacement when baseline is missing or empty", () => {
		for (const baseline of [undefined, ""]) {
			const result = formatInstructionUpdate(baseline, "Follow strict mode.");
			expect(result.mode).toBe("full");
			expect(result.text).toContain("# Updated Pi session instructions\n\nThese complete Pi session instructions replace");
			expect(result.text).toContain("Follow strict mode.");
		}
	});

	it("falls back to full replacement when the diff is not smaller than the threshold", () => {
		const previous = "Original short rule.";
		const current = "Completely rewritten short rule.";
		const result = formatInstructionUpdate(previous, current);
		expect(result.mode).toBe("full");
		expect(result.text).toContain(current);
	});

	it("falls back to full replacement when edit distance exceeds the bounded Myers cap", () => {
		const previous = Array.from({ length: 500 }, (_, i) => `old-${i}`).join("\n");
		const current = Array.from({ length: 500 }, (_, i) => `new-${i}`).join("\n");
		const result = formatInstructionUpdate(previous, current);
		expect(result.mode).toBe("full");
		expect(result.text).toContain("new-499");
	});

	it("returns cleared mode when instructions become empty", () => {
		const result = formatInstructionUpdate("Previous rules", "");
		expect(result.mode).toBe("cleared");
		expect(result.text).toContain("cleared");
	});

	it("uses a longer code fence when diff content contains triple backticks", () => {
		const lines = Array.from({ length: 80 }, (_, i) => `Line ${i}: padding content for delta threshold`);
		lines[40] = "```ts\nconst oldValue = 1;\n```";
		const previous = lines.join("\n");
		const updated = [...lines];
		updated[40] = "```ts\nconst newValue = 2;\n```";
		const current = updated.join("\n");

		const result = formatInstructionUpdate(previous, current);
		expect(result.mode).toBe("delta");
		expect(result.text).toContain("````diff\n");
		expect(applyUnifiedDiff(previous, result.text)).toBe(current);
	});
});
