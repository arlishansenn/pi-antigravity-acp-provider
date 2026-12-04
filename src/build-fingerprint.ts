import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PACKAGE_VERSION } from "./constants.js";

export function sourceFingerprint(packageRoot: string): string {
	const files = ["package.json", ...sourceFiles(packageRoot, "src"), ...sourceFiles(packageRoot, "extensions")].sort();
	const hash = createHash("sha256");
	for (const file of files) {
		hash.update(file).update("\0").update(fs.readFileSync(path.join(packageRoot, file))).update("\0");
	}
	return hash.digest("hex").slice(0, 16);
}

function sourceFiles(packageRoot: string, directory: string): string[] {
	const absolute = path.join(packageRoot, directory);
	if (!fs.existsSync(absolute)) return [];
	return fs.readdirSync(absolute, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => path.relative(packageRoot, path.join(entry.parentPath, entry.name)));
}

function currentBuild(): string {
	try {
		return `${PACKAGE_VERSION}+${sourceFingerprint(fileURLToPath(new URL("..", import.meta.url)))}`;
	} catch {
		return PACKAGE_VERSION;
	}
}

export const BUILD_FINGERPRINT = currentBuild();
