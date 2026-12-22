/** Provider 孤儿进程治理（Stage C 路 1）：登记 → 原子落盘 → 启动时按「PID + 进程身份」精准清扫；不调用任何 child_process API，无法确认一律 fail-closed。 */
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonAtomic } from "./atomic-file.js";
import { resolveDataDir } from "./data-dir.js";
import { createLogger } from "./logger.js";
const logger = createLogger("provider-processes");
/** 进程身份：pid + 进程组 + 跨重启唯一 token（Linux 下为 `${bootId}:${starttime}`）。 */
export interface ProcessIdentity {
	pid: number;
	pgid: number | null;
	token: string;
}
/** 三态探测结果：unknown 必须按 fail-closed 处理（保留登记、不发信号）。 */
export type InspectProcessResult =
	{ status: "alive"; identity: ProcessIdentity } | { status: "dead" } | { status: "unknown"; reason?: string };
export interface ProcessInspector {
	inspect(pid: number): Promise<InspectProcessResult>;
}
/** 解析 /proc/<pid>/stat：lastIndexOf(")") 跳过含空格/括号的 comm；after[0]=state、after[2]=pgid、after[19]=starttime。 */
export function parseProcStat(raw: string): { state: string; pgid: number | null; starttime: string } | null {
	if (typeof raw !== "string") return null;
	const closeIdx = raw.lastIndexOf(")");
	if (closeIdx < 0) return null;
	const tail = raw.slice(closeIdx + 1).trim();
	const after = tail.split(/\s+/);
	if (after.length <= 19) return null;
	const state = after[0] ?? "";
	if (!/^[A-Za-z]$/.test(state)) return null;
	const pgidRaw = after[2] ?? "";
	const pgid = /^\d+$/.test(pgidRaw) && Number(pgidRaw) > 0 ? Number(pgidRaw) : null;
	const starttime = after[19] ?? "";
	if (!/^\d+$/.test(starttime)) return null;
	return { state, pgid, starttime };
}
export interface ProcProcessInspectorOptions {
	readFile?: (path: string) => Promise<string>;
	platform?: NodeJS.Platform;
}
/** 基于 procfs 的 inspector；boot_id 每个实例只成功缓存一次。 */
export function createProcProcessInspector(options: ProcProcessInspectorOptions = {}): ProcessInspector {
	const readText = options.readFile ?? ((path: string) => readFile(path, "utf8"));
	const platform = options.platform ?? process.platform;
	let bootIdValue: string | null = null;
	let bootIdPromise: Promise<string> | null = null;
	const loadBootId = async (): Promise<string | null> => {
		if (bootIdValue) return bootIdValue;
		if (!bootIdPromise) {
			bootIdPromise = readText("/proc/sys/kernel/random/boot_id")
				.then((raw) => raw.trim())
				.catch(() => "");
		}
		const value = await bootIdPromise;
		if (!value) {
			bootIdPromise = null;
			return null;
		}
		bootIdValue = value;
		return value;
	};
	return {
		async inspect(pid: number): Promise<InspectProcessResult> {
			if (platform !== "linux") return { status: "unknown", reason: "unsupported_platform" };
			if (!Number.isInteger(pid) || pid <= 0) return { status: "unknown", reason: "invalid_pid" };
			const bootId = await loadBootId();
			if (!bootId) return { status: "unknown", reason: "boot_id_unavailable" };
			let raw: string;
			try {
				raw = await readText(`/proc/${pid}/stat`);
			} catch (error) {
				const code = errnoCode(error);
				if (code === "ENOENT" || code === "ESRCH") return { status: "dead" };
				if (code === "EPERM" || code === "EACCES") return { status: "unknown", reason: code.toLowerCase() };
				return { status: "unknown", reason: code ?? "read_proc_stat_failed" };
			}
			const parsed = parseProcStat(raw);
			if (!parsed) return { status: "unknown", reason: "unparsable_proc_stat" };
			if (parsed.state === "Z") return { status: "dead" };
			const token = `${bootId}:${parsed.starttime}`;
			return { status: "alive", identity: { pid, pgid: parsed.pgid, token } };
		},
	};
}

