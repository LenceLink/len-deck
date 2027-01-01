#!/usr/bin/env node
/**
 * 按 CPU 核数限流并发执行全部 6 个 tsconfig 的类型检查。
 * - 默认启用 --incremental 并将 .tsbuildinfo 落盘到 dist/.typecheck-cache/（已 gitignore）
 * - 默认并发数：高核主机取 CPU 可用核数，低核主机（<=2 核）默认 1 避免多 tsc 过载（均可通过 TYPECHECK_CONCURRENCY 覆盖）
 * - 非 Windows 下对 tsc 子进程降权（nice=10），避免资源争抢时拖慢宿主机服务
 * - 传入 --clean 可忽略缓存全量校验
 * - 按固定顺序缓冲并输出报错，避免并发日志交错
 */
import { spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { availableParallelism, cpus, setPriority } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runUnderHeavyLock, shouldUseHeavyLock } from "./with-heavy-lock.mjs";

// 低核 Linux 主机上通过宿主机级 flock 与其他 worktree 的 typecheck/build/test 串行排队，避免并发过载
if (shouldUseHeavyLock()) {
	const code = await runUnderHeavyLock({
		command: process.execPath,
		args: process.argv.slice(1),
	});
	process.exit(code);
}

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tscBin = join(root, "node_modules/typescript/bin/tsc");
const cacheDir = join(root, "dist/.typecheck-cache");
const cliArgs = process.argv.slice(2);
const clean = cliArgs.includes("--clean") || cliArgs.includes("--no-cache");
const requestedTargets = cliArgs.filter((arg) => arg && arg !== "--" && !arg.startsWith("-"));

const allProjects = [
	{ name: "server", config: "tsconfig.server.json" },
	{ name: "web", config: "web/tsconfig.json" },
	{ name: "tests", config: "tsconfig.tests.json" },
	{ name: "desktop", config: "desktop/tsconfig.json" },
	{ name: "extensions", config: "tsconfig.extensions.json" },
	{ name: "page-picker-ext", config: "plugins/page-picker/extension/tsconfig.json" },
];

let projects = allProjects;
if (requestedTargets.length > 0) {
	const selected = [];
	const seen = new Set();
	const unknown = [];
	for (const target of requestedTargets) {
		const matched = allProjects.find((proj) => proj.name === target || proj.config === target);
		if (!matched) {
			unknown.push(target);
			continue;
		}
		if (!seen.has(matched.name)) {
			seen.add(matched.name);
			selected.push(matched);
		}
	}
	if (unknown.length > 0) {
		process.stderr.write(
			`[typecheck] 未知目标: ${unknown.join(", ")}；可选: ${allProjects.map((p) => p.name).join(", ")}\n`,
		);
		process.exit(2);
	}
	projects = selected;
}

if (clean) {
	if (requestedTargets.length > 0) {
		await Promise.all(projects.map((p) => rm(join(cacheDir, `${p.name}.tsbuildinfo`), { force: true })));
	} else {
		await rm(cacheDir, { recursive: true, force: true });
	}
} else {
	await mkdir(cacheDir, { recursive: true });
}

function runProject(proj) {
	const args = [tscBin, "-p", proj.config, "--noEmit"];
	if (!clean) {
		args.push("--incremental", "--tsBuildInfoFile", join(cacheDir, `${proj.name}.tsbuildinfo`));
	}
	const cpuCount = typeof availableParallelism === "function" ? availableParallelism() : cpus().length;
	const childEnv = { ...process.env };
	// 低核 Linux 主机为 TypeScript 7 Go 原生 tsc 限制单 checker、内存软上限与 GC 节奏，避免单次校验把整机打进 Swap
	if (process.platform === "linux" && cpuCount > 0 && cpuCount <= 2) {
		const checkers = process.env.TYPECHECK_CHECKERS?.trim() || "1";
		if (checkers !== "0" && checkers !== "auto") {
			args.push("--checkers", checkers);
		}
		if (!childEnv.GOMEMLIMIT) childEnv.GOMEMLIMIT = "1500MiB";
		if (!childEnv.GOGC) childEnv.GOGC = "50";
	}
	return new Promise((resolve) => {
		const child = spawn(process.execPath, args, {
			cwd: root,
			env: childEnv,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (process.platform !== "win32" && child.pid) {
			try {
				setPriority(child.pid, 10);
			} catch {}
		}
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

/** 解析类型检查并发上限（默认按 CPU 核数，支持 TYPECHECK_CONCURRENCY 覆盖）。 */
function resolveConcurrency(total) {
	const envRaw = process.env.TYPECHECK_CONCURRENCY;
	if (envRaw !== undefined && envRaw.trim() !== "") {
		const parsed = Number.parseInt(envRaw, 10);
		if (Number.isFinite(parsed) && parsed >= 1) {
			return Math.min(total, parsed);
		}
	}
	const cpuCount = typeof availableParallelism === "function" ? availableParallelism() : cpus().length;
	// 低核主机（<=2 核）并发多个 tsc 易引发内存与 CPU 过载，默认串行；高核主机保持按核并发
	const defaultConcurrency = cpuCount > 0 && cpuCount <= 2 ? 1 : cpuCount || 1;
	return Math.max(1, Math.min(total, defaultConcurrency));
}

const concurrency = resolveConcurrency(projects.length);
const results = new Array(projects.length);
let nextIndex = 0;

async function worker() {
	while (nextIndex < projects.length) {
		const current = nextIndex++;
		results[current] = await runProject(projects[current]);
	}
}

await Promise.all(Array.from({ length: concurrency }, worker));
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
