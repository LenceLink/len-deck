import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isInsideRoots } from "../path-boundary.js";

export function executionRoot(path: string): string {
	let root = resolve(path);
	try {
		root = realpathSync.native(root);
	} catch {}
	return process.platform === "win32" ? root.toLowerCase() : root;
}

export function executionRootsOverlap(left: string, right: string): boolean {
	return isInsideRoots(right, [left], left) || isInsideRoots(left, [right], right);
}
