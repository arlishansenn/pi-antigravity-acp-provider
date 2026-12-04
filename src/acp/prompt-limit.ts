import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";

import { AntigravityAcpError } from "./errors.js";

/** agy 1.5.2 wraps session/prompt in >=130 bytes of XML metadata and drops everything past 192,000 UTF-8 bytes without an error. */
export const AGY_PROMPT_BYTE_LIMIT = 191_500;

export function decodedPromptBytes(blocks: readonly ContentBlock[]): number {
	let total = 0;
	for (const block of blocks) {
		if (block.type === "text") total += Buffer.byteLength(block.text, "utf8");
		else if (block.type === "resource" && "text" in block.resource) total += Buffer.byteLength(block.resource.text, "utf8");
	}
	return total;
}

export function assertPromptFitsAgent(blocks: readonly ContentBlock[]): void {
	const bytes = decodedPromptBytes(blocks);
	if (bytes > AGY_PROMPT_BYTE_LIMIT) {
		throw new AntigravityAcpError(
			"invalid_input",
			`Antigravity prompt is ${bytes} UTF-8 bytes; agy silently drops everything past ${AGY_PROMPT_BYTE_LIMIT} payload bytes (192000 wrapped), so it was not sent`,
		);
	}
}
