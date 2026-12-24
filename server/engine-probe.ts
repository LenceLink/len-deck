import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { runtimeBaseCandidates } from "./domains/dsh-runtime-paths.js";
import { runProcess } from "./run-process.js";
import type { EngineStatus } from "./protocol.js";
import {
	compareVersions,
	defaultFetcher,
	fetchLatest,
	NPM_DEFAULT_REGISTRY,
	type LocalPackage,
} from "./update-check.js";
import { probeGlobalPackage } from "./global-loader.js";
import { ENGINE_CATALOG, ENGINE_IDS, isEngineId, type BuiltinEngineId } from "./engine-catalog.js";
import { probeEngineCliVersion, resolveEngineCliLaunch } from "./engine-cli.js";
import { sdkCopies, type SdkCopy } from "./sdk-origin.js";

export interface EnginePackageMeta {
	id: string;
	packageName: string;
	cliPackageName?: string | null;
	acpPackageName?: string | null;
	installCommand: string;
}

export const ENGINE_PACKAGES: Record<string, EnginePackageMeta> = Object.fromEntries(
	Object.values(ENGINE_CATALOG)
		.filter((engine): engine is (typeof ENGINE_CATALOG)[BuiltinEngineId] => engine.packageName !== null)
		.map((engine) => [engine.id, engine]),
);

const CACHE_TTL_MS = 5 * 60 * 1000;
const REGISTRY_CACHE_TTL_MS = 5 * 60 * 1000;

interface RegistryCacheEntry {
	at: number;
	latest: string | null;
}
const registryCache = new Map<string, RegistryCacheEntry>();

interface EngineEntry {
	status: EngineStatus;
	probedAt: number;
	updating: boolean;
	uninstalling: boolean;
}

const engineRegistry = new Map<string, EngineEntry>([
	...Object.values(ENGINE_PACKAGES).map((engine): [string, EngineEntry] => [
		engine.id,
		{
			status: {
				id: engine.id,
				installed: engine.id === "pi",
				packageName: engine.packageName,
				...(engine.id === "pi" ? { version: VERSION } : {}),
			},
			probedAt: 0,
			updating: false,
			uninstalling: false,
		},
	]),
	[
		"agy",
		{
			status: {
				id: "agy",
				installed: false,
			},
			probedAt: 0,
			updating: false,
			uninstalling: false,
		},
	],
	[
		"agy-acp",
		{
			status: {
				id: "agy-acp",
				installed: false,
			},
			probedAt: 0,
			updating: false,
			uninstalling: false,
		},
	],
	[
		"agy-quick",
		{
			status: {
				id: "agy-quick",
				installed: false,
			},
			probedAt: 0,
			updating: false,
			uninstalling: false,
		},
	],
	[
		"agy-q",
		{
			status: {
				id: "agy-q",
				installed: false,
			},
			probedAt: 0,
			updating: false,
			uninstalling: false,
		},
	],
	[
		"cursor-acp",
		{
			status: {
				id: "cursor-acp",
				installed: false,
			},
			probedAt: 0,
			updating: false,
			uninstalling: false,
		},
	],
]);

function toPublicStatus(entry: EngineEntry): EngineStatus {
	return {
		...entry.status,
		...(entry.updating ? { updating: true } : {}),
		...(entry.uninstalling ? { uninstalling: true } : {}),
	};
}

export async function checkPackageLatest(packageName: string, force = false): Promise<string | null> {
	const now = Date.now();
	const cached = registryCache.get(packageName);
	if (!force && cached && now - cached.at < REGISTRY_CACHE_TTL_MS) {
		return cached.latest;
	}
	try {
		const res = await fetchLatest(defaultFetcher, packageName, NPM_DEFAULT_REGISTRY, null);
		registryCache.set(packageName, { at: now, latest: res.latest });
		return res.latest;
	} catch {
		return cached?.latest ?? null;
	}
}

export async function enrichWithUpdateInfo(status: EngineStatus, force = false): Promise<EngineStatus> {
	if (!status.installed || !status.packageName || !status.version) {
		return status;
	}
	try {
		const latest = await checkPackageLatest(status.packageName, force);
		if (latest) {
			status.latestVersion = latest;
			// 若磁盘已安装更高版本（待重启生效），按磁盘版本判断是否仍有更新，避免重复触发 npm i -g
			const effectiveInstalled = status.installedVersion ?? status.version;
			status.hasUpdate = compareVersions(latest, effectiveInstalled) > 0;
		}
	} catch {}
	return status;
}

