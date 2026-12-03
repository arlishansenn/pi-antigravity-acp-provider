export interface InstructionUpdate {
	mode: "delta" | "full" | "cleared";
	text: string;
}

interface DiffOp {
	kind: "equal" | "delete" | "insert";
	line: string;
	oldIndex: number;
	newIndex: number;
}

const MAX_DIFF_EDITS = 400;
const CONTEXT_LINES = 2;
const MAX_DELTA_RATIO = 0.75;

export function formatInstructionUpdate(
	previous: string | undefined,
	current: string,
): InstructionUpdate {
	if (current.length === 0) {
		return {
			mode: "cleared",
			text: "# Updated Pi session instructions\n\nAll prior Pi session instructions have been cleared. Follow only the active user request and subsequent instructions.",
		};
	}
	if (!previous) {
		return fullReplacement(current);
	}
	const prevLines = previous.split("\n");
	const nextLines = current.split("\n");

	let prefix = 0;
	const minLen = Math.min(prevLines.length, nextLines.length);
	while (prefix < minLen && prevLines[prefix] === nextLines[prefix]) prefix++;

	let suffix = 0;
	while (
		suffix < minLen - prefix &&
		prevLines[prevLines.length - 1 - suffix] === nextLines[nextLines.length - 1 - suffix]
	) {
		suffix++;
	}

	const prevMid = prevLines.slice(prefix, prevLines.length - suffix);
	const nextMid = nextLines.slice(prefix, nextLines.length - suffix);
	const midOps = myersDiff(prevMid, nextMid, prefix, MAX_DIFF_EDITS);
	if (!midOps) return fullReplacement(current);

	const hunks = formatUnifiedHunks(prevLines, nextLines, prefix, suffix, midOps);
	if (!hunks) return fullReplacement(current);

	const fence = safeFence(hunks);
	const text = [
		"# Updated Pi session instructions (diff)",
		"",
		"Apply these line changes to the Pi session instructions already given in this session. Lines starting with `-` are removed; lines starting with `+` are added; unchanged sections remain in effect.",
		"",
		`${fence}diff`,
		hunks,
		fence,
	].join("\n");

	if (text.length >= Math.floor(current.length * MAX_DELTA_RATIO)) {
		return fullReplacement(current);
	}
	return { mode: "delta", text };
}

function fullReplacement(current: string): InstructionUpdate {
	return {
		mode: "full",
		text: `# Updated Pi session instructions\n\nThese complete Pi session instructions replace all earlier Pi session instructions for this turn and subsequent turns.\n\n${current}`,
	};
}

function myersDiff(
	a: readonly string[],
	b: readonly string[],
	baseIndex: number,
	maxEdits: number,
): DiffOp[] | undefined {
	const n = a.length;
	const m = b.length;
	if (n === 0 && m === 0) return [];
	const max = Math.min(maxEdits, n + m);
	const offset = max;
	const v = new Int32Array(2 * max + 1);
	const trace: Int32Array[] = [];

	for (let d = 0; d <= max; d++) {
		trace.push(v.slice());
		for (let k = -d; k <= d; k += 2) {
			let x: number;
			if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
				x = v[offset + k + 1]!;
			} else {
				x = v[offset + k - 1]! + 1;
			}
			let y = x - k;
			while (x < n && y < m && a[x] === b[y]) {
				x++;
				y++;
			}
			v[offset + k] = x;
			if (x >= n && y >= m) {
				return backtrack(trace, a, b, baseIndex, d, offset);
			}
		}
	}
	return undefined;
}

function backtrack(
	trace: readonly Int32Array[],
	a: readonly string[],
	b: readonly string[],
	baseIndex: number,
	finalD: number,
	offset: number,
): DiffOp[] {
	const ops: DiffOp[] = [];
	let x = a.length;
	let y = b.length;
	for (let d = finalD; d > 0; d--) {
		const v = trace[d]!;
		const k = x - y;
		const prevK = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
			? k + 1
			: k - 1;
		const prevX = v[offset + prevK]!;
		const prevY = prevX - prevK;
		while (x > prevX && y > prevY) {
			x--;
			y--;
			ops.push({ kind: "equal", line: a[x]!, oldIndex: baseIndex + x, newIndex: baseIndex + y });
		}
		if (x === prevX) {
			ops.push({ kind: "insert", line: b[prevY]!, oldIndex: baseIndex + prevX, newIndex: baseIndex + prevY });
		} else {
			ops.push({ kind: "delete", line: a[prevX]!, oldIndex: baseIndex + prevX, newIndex: baseIndex + prevY });
		}
		x = prevX;
		y = prevY;
	}
	while (x > 0 && y > 0) {
		x--;
		y--;
		ops.push({ kind: "equal", line: a[x]!, oldIndex: baseIndex + x, newIndex: baseIndex + y });
	}
	return ops.reverse();
}

function formatUnifiedHunks(
	prevLines: readonly string[],
	nextLines: readonly string[],
	prefix: number,
	suffix: number,
	midOps: readonly DiffOp[],
): string {
	const leadCount = Math.min(CONTEXT_LINES, prefix);
	const trailCount = Math.min(CONTEXT_LINES, suffix);
	const allOps: DiffOp[] = [];
	for (let i = prefix - leadCount; i < prefix; i++) {
		allOps.push({ kind: "equal", line: prevLines[i]!, oldIndex: i, newIndex: i });
	}
	for (const op of midOps) allOps.push(op);
	const oldMidEnd = prevLines.length - suffix;
	const newMidEnd = nextLines.length - suffix;
	for (let i = 0; i < trailCount; i++) {
		allOps.push({
			kind: "equal",
			line: prevLines[oldMidEnd + i]!,
			oldIndex: oldMidEnd + i,
			newIndex: newMidEnd + i,
		});
	}

	const changeIndices: number[] = [];
	for (let i = 0; i < allOps.length; i++) {
		if (allOps[i]!.kind !== "equal") changeIndices.push(i);
	}
	if (changeIndices.length === 0) return "";

	const ranges: Array<[number, number]> = [];
	for (const idx of changeIndices) {
		const start = Math.max(0, idx - CONTEXT_LINES);
		const end = Math.min(allOps.length - 1, idx + CONTEXT_LINES);
		const last = ranges.at(-1);
		if (last && start <= last[1] + 1) {
			last[1] = Math.max(last[1], end);
		} else {
			ranges.push([start, end]);
		}
	}

	const blocks: string[] = [];
	for (const [start, end] of ranges) {
		const slice = allOps.slice(start, end + 1);
		let oldCount = 0;
		let newCount = 0;
		for (const op of slice) {
			if (op.kind !== "insert") oldCount++;
			if (op.kind !== "delete") newCount++;
		}
		const first = slice[0]!;
		const oldStart = oldCount === 0 ? first.oldIndex : first.oldIndex + 1;
		const newStart = newCount === 0 ? first.newIndex : first.newIndex + 1;
		const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
		const body = slice.map((op) => {
			const marker = op.kind === "delete" ? "-" : op.kind === "insert" ? "+" : " ";
			return `${marker}${op.line}`;
		});
		blocks.push([header, ...body].join("\n"));
	}
	return blocks.join("\n");
}

function safeFence(text: string): string {
	let longest = 0;
	for (const match of text.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
	return "`".repeat(Math.max(3, longest + 1));
}