/** 默认 inspector（延迟读盘，构造本身无副作用）。 */
export const defaultProcessInspector: ProcessInspector = createProcProcessInspector();
export interface ProviderProcessRecord {
	schema: 1;
	id: string;
	cmd: string;
	label?: string;
	createdAt: string;
	owner: ProcessIdentity;
	child: ProcessIdentity;
	processGroup: boolean;
}

export interface TrackChildMeta {
	cmd: string;
	label?: string;
	processGroup: boolean;
}

export interface ProviderProcessHandle {
	id: string;
	filePath: string;
	/** true = 登记文件当前有效；false = 跳过 / 失败 / 已退出。 */
	ready: Promise<boolean>;
	unregister(): Promise<void>;
}

export interface ProviderProcessRegistryOptions {
	/** 显式登记目录（测试用）；不给则 join(resolveDataDir(dataDir), "provider-processes")。 */
	dir?: string;
	dataDir?: string;
	inspector?: ProcessInspector;
	/** 可注入原子写盘函数（测试写盘中退出竞态用，默认 writeJsonAtomic）。 */
	writeJsonFile?: typeof writeJsonAtomic;
}

export interface ProviderProcessRegistry {
	dir: string;
	trackChild(child: ChildProcess, meta: TrackChildMeta): ProviderProcessHandle;
}

function errnoCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const code = (error as NodeJS.ErrnoException).code;
	return typeof code === "string" && code ? code : undefined;
}

function createNoopHandle(): ProviderProcessHandle {
	return { id: "", filePath: "", ready: Promise.resolve(false), unregister: async () => {} };
}

// 当前进程身份按 inspector 实例缓存一次（仅缓存 alive 结果，瞬时失败/unknown 允许后续重试）。
const ownerIdentityCache = new WeakMap<ProcessInspector, Promise<InspectProcessResult>>();
function inspectOwner(inspector: ProcessInspector): Promise<InspectProcessResult> {
	let pending = ownerIdentityCache.get(inspector);
	if (!pending) {
		const request = inspector.inspect(process.pid);
		pending = request.then(
			(result) => {
				if (result.status !== "alive" && ownerIdentityCache.get(inspector) === pending) {
					ownerIdentityCache.delete(inspector);
				}
				return result;
			},
			(error) => {
				if (ownerIdentityCache.get(inspector) === pending) {
					ownerIdentityCache.delete(inspector);
				}
				throw error;
			},
		);
		ownerIdentityCache.set(inspector, pending);
	}
	return pending;
}