export function probePi(options?: { copies?: SdkCopy[]; currentVersion?: string }): EngineStatus {
	const currentVersion = options?.currentVersion ?? VERSION;
	let diskVersion: string | null = null;
	try {
		const copies = options?.copies ?? sdkCopies(import.meta.url);
		for (const copy of copies) {
			if (copy.version && (!diskVersion || compareVersions(copy.version, diskVersion) > 0)) {
				diskVersion = copy.version;
			}
		}
	} catch {}
	const pendingRestart = Boolean(diskVersion && compareVersions(diskVersion, currentVersion) > 0);
	return {
		id: "pi",
		installed: true,
		packageName: ENGINE_PACKAGES.pi.packageName,
		version: currentVersion,
		...(pendingRestart && diskVersion ? { installedVersion: diskVersion, pendingRestart: true } : {}),
	};
}

export async function probeDsh(force = false): Promise<EngineStatus> {
	const pkgName = ENGINE_PACKAGES.dsh.packageName;

	try {
		const globalProbe = probeGlobalPackage(pkgName, { refresh: force });
		if (globalProbe.installed) {
			return { id: "dsh", installed: true, packageName: pkgName, version: globalProbe.version };
		}
	} catch {}

	try {
		for (const root of runtimeBaseCandidates()) {
			if (!root) continue;
			const dshPkgJson = join(root, "@deepseek-ai", "dsh", "package.json");
			if (existsSync(dshPkgJson)) {
				try {
					const pkg = JSON.parse(readFileSync(dshPkgJson, "utf8")) as { version?: string };
					return { id: "dsh", installed: true, packageName: pkgName, version: pkg.version };
				} catch {
					return { id: "dsh", installed: true, packageName: pkgName };
				}
			}

			const flatBase = join(root, "@deepseek-ai", "dsh-base", "cordis.patch.yml");
			const flatBoot = join(root, "@deepseek-ai", "dsh-app-boot", "lib", "index.js");
			if (existsSync(flatBase) && existsSync(flatBoot)) {
				return { id: "dsh", installed: true, packageName: pkgName };
			}

			const nestedBase = join(
				root,
				"@deepseek-ai",
				"dsh",
				"node_modules",
				"@deepseek-ai",
				"dsh-base",
				"cordis.patch.yml",
			);
			const nestedBoot = join(
				root,
				"@deepseek-ai",
				"dsh",
				"node_modules",
				"@deepseek-ai",
				"dsh-app-boot",
				"lib",
				"index.js",
			);
			if (existsSync(nestedBase) && existsSync(nestedBoot)) {
				return { id: "dsh", installed: true, packageName: pkgName };
			}
		}
	} catch {}

	const cliProbe = await probeEngineCliVersion("dsh");
	if (cliProbe.available) return { id: "dsh", installed: true, packageName: pkgName, version: cliProbe.version };

	return { id: "dsh", installed: false, packageName: pkgName };
}

export async function probeClaude(force = false): Promise<EngineStatus> {
	const pkgName = ENGINE_PACKAGES.claude.packageName;
	try {
		const res = await probeEngineCliVersion("claude");
		if (res.available) {
			return {
				id: "claude",
				installed: true,
				packageName: pkgName,
				version: res.version,
			};
		}
	} catch {}

	try {
		const globalProbe = probeGlobalPackage(pkgName, { refresh: force });
		if (globalProbe.installed) {
			return {
				id: "claude",
				installed: true,
				packageName: pkgName,
				version: globalProbe.version,
			};
		}
	} catch {}

	return { id: "claude", installed: false, packageName: pkgName };
}

export async function probeDurable(force = false): Promise<EngineStatus> {
	const pkgName = ENGINE_PACKAGES.durable.packageName;
	try {
		const probe = probeGlobalPackage(pkgName, { refresh: force });
		if (probe.installed) {
			return {
				id: "durable",
				installed: true,
				packageName: pkgName,
				version: probe.version,
			};
		}
	} catch {}
	return { id: "durable", installed: false, packageName: pkgName };
}

const inFlightProbes = new Map<string, Promise<EngineStatus>>();

