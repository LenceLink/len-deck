#!/usr/bin/env node
/**
 * 宿主机级重任务跨进程互斥锁（基于 Linux flock）。
 *
 * 设计目的：
 * - 低核主机（<=2 核 Linux，如 2 核 ARM）在多 worktree / 多终端并发运行
 *   typecheck / vitest / vite build 时，极易把内存与 Swap 打满导致服务假死。
 * - 将所有重型命令统一挂到同一把宿主机锁（默认 /tmp/len-deck-heavy-job.lock），
 *   由内核级 flock 串行排队；进程被 kill 或 OOM 退出时内核自动释放锁，无死锁残留。
 * - 通过环境变量 LEN_DECK_HEAVY_LOCK_HELD=1 支持进程树重入（如 build 内部调用
 *   build:web / build:server 不会自死锁）。
 *
 * 环境变量：
 * - LEN_DECK_HEAVY_LOCK: "1"/"true" 强制启用（仅 Linux），"0"/"false" 强制禁用；
 *   未设置时默认仅在 Linux 且 CPU 核数 <= 2 时启用。
 * - LEN_DECK_HEAVY_LOCK_FILE: 自定义锁文件路径。
 *
 * CLI 用法：
 * - node scripts/with-heavy-lock.mjs -- <cmd> [args...]
 * - node scripts/with-heavy-lock.mjs --shell "<command line>"
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { availableParallelism, cpus, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HELD_ENV = "LEN_DECK_HEAVY_LOCK_HELD";
const ENABLE_ENV = "LEN_DECK_HEAVY_LOCK";
const FILE_ENV = "LEN_DECK_HEAVY_LOCK_FILE";
const SLICE_ENV = "LEN_DECK_HEAVY_SLICE";
const NO_CGROUP_ENV = "LEN_DECK_HEAVY_NO_CGROUP";
const DEFAULT_SLICE = "len-deck-jobs.slice";

/** 获取当前主机可用 CPU 核数。 */
export function getCpuCount() {
	return typeof availableParallelism === "function" ? availableParallelism() : cpus().length;
}

/** 解析宿主机级重任务锁文件路径。 */
export function resolveHeavyLockFile() {
	const custom = process.env[FILE_ENV]?.trim();
	return custom || join(tmpdir(), "len-deck-heavy-job.lock");
}

/** 判断当前进程是否需要获取跨进程重任务锁。 */
export function shouldUseHeavyLock() {
	// 外层父进程已持锁，跳过重入避免自死锁
	if (process.env[HELD_ENV] === "1") {
		return false;
	}
	// flock 仅在 Linux 上使用；Windows 等高核桌面环境直接透传
	if (process.platform !== "linux") {
		return false;
	}
	const raw = process.env[ENABLE_ENV]?.trim().toLowerCase();
	if (raw === "0" || raw === "false" || raw === "off") {
		return false;
	}
	if (raw === "1" || raw === "true" || raw === "on") {
		return true;
	}
	const cpuCount = getCpuCount();
	return cpuCount > 0 && cpuCount <= 2;
}

