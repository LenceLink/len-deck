#!/usr/bin/env node
/**
 * 并发执行全部 6 个 tsconfig 的类型检查。
 * - 默认启用 --incremental 并将 .tsbuildinfo 落盘到 dist/.typecheck-cache/（已 gitignore）
 * - 传入 --clean 可忽略缓存全量校验
 * - 按固定顺序缓冲并输出报错，避免并发日志交错
 */
import { spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tscBin = join(root, "node_modules/typescript/bin/tsc");
const cacheDir = join(root, "dist/.typecheck-cache");
const clean = process.argv.includes("--clean") || process.argv.includes("--no-cache");

const projects = [
	{ name: "server", config: "tsconfig.server.json" },
	{ name: "web", config: "web/tsconfig.json" },
	{ name: "tests", config: "tsconfig.tests.json" },
	{ name: "desktop", config: "desktop/tsconfig.json" },
	{ name: "extensions", config: "tsconfig.extensions.json" },
	{ name: "page-picker-ext", config: "plugins/page-picker/extension/tsconfig.json" },
];

if (clean) {
	await rm(cacheDir, { recursive: true, force: true });
} else {
	await mkdir(cacheDir, { recursive: true });
}

function runProject(proj) {
	const args = [tscBin, "-p", proj.config, "--noEmit"];
	if (!clean) {
		args.push("--incremental", "--tsBuildInfoFile", join(cacheDir, `${proj.name}.tsbuildinfo`));
	}
	return new Promise((resolve) => {
		const child = spawn(process.execPath, args, {
			cwd: root,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		child.stdout.on("data", (chunk) => {
			out += chunk.toString();
		});
		child.stderr.on("data", (chunk) => {
			out += chunk.toString();
		});
		child.once("error", (err) => {
			resolve({ proj, code: 1, output: `${err.message}\n` });
		});
		child.once("exit", (code, signal) => {
			const finalCode = signal ? 1 : (code ?? 1);
			const suffix = signal ? `\nTerminated by signal ${signal}\n` : "";
			resolve({ proj, code: finalCode, output: out + suffix });
		});
	});
}

const results = await Promise.all(projects.map(runProject));
let failed = false;
for (const r of results) {
	if (r.code !== 0) {
		failed = true;
		process.stderr.write(`\n[typecheck] ${r.proj.config} failed (exit ${r.code}):\n`);
		if (r.output) process.stderr.write(r.output);
	}
}

if (failed) {
	process.exitCode = 1;
}