export function createProviderProcessRegistry(options: ProviderProcessRegistryOptions = {}): ProviderProcessRegistry {
	const dir = options.dir ?? join(resolveDataDir(options.dataDir), "provider-processes");
	const inspector = options.inspector ?? defaultProcessInspector;
	const writeJsonFile = options.writeJsonFile ?? writeJsonAtomic;
	const trackChild = (child: ChildProcess, meta: TrackChildMeta): ProviderProcessHandle => {
		const pid = child.pid;
		if (
			typeof pid !== "number" ||
			!Number.isInteger(pid) ||
			pid <= 1 ||
			child.exitCode !== null ||
			child.signalCode !== null
		) {
			return createNoopHandle();
		}
		const id = randomUUID();
		const filePath = join(dir, `${id}.json`);
		let exited = false;
		let exitHandled = false;
		let resolveReady!: (value: boolean) => void;
		const ready = new Promise<boolean>((resolve) => {
			resolveReady = resolve;
		});
		let writeChain: Promise<void> = Promise.resolve();
		let cleanupPromise: Promise<void> | null = null;
		const cleanupFile = (): Promise<void> => {
			if (!cleanupPromise) {
				cleanupPromise = rm(filePath, { force: true }).catch((error) => {
					logger.warn("provider_process_cleanup_failed", { id, pid, error });
				});
			}
			return cleanupPromise;
		};
		const removeExitListeners = (): void => {
			child.removeListener("exit", onExit);
			child.removeListener("close", onExit);
			child.removeListener("error", onExit);
		};
		const onExit = (): void => {
			exited = true;
			removeExitListeners();
			if (exitHandled) return;
			exitHandled = true;
			// 写盘可能仍在进行：等它结束后再清理，消除「先 exit 后落盘」的残留竞态。
			void writeChain.then(cleanupFile).then(() => resolveReady(false));
		};
		writeChain = (async () => {
			try {
				const ownerResult = await inspectOwner(inspector);
				if (exited || ownerResult.status !== "alive") return;
				const childResult = await inspector.inspect(pid);
				if (exited || childResult.status !== "alive") return;
				const record: ProviderProcessRecord = {
					schema: 1,
					id,
					cmd: meta.cmd,
					...(meta.label ? { label: meta.label } : {}),
					createdAt: new Date().toISOString(),
					owner: ownerResult.identity,
					child: childResult.identity,
					processGroup: meta.processGroup,
				};
				await mkdir(dir, { recursive: true, mode: 0o700 });
				await writeJsonFile(filePath, record, 2, { mode: 0o600 });
				if (exited) {
					await cleanupFile();
					return;
				}
				resolveReady(true);
			} catch (error) {
				logger.warn("provider_process_track_failed", { id, pid, error });
			} finally {
				resolveReady(false);
			}
		})();
		child.once("exit", onExit);
		child.once("close", onExit);
		child.once("error", onExit);
		let unregisterPromise: Promise<void> | null = null;
		const unregister = (): Promise<void> => {
			if (!unregisterPromise) {
				unregisterPromise = (async () => {
					exited = true;
					removeExitListeners();
					await writeChain.catch(() => {});
					await cleanupFile();
					resolveReady(false);
				})();
			}
			return unregisterPromise;
		};
		return { id, filePath, ready, unregister };
	};
	return { dir, trackChild };
}

function isProcessIdentity(value: unknown): value is ProcessIdentity {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const v = value as Record<string, unknown>;
	// pid / pgid 必须 > 1，杜绝损坏或伪造记录向 PID 1 或进程组 -1（POSIX 全体用户进程）发信号。
	const pgidOk = v.pgid === null || (typeof v.pgid === "number" && Number.isInteger(v.pgid) && v.pgid > 1);
	return (
		typeof v.pid === "number" &&
		Number.isInteger(v.pid) &&
		v.pid > 1 &&
		pgidOk &&
		typeof v.token === "string" &&
		v.token.length > 0
	);
}

/** 结构校验：损坏 JSON 或字段不合法返回 null（清扫侧据此删除且绝不发信号）。 */
export function parseProviderProcessRecord(raw: string): ProviderProcessRecord | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const r = parsed as Record<string, unknown>;
	if (r.schema !== 1) return null;
	if (typeof r.id !== "string" || !r.id) return null;
	if (typeof r.cmd !== "string" || !r.cmd) return null;
	if (r.label !== undefined && typeof r.label !== "string") return null;
	if (typeof r.createdAt !== "string" || !r.createdAt) return null;
	if (typeof r.processGroup !== "boolean") return null;
	if (!isProcessIdentity(r.owner) || !isProcessIdentity(r.child)) return null;
	return {
		schema: 1,
		id: r.id,
		cmd: r.cmd,
		...(r.label !== undefined ? { label: r.label } : {}),
		createdAt: r.createdAt,
		owner: r.owner,
		child: r.child,
		processGroup: r.processGroup,
	};
}

export interface SweepOrphanReport {
	scanned: number;
	killed: number;
	cleanedDead: number;
	cleanedCorrupt: number;
	skippedAliveOwner: number;
	skippedPidReused: number;
	skippedUnknown: number;
	errors: number;
}

export interface SweepOrphanOptions {
	dir?: string;
	dataDir?: string;
	inspector?: ProcessInspector;
	/** 可注入发信号函数（默认 process.kill）。 */
	sendSignal?: (pid: number, signal: NodeJS.Signals) => void;
	currentPid?: number;
	currentOwnerToken?: string;
}