export async function probeEngine(id: string, force = false, refreshRegistry = force): Promise<EngineStatus> {
	const entry = engineRegistry.get(id);
	if (!force && entry && entry.probedAt > 0 && Date.now() - entry.probedAt < CACHE_TTL_MS) {
		return toPublicStatus(entry);
	}
	const inflightKey = `${id}:${force ? 1 : 0}`;
	const existingFlight = inFlightProbes.get(inflightKey);
	if (existingFlight) return existingFlight;
	const task = (async (): Promise<EngineStatus> => {
		let result: EngineStatus;
		if (id === "pi") {
			result = probePi();
		} else if (id === "dsh") {
			result = await probeDsh(force);
		} else if (id === "claude") {
			result = await probeClaude(force);
		} else if (id === "codex") {
			const probe = await probeEngineCliVersion("codex", undefined, force);
			result = {
				id: "codex",
				installed: probe.available,
				version: probe.version ? probe.version.replace(/^codex(?:-cli)?\s+/i, "") : probe.version,
				packageName: ENGINE_PACKAGES.codex.packageName,
			};
		} else if (id === "durable") {
			result = await probeDurable(force);
		} else if (id === "agy" || id === "agy-acp" || id === "agy-quick" || id === "agy-q") {
			const probe = await probeEngineCliVersion("agy", undefined, force);
			result = {
				id,
				installed: probe.available,
				version: probe.version,
			};
		} else if (id === "codebuddy-acp") {
			const probe = await probeEngineCliVersion("codebuddy-acp", undefined, force);
			// 清洗可能带命令前缀的版本输出，避免 npm 更新比较误判 hasUpdate
			const version = probe.version?.match(/(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/)?.[1] ?? probe.version;
			result = {
				id,
				installed: probe.available,
				version,
				packageName: ENGINE_PACKAGES["codebuddy-acp"].packageName,
			};
		} else if (id === "qoder-acp") {
			const probe = await probeEngineCliVersion("qoder-acp", undefined, force);
			// 清洗 `qodercli 1.2.1` 等带命令前缀的输出，避免版本比较误判 hasUpdate
			const version = probe.version?.match(/(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/)?.[1] ?? probe.version;
			result = {
				id,
				installed: probe.available,
				version,
				packageName: ENGINE_PACKAGES["qoder-acp"].packageName,
			};
		} else if (id === "cursor-acp") {
			const probe = await probeEngineCliVersion("cursor-acp", undefined, force);
			const version = probe.version?.match(/(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/)?.[1] ?? probe.version;
			result = {
				id,
				installed: probe.available,
				version,
			};
		} else {
			result = { id: id as any, installed: false };
		}
		await enrichWithUpdateInfo(result, refreshRegistry);
		const prevEntry = engineRegistry.get(id);
		const updatedEntry: EngineEntry = {
			status: result,
			probedAt: Date.now(),
			updating: prevEntry?.updating ?? false,
			uninstalling: prevEntry?.uninstalling ?? false,
		};
		engineRegistry.set(id, updatedEntry);
		return toPublicStatus(updatedEntry);
	})();
	inFlightProbes.set(inflightKey, task);
	try {
		return await task;
	} finally {
		if (inFlightProbes.get(inflightKey) === task) {
			inFlightProbes.delete(inflightKey);
		}
	}
}

export async function probeAllEngines(force = false, refreshRegistry = force): Promise<EngineStatus[]> {
	const now = Date.now();
	const entries = Array.from(engineRegistry.values());
	const allFresh = entries.every((e) => e.probedAt > 0 && now - e.probedAt < CACHE_TTL_MS);
	if (!force && allFresh && entries.length > 0) {
		return entries.map(toPublicStatus);
	}
	await Promise.all(ENGINE_IDS.map((id) => probeEngine(id, force, refreshRegistry)));
	return Array.from(engineRegistry.values()).map(toPublicStatus);
}

export function getCachedEngineStatuses(): EngineStatus[] {
	return Array.from(engineRegistry.values()).map(toPublicStatus);
}

/** 判断引擎在缓存中是否已探测且处于可用状态（排除初始未探测占位项）。 */
export function isEngineCachedInstalled(id: string): boolean {
	const entry = engineRegistry.get(id);
	return Boolean(entry && entry.probedAt > 0 && entry.status.installed);
}

export function isEngineUpdating(engineId: string): boolean {
	return engineRegistry.get(engineId)?.updating ?? false;
}

export function isEngineUninstalling(engineId: string): boolean {
	return engineRegistry.get(engineId)?.uninstalling ?? false;
}

/**
 * 跑一次全局 npm 命令（Windows 上 npm 是 .cmd 包装器 → 经 cmd.exe /d /s /c）。
 * 原来卸载与更新各写了一遍「spawn + 收输出 + 超时杀树 + close」，两处只差命令与超时文案。
 */
async function runNpmGlobal(
	args: string[],
	timeoutMs: number,
	label: "更新" | "卸载",
): Promise<{ ok: boolean; code: number | null; out: string; error?: string }> {
	const result = await runProcess({ cmd: "npm", args, windowsShell: true, timeoutMs, maxBytes: 8000 });
	const out = `${result.stdout}${result.stderr}`;
	if (result.timedOut) {
		return { ok: false, code: null, out, error: `${label}超时（超过 ${Math.round(timeoutMs / 1000)} 秒）` };
	}
	if (result.spawnError) return { ok: false, code: null, out, error: result.spawnError };
	if (result.code !== 0) return { ok: false, code: result.code, out, error: `npm 退出码 ${result.code}` };
	return { ok: true, code: 0, out };
}

/**
 * 卸载后仍检测到引擎 CLI 时，解析其可执行文件路径用于提示用户手动清理。
 * 解析失败（无 cliCommand / 不可执行）返回 undefined，不阻塞卸载结果。
 */
export function resolveResidualCliPath(engineId: string): string | undefined {
	if (!isEngineId(engineId) || !ENGINE_CATALOG[engineId].cliCommand) return undefined;
	try {
		const launch = resolveEngineCliLaunch(engineId, { refresh: true });
		// Node 包装命令（npm 入口脚本）时展示真实入口文件，其余展示可执行文件本身
		const base = launch.file.split(/[\\/]/).pop()?.toLowerCase() ?? "";
		const firstArg = launch.args[0];
		if (
			firstArg &&
			!firstArg.startsWith("-") &&
			(launch.file === process.execPath || base === "node" || base === "node.exe")
		) {
			return firstArg;
		}
		return launch.file;
	} catch {
		return undefined;
	}
}

export async function uninstallEngineBackground(
	engineId: string,
	options?: { timeoutMs?: number },
): Promise<{ ok: boolean; error?: string; output?: string }> {
	if (engineId === "pi") {
		return { ok: false, error: "Pi 为内置核心引擎，不支持卸载" };
	}
	const meta = ENGINE_PACKAGES[engineId];
	if (!meta || !meta.packageName) {
		if (isEngineId(engineId)) {
			return { ok: false, error: `引擎「${ENGINE_CATALOG[engineId].name}」不支持一键卸载，请手动卸载` };
		}
		return { ok: false, error: `不支持或未知的引擎「${engineId}」` };
	}
	const currentEntry = engineRegistry.get(engineId);
	if (currentEntry?.uninstalling) {
		return { ok: false, error: `引擎「${engineId}」正在后台卸载中，请勿重复操作` };
	}
	if (currentEntry?.updating) {
		return { ok: false, error: `引擎「${engineId}」正在后台更新中，请稍候再试` };
	}

	if (currentEntry) currentEntry.uninstalling = true;
	const packages = [meta.packageName, meta.cliPackageName, meta.acpPackageName].filter((p): p is string => Boolean(p));
	const timeoutMs = Math.max(10_000, Number(options?.timeoutMs ?? 180_000));
	try {
		const res = await runNpmGlobal(["uninstall", "-g", ...packages], timeoutMs, "卸载");

		if (res.ok) {
			for (const p of packages) registryCache.delete(p);
			try {
				await probeAllEngines(true);
			} catch {}
		}

		return { ok: res.ok, error: res.error, output: res.out.trim() };
	} catch (err) {
		return {
			ok: false,
			error: (err as Error).message,
		};
	} finally {
		const finalEntry = engineRegistry.get(engineId);
		if (finalEntry) finalEntry.uninstalling = false;
	}
}

export async function updateEngineBackground(
	engineId: string,
	options?: { timeoutMs?: number },
): Promise<{ ok: boolean; error?: string; output?: string }> {
	const meta = ENGINE_PACKAGES[engineId];
	if (!meta || !meta.packageName) {
		if (isEngineId(engineId)) {
			return { ok: false, error: `引擎「${ENGINE_CATALOG[engineId].name}」不支持一键更新，请手动更新` };
		}
		return { ok: false, error: `不支持或未知的引擎「${engineId}」` };
	}
	const currentEntry = engineRegistry.get(engineId);
	if (currentEntry?.updating) {
		return { ok: false, error: `引擎「${engineId}」正在后台更新中，请勿重复操作` };
	}

	if (currentEntry) currentEntry.updating = true;
	const packages = [meta.packageName, meta.cliPackageName, meta.acpPackageName].filter((p): p is string => Boolean(p));
	const timeoutMs = Math.max(10_000, Number(options?.timeoutMs ?? 300_000));
	const updatePkgs = packages.map((p) => `${p}@latest`);

	try {
		const res = await runNpmGlobal(["i", "-g", ...updatePkgs], timeoutMs, "更新");

		if (res.ok) {
			for (const p of packages) registryCache.delete(p);
			try {
				await probeAllEngines(true);
			} catch {}
		}

		return { ok: res.ok, error: res.error, output: res.out.trim() };
	} catch (err) {
		return {
			ok: false,
			error: (err as Error).message,
		};
	} finally {
		const finalEntry = engineRegistry.get(engineId);
		if (finalEntry) finalEntry.updating = false;
	}
}

export function collectInstalledEngineTargets(): LocalPackage[] {
	const out: LocalPackage[] = [];
	for (const entry of engineRegistry.values()) {
		const status = entry.status;
		if (status.id !== "pi" && status.installed && status.packageName && status.version) {
			out.push({
				name: status.packageName,
				version: status.version,
				kind: "engine",
			});
		}
	}
	return out;
}

void probeAllEngines(true).catch(() => {});
