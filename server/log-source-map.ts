/**
 * 轻量日志调用点定位与行级 SourceMap 映射：
 * - 不启用 Node 全局 setSourceMapsEnabled（避免全量列级对象常驻数百 MB 堆内存）。
 * - 仅按需读取同级 `.js.map`，用紧凑 Int32Array 存储「生成行 → 源码行」，配合 LRU 上限（64 文件），
 *   即使全量后端模块缓存也仅占 < 0.3 MB 堆内存。
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isInsideRootsLexical } from "./path-boundary.js";

interface CachedLineMap {
	/** 归一化后的相对源码路径（如 server/universal/universal-session.ts） */
	source: string;
	/** 0-based 下标对应 1-based 生成行号；值为 1-based 源码行号（0 表示该行无映射） */
	lines: Int32Array;
}

const MAX_CACHED_MAPS = 64;
const lineMapCache = new Map<string, CachedLineMap | null>();

// 基准项目根目录：兼容源码运行（server/log-source-map.ts）与编译产物运行（dist/server/log-source-map.js）
const THIS_FILE = fileURLToPath(import.meta.url);
const THIS_DIR = dirname(THIS_FILE);
const PROJECT_ROOT = resolve(THIS_DIR, THIS_DIR.endsWith(`${sep}dist${sep}server`) ? "../.." : "..");

// Base64 VLQ 查找表
const B64_VALUES = new Int8Array(128).fill(-1);
const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
for (let i = 0; i < B64_CHARS.length; i++) {
	B64_VALUES[B64_CHARS.charCodeAt(i)] = i;
}

function toProjectRelative(absPath: string): string {
	if (isInsideRootsLexical(absPath, [PROJECT_ROOT], PROJECT_ROOT)) {
		const rel = relative(PROJECT_ROOT, absPath);
		if (rel) return rel.split(sep).join("/");
	}
	return absPath.split(sep).join("/");
}

/** 解码 .js.map 为紧凑的行级 Int32Array（每行记录首个有效映射的 1-based 源码行号） */
function parseLineMap(mapPath: string): CachedLineMap | null {
	try {
		const raw = JSON.parse(readFileSync(mapPath, "utf8")) as {
			sources?: unknown;
			mappings?: unknown;
		};
		const mappings = typeof raw.mappings === "string" ? raw.mappings : "";
		if (!mappings) return null;

		const rawSource = Array.isArray(raw.sources) && typeof raw.sources[0] === "string" ? raw.sources[0] : "";
		const absSource = rawSource ? resolve(dirname(mapPath), rawSource) : mapPath.replace(/\.map$/, "");
		const source = toProjectRelative(absSource);

		let lineCount = 1;
		for (let i = 0; i < mappings.length; i++) {
			if (mappings.charCodeAt(i) === 59) lineCount++;
		}
		const lines = new Int32Array(lineCount);

		let genLine = 0;
		let origLine = 0;
		let lineRecorded = false;
		let i = 0;
		const len = mappings.length;

		const decodeVLQ = (): number => {
			let result = 0;
			let shift = 0;
			while (i < len) {
				const code = mappings.charCodeAt(i++);
				const digit = code < 128 ? B64_VALUES[code] : -1;
				if (digit < 0) return 0;
				result |= (digit & 31) << shift;
				shift += 5;
				if ((digit & 32) === 0) break;
			}
			return result & 1 ? -(result >> 1) : result >> 1;
		};

		while (i < len) {
			const ch = mappings.charCodeAt(i);
			if (ch === 59) {
				// ";" 分隔生成行
				genLine++;
				lineRecorded = false;
				i++;
				continue;
			}
			if (ch === 44) {
				// "," 分隔同行内不同列段
				i++;
				continue;
			}
			// segment: genCol [, srcIdx, origLineDelta, origColDelta [, nameIdx]]
			decodeVLQ();
			if (i < len && mappings.charCodeAt(i) !== 44 && mappings.charCodeAt(i) !== 59) {
				decodeVLQ();
				if (i < len && mappings.charCodeAt(i) !== 44 && mappings.charCodeAt(i) !== 59) {
					origLine += decodeVLQ();
					if (!lineRecorded && genLine < lineCount) {
						lines[genLine] = origLine + 1;
						lineRecorded = true;
					}
					if (i < len && mappings.charCodeAt(i) !== 44 && mappings.charCodeAt(i) !== 59) {
						decodeVLQ();
						if (i < len && mappings.charCodeAt(i) !== 44 && mappings.charCodeAt(i) !== 59) {
							decodeVLQ();
						}
					}
				}
			}
		}

		return { source, lines };
	} catch {
		return null;
	}
}

