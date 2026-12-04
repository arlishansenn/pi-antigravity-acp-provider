import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AntigravityAcpError, errorMessage, redactBounded } from "../acp/errors.js";
import { classifyFailure } from "../acp/failure-classes.js";
import { resolveConfigRoot } from "../config.js";

export function gatewayErrorMessage(cause: unknown): string {
	if (!(cause instanceof AntigravityAcpError) || cause.code !== "model") return errorMessage(cause);
	const status = /^Antigravity model service temporarily unavailable \(HTTP (\d{3})\)/u.exec(cause.message)?.[1];
	if (!status) return relayedFailureMessage(cause) ?? errorMessage(cause);
	const failure = status === "503" ? classifyFailure(cause.message) : undefined;
	const capacityHint = failure?.id === "capacity-exhausted" ? failure.hint : undefined;
	const gateway = /^(502|504)$/u.test(status) || /Bad Gateway|Failed to connect to (?:backend|CCPA) API|Socket operation failed to CCPA API/iu.test(cause.message);
	if (!capacityHint && !gateway) return errorMessage(cause);
	const url = writeDiagnosticLog(`service-unavailable-${status}`, cause.message);
	if (url) return capacityHint ? `HTTP 503: ${capacityHint}\n${url}` : url;
	return capacityHint ? `HTTP 503: ${capacityHint} Could not write diagnostic log.`
		: `Gateway service unavailable (HTTP ${status}); could not write diagnostic log.`;
}

function relayedFailureMessage(cause: AntigravityAcpError): string | undefined {
	const failure = classifyFailure(cause.message);
	if (!failure?.piRetryable || failure.layer === "user") return undefined;
	const summary = `Antigravity model service temporarily unavailable (${failure.id}): ${redactBounded(cause.message, 512, 256)}${failure.hint ? ` ${failure.hint}` : ""}`;
	const url = writeDiagnosticLog(`relayed-${failure.id}`, cause.message);
	return url ? `${summary}\n${url}` : `${summary} Could not write diagnostic log.`;
}

function writeDiagnosticLog(label: string, text: string): string | undefined {
	try {
		const directory = path.join(resolveConfigRoot(), "errors");
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		const file = path.join(directory, `${label}-${randomUUID()}.log`);
		fs.writeFileSync(file, `${redactBounded(text, 65_536)}\n`, { flag: "wx", mode: 0o600 });
		return pathToFileURL(file).href;
	} catch {
		return undefined;
	}
}
