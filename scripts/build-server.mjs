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

/**
 * 收集源码目录下应产出 .js/.mjs 的 .ts/.mts 文件，并返回在输出目录中缺失产物的列表。
 * 排除 .d.ts / .d.mts 声明文件以及隐藏目录/node_modules。
 */
async function findMissingOutputs(srcDir, outDir) {
	if (!existsSync(srcDir)) return [];
	const missing = [];
	async function walk(dir) {
		const entries = await readdir(dir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
			const fullPath = join(dir, entry.name);
			if (entry.isDirectory()) {
				await walk(fullPath);
				continue;
			}
			if (entry.name.endsWith(".d.ts") || entry.name.endsWith(".d.mts")) continue;
			if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".mts")) continue;
			const relPath = relative(srcDir, fullPath).replace(/\.(ts|mts)$/, (ext) =>
				ext === ".mts" ? ".mjs" : ".js",
			);
			if (!existsSync(join(outDir, relPath))) {
				missing.push(relPath);
			}
		}
	}
	await walk(srcDir);
	return missing;
}

/** 清理输出目录下源 .ts 已不存在的孤儿 .js/.d.ts/.map 文件 */
async function pruneOrphanOutputs(outDir, srcDir) {
	if (!existsSync(outDir)) return;
	const entries = await readdir(outDir, { withFileTypes: true });
	for (const entry of entries) {
		const fullPath = join(outDir, entry.name);
		if (entry.isDirectory()) {
			if (SKIP_DIRS.has(fullPath)) continue;
			await pruneOrphanOutputs(fullPath, join(srcDir, entry.name));
			continue;
		}
		const match = entry.name.match(/^(.+?)(?:\.d\.ts|\.js\.map|\.js)$/);
		if (!match) continue;
		const baseName = match[1];
		const srcTs = join(srcDir, `${baseName}.ts`);
		const srcMts = join(srcDir, `${baseName}.mts`);
		if (!existsSync(srcTs) && !existsSync(srcMts)) {
			await rm(fullPath, { force: true });
		}
	}
}

const srcServer = join(root, "server");
const srcShared = join(root, "shared");

if (clean) {
	await rm(distServer, { recursive: true, force: true });
	await rm(buildInfoFile, { force: true });
} else {
	await pruneOrphanOutputs(distServer, srcServer);
	await pruneOrphanOutputs(distShared, srcShared);
	// 若增量缓存存在但产物有缺失（如切分支/手动删过 dist/构建中断），清除缓存强制全量重编
	if (existsSync(buildInfoFile)) {
		const missing = [
			...(await findMissingOutputs(srcServer, distServer)),
			...(await findMissingOutputs(srcShared, distShared)),
		];
		if (missing.length > 0) {
			console.warn(
				`[build-server] 检测到 ${missing.length} 个源文件缺少编译产物（如 ${missing[0]}），清理增量缓存并触发全量重编`,
			);
			await rm(buildInfoFile, { force: true });
		}
	}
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

if (exitCode === 0) {
	const remainingMissing = [
		...(await findMissingOutputs(srcServer, distServer)),
		...(await findMissingOutputs(srcShared, distShared)),
	];
	if (remainingMissing.length > 0) {
		console.error(
			`[build-server] 编译完成但仍缺少 ${remainingMissing.length} 个产物（如 ${remainingMissing[0]}）`,
		);
		process.exitCode = 1;
	} else {
		process.exitCode = 0;
	}
} else {
	process.exitCode = exitCode;
}
