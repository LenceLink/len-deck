import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	getGlobalMcpPath,
	getProjectMcpPath,
	mcpServerSnapshot,
	parseMcpConfig,
	type McpReloadSummary,
	type McpServerSpec,
} from "./mcp-bridge.js";

export type McpReloadOutcome = "reloaded" | "unchanged" | "invalid";

export interface McpHotReloadDeps {
	dataDir: string;
	agentDir?: string;
	cwd?: string;
	reload: () => Promise<McpReloadSummary>;
	onToolsChanged?: () => void;
	onNotice?: (level: "info" | "warning", text: string, textEn: string) => void;
	log?: (...a: unknown[]) => void;
	debounceMs?: number;
	pollIntervalMs?: number;
}

export interface McpHotReload {
	apply(): Promise<McpReloadOutcome>;
	start(): void;
	dispose(): void;
}

function fingerprint(servers: Record<string, McpServerSpec>): string {
	const names = Object.keys(servers).sort();
	return JSON.stringify(names.map((n) => [n, mcpServerSnapshot(servers[n])]));
}

export function createMcpHotReload(deps: McpHotReloadDeps): McpHotReload {
	const globalFile = getGlobalMcpPath(deps.agentDir, deps.dataDir);
	const projectFile = deps.cwd ? getProjectMcpPath(deps.cwd) : undefined;
	const legacyFile = join(deps.dataDir, "mcp.json");

	const log = deps.log ?? (() => {});
	const debounceMs = deps.debounceMs ?? 300;
	const pollIntervalMs = deps.pollIntervalMs ?? 2000;
	let applied: string | null = null;
	let disposed = false;
	let applyTail: Promise<unknown> = Promise.resolve();
	let debounce: NodeJS.Timeout | null = null;
	let poller: NodeJS.Timeout | null = null;
	let watchers: FSWatcher[] = [];

	function readOneFile(file: string): { fp: string; servers: Record<string, McpServerSpec> | null } {
		let raw: string;
		try {
			raw = readFileSync(file, "utf8");
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code === "ENOENT") return { fp: "empty", servers: {} };
			log(`[mcp] ${file} 读取失败（${code ?? String(err)}），按坏配置处理：保留在跑的 MCP 服务器`);
			return { fp: `unreadable:${code ?? "unknown"}`, servers: null };
		}
		const parsed = parseMcpConfig(raw);
		if (!parsed) return { fp: `invalid:${raw}`, servers: null };
		return { fp: `ok:${fingerprint(parsed.servers)}`, servers: parsed.servers };
	}

	function readOnce(): { fp: string; servers: Record<string, McpServerSpec> | null } {
		const g = readOneFile(globalFile);
		let globalServers = g.servers;
		let gFp = g.fp;
		const globalHasNoServers = g.servers !== null && Object.keys(g.servers).length === 0;
		if ((g.fp === "empty" || globalHasNoServers) && legacyFile !== globalFile) {
			const leg = readOneFile(legacyFile);
			if (leg.servers) {
				globalServers = leg.servers;
				gFp = leg.fp;
			} else if (leg.fp.startsWith("unreadable:") || leg.fp.startsWith("invalid:")) {
				return leg;
			}
		} else if (!g.servers && (g.fp.startsWith("unreadable:") || g.fp.startsWith("invalid:"))) {
			return g;
		}

		let pFp = "none";
		let projServers: Record<string, McpServerSpec> | null = {};
		if (projectFile) {
			const p = readOneFile(projectFile);
			if (!p.servers && (p.fp.startsWith("unreadable:") || p.fp.startsWith("invalid:"))) {
				return p;
			}
			projServers = p.servers;
			pFp = p.fp;
		}

		const merged: Record<string, McpServerSpec> = { ...globalServers };
		for (const [name, ps] of Object.entries(projServers || {})) {
			if (!ps.command && !ps.url && ps.enabled !== undefined && merged[name]) {
				merged[name] = { ...merged[name], enabled: ps.enabled };
			} else {
				merged[name] = ps;
			}
		}

		return {
			fp: `g:${gFp}|p:${pFp}`,
			servers: merged,
		};
	}

	async function applyOnce(): Promise<McpReloadOutcome> {
		if (disposed) return "unchanged";
		const { fp, servers } = readOnce();
		if (fp === applied) return "unchanged";
		applied = fp;
		if (!servers) {
			log("[mcp] mcp.json 解析失败，保留在跑的 MCP 服务器");
			deps.onNotice?.(
				"warning",
				"mcp.json 解析/读取失败，已保留当前 MCP 服务器（恢复可读后会自动重载）",
				"Failed to parse/read mcp.json — keeping the running MCP servers (it reloads automatically once readable)",
			);
			return "invalid";
		}
		let summary: McpReloadSummary;
		try {
			summary = await deps.reload();
		} catch (err) {
			applied = null;
			throw err;
		}
		if (disposed) return "unchanged";
		deps.onToolsChanged?.();
		log(
			`[mcp] 配置已热加载：${summary.servers} 个服务器 / ${summary.tools} 个工具` +
				`（沿用 ${summary.kept}、启动 ${summary.started}、关闭 ${summary.stopped}、失败 ${summary.failed}）`,
		);
		if (summary.failed > 0) {
			deps.onNotice?.(
				"warning",
				`MCP 配置应用失败：${summary.failed} 个服务器未能启动，已有实例已保留；请查看服务器错误详情`,
				`MCP configuration failed for ${summary.failed} server(s); previous instances were retained where available. Check server error details.`,
			);
		} else {
			deps.onNotice?.(
				"info",
				`mcp.json 已热加载：${summary.servers} 个服务器 / ${summary.tools} 个工具`,
				`mcp.json reloaded: ${summary.servers} server(s) / ${summary.tools} tool(s)`,
			);
		}
		return "reloaded";
	}

	function apply(): Promise<McpReloadOutcome> {
		const run = applyTail.then(applyOnce);
		applyTail = run.catch(() => {});
		return run;
	}

	function run(): void {
		void apply().catch((err) => log("[mcp] 热加载失败：", err instanceof Error ? err.message : err));
	}

	function schedule(): void {
		if (disposed || debounce) return;
		debounce = setTimeout(() => {
			debounce = null;
			run();
		}, debounceMs);
	}

	function fallBackToPolling(): void {
		if (disposed) return;
		for (const w of watchers) {
			try {
				w.close();
			} catch {}
		}
		watchers = [];
		if (poller) return;
		log(`[mcp] 目录监视不可用，mcp.json 热加载回落到 ${pollIntervalMs}ms 轮询`);
		poller = setInterval(run, pollIntervalMs);
		poller.unref();
	}

	/** 向上找到最近存在的父目录与紧邻的缺失子目录名（用于监听尚未创建的 .pi 等可选目录） */
	function findNearestExistingParent(targetDir: string): { parentDir: string; expectedChild: string } | null {
		let cur = targetDir;
		while (true) {
			const parent = dirname(cur);
			if (parent === cur) return null;
			if (existsSync(parent)) {
				return { parentDir: parent, expectedChild: basename(cur) };
			}
			cur = parent;
		}
	}

	let settingUpWatchers = false;

	function setupWatchers(): void {
		if (disposed || poller || settingUpWatchers) return;
		settingUpWatchers = true;
		try {
			for (const w of watchers) {
				try {
					w.close();
				} catch {}
			}
			watchers = [];

			const dirsToWatch = new Set<string>();
			dirsToWatch.add(deps.dataDir);
			if (globalFile) dirsToWatch.add(dirname(globalFile));
			if (projectFile) dirsToWatch.add(dirname(projectFile));

			// 记录每个需要监视的父目录及其关心的目标缺失子目录路径，避免对同一父目录重复挂载 watcher
			const parentWatches = new Map<string, Map<string, string>>();

			for (const dir of dirsToWatch) {
				if (!existsSync(dir)) {
					const fallback = findNearestExistingParent(dir);
					if (fallback) {
						let children = parentWatches.get(fallback.parentDir);
						if (!children) {
							children = new Map<string, string>();
							parentWatches.set(fallback.parentDir, children);
						}
						children.set(fallback.expectedChild, join(fallback.parentDir, fallback.expectedChild));
					}
					continue;
				}
				try {
					const w = watch(dir, { persistent: false }, (_event, filename) => {
						if (disposed) return;
						// 若被监视目录本身被删除，退回到父目录监听以便后续重建时自动恢复
						if (!existsSync(dir)) {
							setupWatchers();
							schedule();
							return;
						}
						if (typeof filename === "string" && filename && filename !== "mcp.json") return;
						schedule();
					});
					w.on("error", () => {
						if (disposed) return;
						if (!existsSync(dir)) {
							setupWatchers();
							schedule();
							return;
						}
						fallBackToPolling();
					});
					watchers.push(w);
				} catch {
					fallBackToPolling();
					return;
				}
			}

			for (const [parentDir, expectedChildren] of parentWatches) {
				try {
					const w = watch(parentDir, { persistent: false }, (_event, filename) => {
						if (disposed) return;
						if (typeof filename === "string" && filename && !expectedChildren.has(filename)) return;
						// 仅当缺失子目录真正创建出来（或父目录自身消失）时才重建 watcher，避免无关事件 / filename=null 引发拆装风暴
						const shouldRebuild =
							!existsSync(parentDir) || [...expectedChildren.values()].some((childPath) => existsSync(childPath));
						if (!shouldRebuild) return;
						setupWatchers();
						schedule();
					});
					w.on("error", () => {
						if (disposed) return;
						if (!existsSync(parentDir)) {
							setupWatchers();
							return;
						}
						fallBackToPolling();
					});
					watchers.push(w);
				} catch {
					fallBackToPolling();
					return;
				}
			}

			// 若所有目标目录均找不到可挂 watcher 的父级，兜底回落轮询而不是静默失去热加载
			if (watchers.length === 0 && !poller) {
				fallBackToPolling();
			}
		} finally {
			settingUpWatchers = false;
		}
	}

	function start(): void {
		if (disposed || watchers.length > 0 || poller) return;
		applied = readOnce().fp;
		setupWatchers();
	}

	function dispose(): void {
		disposed = true;
		if (debounce) clearTimeout(debounce);
		debounce = null;
		if (poller) clearInterval(poller);
		poller = null;
		for (const w of watchers) {
			try {
				w.close();
			} catch {}
		}
		watchers = [];
	}

	return { apply, start, dispose };
}