/** Windows 下为 cmd.exe 拼接安全参数字符串，避免 spawn(cmd, args, { shell: true }) 触发 DEP0190。 */
function quoteWinArg(arg) {
	if (arg === "") return '""';
	if (!/[\s"&|<>^()]/.test(arg)) return arg;
	return `"${arg.replace(/"/g, '\\"')}"`;
}

/** 启动子进程并透传信号与退出码。 */
function runChild(file, args, options) {
	return new Promise((resolve) => {
		const child = spawn(file, args, options);
		const onSigInt = () => {
			try {
				child.kill("SIGINT");
			} catch {}
		};
		const onSigTerm = () => {
			try {
				child.kill("SIGTERM");
			} catch {}
		};
		process.on("SIGINT", onSigInt);
		process.on("SIGTERM", onSigTerm);

		const cleanup = () => {
			process.off("SIGINT", onSigInt);
			process.off("SIGTERM", onSigTerm);
		};

		child.once("error", (err) => {
			cleanup();
			process.stderr.write(`[heavy-lock] 启动命令失败: ${err.message}\n`);
			resolve(1);
		});
		child.once("exit", (code, signal) => {
			cleanup();
			if (signal) {
				resolve(1);
				return;
			}
			resolve(code ?? 1);
		});
	});
}

/** 直接执行目标命令（不套 flock）。 */
function runDirect({ command, args = [], shellCommand, env }) {
	if (shellCommand !== undefined) {
		return runChild(shellCommand, [], {
			stdio: "inherit",
			shell: true,
			env,
		});
	}
	if (command === "node") {
		return runChild(process.execPath, args, {
			stdio: "inherit",
			env,
		});
	}
	if (process.platform === "win32") {
		const cmdLine = [quoteWinArg(command), ...args.map(quoteWinArg)].join(" ");
		return runChild(cmdLine, [], {
			stdio: "inherit",
			shell: true,
			env,
		});
	}
	return runChild(command, args, {
		stdio: "inherit",
		env,
	});
}

/**
 * 探测低核 Linux 上的重任务隔离前缀（独立 systemd slice + 提高 oom_score_adj），
 * 避免重任务继承父服务负向 oom_score_adj 或挤占主服务 cgroup；不可用时静默降级。
 */
function resolveIsolationPrefix(env) {
	if (process.platform !== "linux" || env[NO_CGROUP_ENV] === "1") {
		return [];
	}
	const prefix = [];
	const slice = env[SLICE_ENV]?.trim() || DEFAULT_SLICE;
	const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
	if (isRoot && slice && existsSync(`/etc/systemd/system/${slice}`)) {
		const probe = spawnSync("systemd-run", ["--quiet", "--scope", `--slice=${slice}`, "--", "true"], {
			stdio: "ignore",
		});
		if (!probe.error && probe.status === 0) {
			prefix.push("systemd-run", "--quiet", "--scope", `--slice=${slice}`, "--");
		}
	}
	// 切断父服务（如 OOMScoreAdjust=-200）的免死继承，内存告急时优先牺牲重任务本身
	const choomProbe = spawnSync("choom", ["-n", "200", "--", "true"], { stdio: "ignore" });
	if (!choomProbe.error && choomProbe.status === 0) {
		prefix.push("choom", "-n", "200", "--");
	}
	return prefix;
}

/**
 * 在宿主机跨进程重任务锁保护下执行命令（不需要加锁时直接执行）。
 * @param {{ command?: string; args?: string[]; shellCommand?: string; env?: NodeJS.ProcessEnv }} opts
 * @returns {Promise<number>} 子进程退出码
 */
export async function runUnderHeavyLock(opts) {
	const baseEnv = opts.env ?? process.env;
	if (!shouldUseHeavyLock()) {
		return runDirect({ ...opts, env: baseEnv });
	}

	const lockFile = resolveHeavyLockFile();
	// 探测 flock 可用性及锁是否正在被其他进程占用
	const probe = spawnSync("flock", ["-n", lockFile, "true"], { stdio: "ignore" });
	if (probe.error && probe.error.code === "ENOENT") {
		process.stderr.write("[heavy-lock] 未找到 flock，降级为无锁执行\n");
		return runDirect({ ...opts, env: baseEnv });
	}
	if (probe.status !== 0) {
		process.stderr.write(`[heavy-lock] 检测到其他重任务正在运行，排队等待锁释放 (${lockFile})...\n`);
	}

	const childEnv = {
		...baseEnv,
		[HELD_ENV]: "1",
		[FILE_ENV]: lockFile,
	};
	const isolationPrefix = resolveIsolationPrefix(baseEnv);
	const targetArgs =
		opts.shellCommand !== undefined
			? ["/bin/sh", "-c", opts.shellCommand]
			: [opts.command === "node" ? process.execPath : opts.command, ...(opts.args ?? [])];
	const flockArgs = [lockFile, ...isolationPrefix, ...targetArgs];

	return runChild("flock", flockArgs, {
		stdio: "inherit",
		env: childEnv,
	});
}

/** 解析 CLI 参数并执行。 */
async function main() {
	const argv = process.argv.slice(2);
	if (argv.length === 0) {
		process.stderr.write('用法: node scripts/with-heavy-lock.mjs (-- <cmd> [args...] | --shell "<cmdLine>")\n');
		process.exitCode = 2;
		return;
	}

	if (argv[0] === "--shell") {
		const shellCommand = argv.slice(1).join(" ").trim();
		if (!shellCommand) {
			process.stderr.write("[heavy-lock] --shell 缺少命令字符串\n");
			process.exitCode = 2;
			return;
		}
		process.exitCode = await runUnderHeavyLock({ shellCommand });
		return;
	}

	const cmdParts = argv[0] === "--" ? argv.slice(1) : argv;
	const [command, ...args] = cmdParts;
	if (!command) {
		process.stderr.write("[heavy-lock] 缺少要执行的命令\n");
		process.exitCode = 2;
		return;
	}
	process.exitCode = await runUnderHeavyLock({ command, args });
}

function isDirectExecution() {
	if (!process.argv[1]) return false;
	const entry = resolve(process.argv[1]);
	const self = resolve(fileURLToPath(import.meta.url));
	return process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
}

if (isDirectExecution()) {
	await main();
}
