#!/usr/bin/env node
// 构建后预压缩脚本：为 web/dist 下的 JS/CSS 静态资源异步并发生成 .br（Brotli level 11）文件，
// 结合内容哈希缓存（.precompress-cache.json）与原子落盘，支持连续构建增量跳过，避免重复压缩未变产物。
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { cpus } from "node:os";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";

const brotliAsync = promisify(brotliCompress);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "web", "dist");
const cachePath = join(distDir, ".precompress-cache.json");
const COMPRESSIBLE_EXTS = new Set([".js", ".css"]);
const MIN_SIZE = 1024;
const FORCE = process.argv.includes("--force") || process.env.PI_WEB_PRECOMPRESS_FORCE === "1";

function walk(dir) {
	const files = [];
	if (!existsSync(dir)) return files;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...walk(full));
		} else if (COMPRESSIBLE_EXTS.has(extname(entry.name))) {
			files.push(full);
		}
	}
	return files;
}

function loadCache() {
	if (FORCE || !existsSync(cachePath)) return {};
	try {
		const raw = JSON.parse(readFileSync(cachePath, "utf8"));
		return raw && typeof raw === "object" ? raw : {};
	} catch {
		return {};
	}
}

async function removeIfExists(filePath) {
	try {
		await unlink(filePath);
	} catch {
		// 文件不存在时忽略
	}
}

const files = walk(distDir);
const prevCache = loadCache();
const nextCache = {};
const concurrency = Math.max(1, Math.min(4, cpus().length || 2));
let compressed = 0;
let cached = 0;
let skipped = 0;
let totalRaw = 0;
let totalBr = 0;

let cursor = 0;
async function worker() {
	while (cursor < files.length) {
		const file = files[cursor++];
		const st = statSync(file);
		if (st.size < MIN_SIZE) {
			skipped++;
			await removeIfExists(`${file}.br`);
			continue;
		}
		const rel = relative(distDir, file);
		const brPath = `${file}.br`;
		const buf = await readFile(file);
		const sha256 = createHash("sha256").update(buf).digest("hex");
		const prev = prevCache[rel];

		if (!FORCE && prev && prev.size === buf.length && prev.sha256 === sha256) {
			if (prev.uncompressed) {
				await removeIfExists(brPath);
				nextCache[rel] = prev;
				skipped++;
				continue;
			}
			try {
				const brSt = await stat(brPath);
				if (brSt.isFile() && brSt.size > 0) {
					nextCache[rel] = prev;
					cached++;
					totalRaw += buf.length;
					totalBr += brSt.size;
					continue;
				}
			} catch {
				// .br 不存在，继续重压
			}
		}

		const br = await brotliAsync(buf, {
			params: {
				[constants.BROTLI_PARAM_QUALITY]: 11,
				[constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
			},
		});
		if (br.length < buf.length) {
			const tmpPath = `${brPath}.tmp.${process.pid}.${cursor}`;
			await writeFile(tmpPath, br);
			await rename(tmpPath, brPath);
			nextCache[rel] = { size: buf.length, sha256 };
			compressed++;
			totalRaw += buf.length;
			totalBr += br.length;
		} else {
			await removeIfExists(brPath);
			nextCache[rel] = { size: buf.length, sha256, uncompressed: true };
			skipped++;
		}
	}
}

await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, files.length)) }, () => worker()));
const tmpCache = `${cachePath}.tmp.${process.pid}`;
await writeFile(tmpCache, JSON.stringify(nextCache));
await rename(tmpCache, cachePath);

const ratio = totalRaw > 0 ? ((1 - totalBr / totalRaw) * 100).toFixed(1) : "0";
console.log(
	`precompress: ${compressed} compressed, ${cached} cached, ${skipped} skipped, ${(totalRaw / 1024).toFixed(1)} KiB -> ${(totalBr / 1024).toFixed(1)} KiB (-${ratio}%, workers=${concurrency})`,
);
