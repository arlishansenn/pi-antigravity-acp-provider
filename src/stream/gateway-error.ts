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
	if (!status) return errorMessage(cause);
	const failure = status === "503" ? classifyFailure(cause.message) : undefined;
	const capacityHint = failure?.id === "capacity-exhausted" ? failure.hint : undefined;
	const gateway = /^(502|504)$/u.test(status) || /Bad Gateway|Failed to connect to (?:backend|CCPA) API|Socket operation failed to CCPA API/iu.test(cause.message);
	if (!capacityHint && !gateway) return errorMessage(cause);
	try {
		const directory = path.join(resolveConfigRoot(), "errors");
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		const file = path.join(directory, `service-unavailable-${status}-${randomUUID()}.log`);
		fs.writeFileSync(file, `${redactBounded(cause.message, 65_536)}\n`, { flag: "wx", mode: 0o600 });
		const url = pathToFileURL(file).href;
		return capacityHint ? `HTTP 503: ${capacityHint}\n${url}` : url;
	} catch {
		return capacityHint ? `HTTP 503: ${capacityHint} Could not write diagnostic log.`
			: `Gateway service unavailable (HTTP ${status}); could not write diagnostic log.`;
	}
}
