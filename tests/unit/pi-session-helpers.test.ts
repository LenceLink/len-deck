import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pinnedPathsOwnedBy, sessionOwnerCwd } from "../../server/pi-session-helpers.js";

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-session-helpers-"));
	dirs.push(dir);
	return dir;
}
function sessionFile(dir: string, name: string, cwd: string): string {
	const file = join(dir, `${name}.jsonl`);
	writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, cwd })}\n`);
	return file;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("pi-session-helpers", () => {
	it("sessionOwnerCwd 读取 header cwd；读不到回落 fallback", async () => {
		const dir = tempDir();
		const file = sessionFile(dir, "a", "/work/project-a");
		expect(await sessionOwnerCwd(file, "/fallback")).toBe("/work/project-a");
		expect(await sessionOwnerCwd(join(dir, "missing.jsonl"), "/fallback")).toBe("/fallback");
	});

	it("pinnedPathsOwnedBy 只保留当前 cwd 的会话，读不出归属的保留", async () => {
		const dir = tempDir();
		const own = sessionFile(dir, "own", "/work/project-a");
		const other = sessionFile(dir, "other", "/work/project-b");
		const missing = join(dir, "missing.jsonl");
		expect(await pinnedPathsOwnedBy([own, other, missing], "/work/project-a")).toEqual([own, missing]);
	});
});