function getCachedLineMap(jsPath: string): CachedLineMap | null {
	if (lineMapCache.has(jsPath)) {
		const hit = lineMapCache.get(jsPath) ?? null;
		// LRU 刷新
		lineMapCache.delete(jsPath);
		lineMapCache.set(jsPath, hit);
		return hit;
	}

	const mapPath = `${jsPath}.map`;
	const parsed = existsSync(mapPath) ? parseLineMap(mapPath) : null;
	if (lineMapCache.size >= MAX_CACHED_MAPS) {
		const oldestKey = lineMapCache.keys().next().value;
		if (oldestKey !== undefined) lineMapCache.delete(oldestKey);
	}
	lineMapCache.set(jsPath, parsed);
	return parsed;
}

/** 将生成文件（.js/.mjs）的 1-based 行号映射回源码路径与行号；无 map 时返回归一化路径与原行号 */
export function mapGeneratedLineToSource(filePath: string, lineNo: number): string {
	if (filePath.endsWith(".js") || filePath.endsWith(".mjs")) {
		const entry = getCachedLineMap(filePath);
		if (entry) {
			const idx = Math.max(0, Math.min(lineNo - 1, entry.lines.length - 1));
			let mapped = entry.lines[idx] ?? 0;
			// 当前行若为空映射（如续行），向前最多回溯 3 行找最近源码行
			for (let back = 1; mapped === 0 && back <= 3 && idx - back >= 0; back++) {
				mapped = entry.lines[idx - back] ?? 0;
			}
			if (mapped > 0) {
				return `${entry.source}:${mapped}`;
			}
		}
	}
	return `${toProjectRelative(filePath)}:${lineNo}`;
}

function isInternalLoggerFrame(filePath: string): boolean {
	if (filePath.startsWith("node:")) return true;
	const norm = filePath.split(sep).join("/");
	return (
		norm.endsWith("/server/logger.ts") ||
		norm.endsWith("/server/logger.js") ||
		norm.endsWith("/server/log-source-map.ts") ||
		norm.endsWith("/server/log-source-map.js")
	);
}

/**
 * 抓取当前调用栈并定位首个非 logger 业务帧，返回 `相对路径:行号`（如 `server/universal/universal-session.ts:2564`）。
 */
export function resolveCallerLocation(): string | undefined {
	const stack = new Error().stack;
	if (!stack) return undefined;

	const lines = stack.split("\n");
	for (let i = 1; i < lines.length; i++) {
		const raw = lines[i]!;
		// 匹配 V8 栈帧：`at fn (file:///path:12:34)` 或 `at /path:12:34`
		const match = raw.match(/(?:\(|at\s+)((?:file:\/\/)?[^\s()]+):(\d+):\d+\)?/);
		if (!match) continue;

		let filePath = match[1]!;
		const lineNo = Number(match[2]);
		if (!Number.isFinite(lineNo) || lineNo <= 0) continue;

		if (filePath.startsWith("file://")) {
			try {
				filePath = fileURLToPath(filePath);
			} catch {
				continue;
			}
		}
		if (isInternalLoggerFrame(filePath)) continue;

		return mapGeneratedLineToSource(filePath, lineNo);
	}
	return undefined;
}

/** 仅供测试清理缓存与检查 LRU 大小 */
export function clearSourceMapCacheForTest(): void {
	lineMapCache.clear();
}

export function getSourceMapCacheSizeForTest(): number {
	return lineMapCache.size;
}
