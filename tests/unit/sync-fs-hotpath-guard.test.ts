import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { blankNonCode } from "../helpers/code-scan.js";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/**
 * 与 tests/unit/sync-atomic-write-ratchet.test.ts（专守 writeAtomicSync / writeJsonAtomicSync / readFileSyncRetry）
 * 互补去重：本守卫专守核心热路径文件中的原生同步 FS 与同步压缩调用，棘轮只降不升（零缓冲）。
 */
const SYNC_FS_OR_COMPRESS_RE =
	/\b(readFileSync|writeFileSync|appendFileSync|readdirSync|statSync|lstatSync|mkdirSync|rmSync|unlinkSync|renameSync|copyFileSync|existsSync|openSync|readSync|closeSync|zstdCompressSync|gzipSync|brotliCompressSync)\s*\(/g;

const HOTPATH_BASELINE: Record<string, number> = {
	"server/session-open.ts": 6,
	"server/dsh/dsh-agent-service.ts": 3,
	"server/universal/session-store.ts": 27,
	"server/agent-service.ts": 40,
};

function countSyncCalls(relPath: string): number {
	const raw = readFileSync(join(repoRoot, relPath), "utf8");
	const lines = blankNonCode(raw).split("\n");
	let count = 0;
	for (const line of lines) {
		if (/^\s*import\b/.test(line) || /from\s+"/.test(line)) continue;
		const matches = line.match(SYNC_FS_OR_COMPRESS_RE);
		if (matches) count += matches.length;
	}
	return count;
}

describe("DF-08 核心热路径同步 FS / 同步压缩棘轮守卫", () => {
	it("核心热路径文件的同步 FS / 同步压缩调用数只降不升（零缓冲）", () => {
		const grown: string[] = [];
		for (const [relPath, baseline] of Object.entries(HOTPATH_BASELINE)) {
			const actual = countSyncCalls(relPath);
			if (actual > baseline) {
				grown.push(`${relPath}: ${actual} > 基线 ${baseline}`);
			}
		}
		expect(grown, "核心热路径新增了同步 FS 或同步压缩调用，请改用 node:fs/promises 或异步压缩").toEqual([]);
	});

	it("server/dsh/dsh-agent-service.ts 禁止回退使用 zstdCompressSync", () => {
		const code = blankNonCode(readFileSync(join(repoRoot, "server/dsh/dsh-agent-service.ts"), "utf8"));
		expect(code).not.toMatch(/\bzstdCompressSync\s*\(/);
	});

	it("server/session-open.ts 的 openSessionManagerAsync 主异步路径不先调同步 assertSupportedTranscriptVersion", () => {
		const raw = readFileSync(join(repoRoot, "server/session-open.ts"), "utf8");
		const start = raw.indexOf("export async function openSessionManagerAsync");
		expect(start).toBeGreaterThan(-1);
		const body = raw.slice(start);
		const readIdx = body.indexOf("fsPromises.readFile");
		const fallbackIdx = body.indexOf("const openFallback");
		expect(readIdx).toBeGreaterThan(fallbackIdx);
		// assertSupportedTranscriptVersion 只允许出现在 openFallback 内部，不允许在主异步路径 readFile 前直接调用
		const betweenFallbackAndRead = body.slice(body.indexOf("if (process.env.PI_WEB_ASYNC_SESSION_OPEN"), readIdx);
		expect(betweenFallbackAndRead).not.toContain("assertSupportedTranscriptVersion");
	});
});
