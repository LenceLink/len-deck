import { homedir } from "node:os";
import { normalizePathKey } from "../client-state.js";
import type { ProjectSummary } from "../protocol.js";
import { isSameOrSubpath, type SandboxManager } from "../sandbox-service.js";

export { normalizePathKey };

export const PROJECT_LIST_LIMIT = 30;

/**
 * 构建已移除项目路径的归一化墓碑集合（供各引擎与多引擎聚合统一过滤）。
 */
export function buildRemovedProjectKeys(removedPaths: readonly string[]): Set<string> {
	const keys = new Set<string>();
	for (const p of removedPaths) {
		if (!p) continue;
		const key = normalizePathKey(p);
		if (key) keys.add(key);
	}
	return keys;
}

/**
 * 合并多源项目列表（如多引擎聚合或磁盘扫描 + 状态存储），统一按归一化路径去重、过滤墓碑、按 lastUsed 降序截断。
 */
export function mergeProjectLists(
	lists: Iterable<readonly ProjectSummary[]>,
	opts?: {
		removedKeys?: ReadonlySet<string>;
		sandboxes?: Pick<SandboxManager, "sandboxesRoot" | "getByCwd">;
		limit?: number;
	},
): ProjectSummary[] {
	const removedKeys = opts?.removedKeys;
	const sandboxes = opts?.sandboxes;
	const byKey = new Map<string, ProjectSummary>();

	for (const list of lists) {
		for (const p of list) {
			if (!p?.path) continue;
			const key = normalizePathKey(p.path);
			if (!key || removedKeys?.has(key)) continue;
			if (sandboxes && isSameOrSubpath(p.path, sandboxes.sandboxesRoot) && !sandboxes.getByCwd(p.path)) {
				continue;
			}
			const prev = byKey.get(key);
			if (!prev) {
				byKey.set(key, p);
			} else {
				byKey.set(key, {
					path: prev.path || p.path,
					lastUsed: Math.max(prev.lastUsed ?? 0, p.lastUsed ?? 0),
					...(prev.sandbox || p.sandbox ? { sandbox: prev.sandbox ?? p.sandbox } : {}),
				});
			}
		}
	}

	const merged = Array.from(byKey.values()).sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
	return opts?.limit !== undefined ? merged.slice(0, opts.limit) : merged;
}

/**
 * 单源收口单引擎项目列表：注入当前 cwd（未入墓碑时置前、不刷新时间戳）、注入活跃沙盒、挂载 sandbox 元数据并过滤失效沙盒与墓碑。
 */
export function resolveEngineProjectList(opts: {
	recentProjects: readonly ProjectSummary[];
	currentCwd: string;
	removedPaths: readonly string[];
	sandboxes: Pick<SandboxManager, "sandboxesRoot" | "getByCwd" | "list">;
	extraProjects?: readonly ProjectSummary[];
	limit?: number;
}): ProjectSummary[] {
	const limit = opts.limit ?? PROJECT_LIST_LIMIT;
	const removedKeys = buildRemovedProjectKeys(opts.removedPaths);
	const currentKey = normalizePathKey(opts.currentCwd);

	const validProjects = opts.recentProjects.filter((p) => {
		if (!p?.path) return false;
		const key = normalizePathKey(p.path);
		if (!key || removedKeys.has(key)) return false;
		if (isSameOrSubpath(p.path, opts.sandboxes.sandboxesRoot)) {
			return Boolean(opts.sandboxes.getByCwd(p.path));
		}
		return true;
	});

	let list: ProjectSummary[];
	if (!currentKey || removedKeys.has(currentKey) || validProjects.some((p) => normalizePathKey(p.path) === currentKey)) {
		list = [...validProjects];
	} else {
		list = [{ path: opts.currentCwd, lastUsed: 0 }, ...validProjects].slice(0, limit);
	}

	const existingKeys = new Set(list.map((p) => normalizePathKey(p.path)));
	for (const sbx of opts.sandboxes.list()) {
		const k = normalizePathKey(sbx.path);
		if (k && !existingKeys.has(k) && !removedKeys.has(k)) {
			list.push({ path: sbx.path, lastUsed: sbx.createdAt, sandbox: sbx });
			existingKeys.add(k);
		}
	}

	if (opts.extraProjects) {
		for (const p of opts.extraProjects) {
			if (!p?.path) continue;
			const k = normalizePathKey(p.path);
			if (!k || existingKeys.has(k) || removedKeys.has(k)) continue;
			if (isSameOrSubpath(p.path, opts.sandboxes.sandboxesRoot) && !opts.sandboxes.getByCwd(p.path)) continue;
			list.push(p);
			existingKeys.add(k);
		}
	}

	return list
		.map((p) => {
			const sbx = opts.sandboxes.getByCwd(p.path);
			return sbx ? { ...p, sandbox: sbx } : p;
		})
		.slice(0, limit + 5);
}

/**
 * 为已删除的当前项目挑选安全回退工作目录（避免被删目录因仍作为当前 cwd 而被回填）。
 */
export function pickFallbackCwdAfterProjectRemoval(
	removedPath: string,
	remainingProjects: readonly ProjectSummary[],
): string | undefined {
	const targetKey = normalizePathKey(removedPath);
	const remaining = remainingProjects.find((p) => normalizePathKey(p.path) !== targetKey)?.path;
	if (remaining) return remaining;
	const home = homedir();
	return normalizePathKey(home) !== targetKey ? home : undefined;
}
