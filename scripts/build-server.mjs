#!/usr/bin/env node
/**
 * 编译后端 TypeScript（tsconfig.server.json）。
 * - 默认启用增量编译（--incremental），并在编译前自动清理 dist/server 与 dist/shared 下
 *   对应源 .ts 已删除的孤儿产物，避免文件删除/重命名后的残留。
 * - 传入 --clean 时执行全量清空后重编。
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const distServer = join(root, "dist/server");
const distShared = join(root, "dist/shared");
const buildInfoFile = join(root, "dist/.server.tsbuildinfo");
const clean = process.argv.includes("--clean");

/** 跳过非 tsc 产出的拷贝目录（由 copy-dsh-runtime.mjs 维护） */
const SKIP_DIRS = new Set([join(distServer, "dsh/runtime")]);

/** 清理输出目录下源 .ts 已不存在的孤儿 .js/.d.ts/.map 文件 */
async function pruneOrphanOutputs(outDir, srcDir) {
	if (!existsSync(outDir)) return;
	const entries = await readdir(outDir, { withFileTypes: true });
	for (const entry of entries) {
		const fullPath = join(outDir, entry.name);
		if (entry.isDirectory()) {
			if (SKIP_DIRS.has(fullPath)) continue;
			await pruneOrphanOutputs(fullPath, srcDir);
			continue;
		}
		const match = entry.name.match(/^(.+?)(?:\.d\.ts|\.js\.map|\.js)$/);
		if (!match) continue;
		const relDir = relative(outDir, dirname(fullPath));
		const baseName = match[1];
		const srcTs = join(srcDir, relDir, `${baseName}.ts`);
		const srcMts = join(srcDir, relDir, `${baseName}.mts`);
		if (!existsSync(srcTs) && !existsSync(srcMts)) {
			await rm(fullPath, { force: true });
		}
	}
}

if (clean) {
	await rm(distServer, { recursive: true, force: true });
	await rm(buildInfoFile, { force: true });
} else {
	await pruneOrphanOutputs(distServer, join(root, "server"));
	await pruneOrphanOutputs(distShared, join(root, "shared"));
}

const tscArgs = [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.server.json"];
if (!clean) {
	tscArgs.push("--incremental", "--tsBuildInfoFile", buildInfoFile);
}

const exitCode = await new Promise((resolve, reject) => {
	const child = spawn(process.execPath, tscArgs, {
		cwd: root,
		stdio: "inherit",
	});
	child.once("error", reject);
	child.once("exit", (code, signal) => {
		if (signal) reject(new Error(`Server build terminated by ${signal}`));
		else resolve(code ?? 1);
	});
});
process.exitCode = exitCode;