function emptyReport(): SweepOrphanReport {
	return {
		scanned: 0,
		killed: 0,
		cleanedDead: 0,
		cleanedCorrupt: 0,
		skippedAliveOwner: 0,
		skippedPidReused: 0,
		skippedUnknown: 0,
		errors: 0,
	};
}

async function removeQuietly(filePath: string): Promise<void> {
	try {
		await rm(filePath, { force: true });
	} catch (error) {
		logger.warn("provider_process_remove_failed", { file: filePath, error });
	}
}

type KillOutcome = "killed" | "gone" | "error";

/** 清理崩溃残留的原子写盘临时文件门槛（避免误删当前并发写盘中的 .tmp）。 */
const STALE_TMP_MS = 60_000;

function killMatchedOrphan(
	record: ProviderProcessRecord,
	identity: ProcessIdentity,
	sendSignal: (pid: number, signal: NodeJS.Signals) => void,
): KillOutcome {
	const targetPid = record.child.pid;
	// 防御性硬闸：绝不向 PID <= 1 或进程组 -1 发信号。
	if (!Number.isInteger(targetPid) || targetPid <= 1) return "error";
	const attempt = (pid: number): { ok: true } | { ok: false; code?: string; error?: unknown } => {
		try {
			sendSignal(pid, "SIGKILL");
			return { ok: true };
		} catch (error) {
			return { ok: false, code: errnoCode(error), error };
		}
	};
	let result: { ok: true } | { ok: false; code?: string; error?: unknown };
	if (record.processGroup && identity.pgid === targetPid) {
		result = attempt(-targetPid);
		// 进程组不存在（ESRCH）回退单杀；其他错误（如 EPERM）不降级、不删文件。
		if (!result.ok && result.code === "ESRCH") result = attempt(targetPid);
	} else if (record.processGroup) {
		// 子进程创建独立组后自改 pgid 移出原组：先清原组残留后代（忽略 ESRCH），再杀子进程本体。
		const groupRes = attempt(-targetPid);
		const selfRes = attempt(targetPid);
		if (selfRes.ok || groupRes.ok) {
			result = { ok: true };
		} else if (!groupRes.ok && groupRes.code !== "ESRCH") {
			result = groupRes;
		} else {
			result = selfRes;
		}
	} else {
		result = attempt(targetPid);
	}
	if (result.ok) {
		logger.info("provider_process_orphan_killed", { id: record.id, pid: targetPid, cmd: record.cmd });
		return "killed";
	}
	if (result.code === "ESRCH") return "gone";
	logger.warn("provider_process_kill_failed", {
		id: record.id,
		pid: targetPid,
		cmd: record.cmd,
		code: result.code,
		error: result.error,
	});
	return "error";
}

/** 启动时清扫孤儿：按登记记录里的 owner / child 身份精确匹配，绝不按 argv 或进程名猜杀。 */
export async function sweepOrphanProviderProcesses(options: SweepOrphanOptions = {}): Promise<SweepOrphanReport> {
	const report = emptyReport();
	const dir = options.dir ?? join(resolveDataDir(options.dataDir), "provider-processes");
	const inspector = options.inspector ?? defaultProcessInspector;
	const sendSignal = options.sendSignal ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
	const currentPid = options.currentPid ?? process.pid;
	let entries: import("node:fs").Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return report;
		report.errors++;
		logger.warn("provider_process_sweep_readdir_failed", { dir, error });
		return report;
	}
	let currentOwnerToken = options.currentOwnerToken;
	if (currentOwnerToken === undefined) {
		try {
			const self = await inspector.inspect(currentPid);
			if (self.status === "alive") currentOwnerToken = self.identity.token;
		} catch (error) {
			logger.warn("provider_process_sweep_self_inspect_failed", { pid: currentPid, error });
		}
	}
	// 顺手清理上次异常崩溃滞留的原子写盘临时文件（保留近期并发写盘的 .tmp）。
	const nowMs = Date.now();
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".tmp")) continue;
		const tmpPath = join(dir, entry.name);
		try {
			const st = await stat(tmpPath);
			if (nowMs - st.mtimeMs >= STALE_TMP_MS) await removeQuietly(tmpPath);
		} catch {
			// 并发被清理或已消失时忽略
		}
	}
	const names = entries
		.filter((e) => e.isFile() && e.name.endsWith(".json"))
		.map((e) => e.name)
		.sort();
	for (const name of names) {
		report.scanned++;
		const filePath = join(dir, name);
		let raw: string;
		try {
			raw = await readFile(filePath, "utf8");
		} catch (error) {
			if (errnoCode(error) === "ENOENT") continue;
			report.errors++;
			logger.warn("provider_process_sweep_read_failed", { file: name, error });
			continue;
		}
		const record = parseProviderProcessRecord(raw);
		if (!record) {
			await removeQuietly(filePath);
			report.cleanedCorrupt++;
			continue;
		}
		// 与本轮启动并发登记的当前进程：token 匹配时保留，避免误删自己刚写的文件。
		if (record.owner.pid === currentPid && currentOwnerToken && record.owner.token === currentOwnerToken) {
			report.skippedAliveOwner++;
			continue;
		}
		let ownerResult: InspectProcessResult;
		try {
			ownerResult = await inspector.inspect(record.owner.pid);
		} catch (error) {
			report.errors++;
			logger.warn("provider_process_sweep_inspect_failed", { file: name, role: "owner", error });
			continue;
		}
		if (ownerResult.status === "unknown") {
			report.skippedUnknown++;
			continue;
		}
		if (ownerResult.status === "alive" && ownerResult.identity.token === record.owner.token) {
			report.skippedAliveOwner++;
			continue;
		}
		// 到这里确认原 owner 已死（dead / 僵尸 / owner PID 复用）。
		if (record.child.pid === currentPid) {
			await removeQuietly(filePath);
			report.skippedPidReused++;
			continue;
		}
		let childResult: InspectProcessResult;
		try {
			childResult = await inspector.inspect(record.child.pid);
		} catch (error) {
			report.errors++;
			logger.warn("provider_process_sweep_inspect_failed", { file: name, role: "child", error });
			continue;
		}
		if (childResult.status === "dead") {
			await removeQuietly(filePath);
			report.cleanedDead++;
			continue;
		}
		if (childResult.status === "unknown") {
			report.skippedUnknown++;
			continue;
		}
		if (childResult.identity.token !== record.child.token) {
			await removeQuietly(filePath);
			report.skippedPidReused++;
			continue;
		}
		const outcome = killMatchedOrphan(record, childResult.identity, sendSignal);
		if (outcome === "killed") {
			await removeQuietly(filePath);
			report.killed++;
		} else if (outcome === "gone") {
			await removeQuietly(filePath);
			report.cleanedDead++;
		} else {
			report.errors++;
		}
	}
	const hasActivity =
		report.killed +
			report.cleanedDead +
			report.cleanedCorrupt +
			report.skippedAliveOwner +
			report.skippedPidReused +
			report.skippedUnknown +
			report.errors >
		0;
	if (hasActivity) {
		const fields = { ...report, dir };
		if (report.errors > 0) logger.warn("provider_process_sweep", fields);
		else logger.info("provider_process_sweep", fields);
	}
	return report;
}

let defaultRegistry: ProviderProcessRegistry | null = null;

/** 配置全局默认 registry；未显式配置前为 null（VITEST 环境不会误写宿主 ~/.pi-web）。 */
export function configureDefaultProviderProcessRegistry(registry: ProviderProcessRegistry | null): void {
	defaultRegistry = registry;
}

export function getDefaultProviderProcessRegistry(): ProviderProcessRegistry | null {
	return defaultRegistry;
}

/** 启动期入口：配置默认 registry 并异步执行一次孤儿清扫（清扫失败不阻断启动）。 */
export function initProviderProcessGovernance(dataDir?: string): Promise<SweepOrphanReport> {
	const registry = createProviderProcessRegistry({ dataDir });
	configureDefaultProviderProcessRegistry(registry);
	return sweepOrphanProviderProcesses({ dataDir }).catch((error) => {
		logger.warn("provider_process_init_sweep_failed", { dataDir, error });
		return emptyReport();
	});
}
