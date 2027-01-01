import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { SandboxPort } from "../contracts/session-slices.js";
import type { ServerLang } from "../i18n.js";
import type { SandboxInfo, ServerMessage, WorktreeInfo } from "../protocol.js";
import type { SandboxManager } from "../sandbox-service.js";
import { isSameOrSubpath } from "../sandbox-paths.js";
import { getWorktreeContext, normalizeWirePath, removeWorktree } from "../worktree-service.js";

/** 沙盒与 Worktree 共享域向各引擎（pi / universal / dsh）暴露的最小宿主接口 */
export interface WorkspaceSandboxHost {
	readonly cwd: string;
	readonly sandboxes: SandboxManager;
	getLang(): ServerLang;
	emit(msg: ServerMessage): void;
	setCwd(cwd: string): Promise<void>;
	pushProjects(): Promise<void>;
	flushSnapshot(): void;
	listFiles?: (relPath?: string) => Promise<void>;
	removeProjectFromStore: (path: string) => void;
	/** 销毁或切换沙盒前查找安全回退目录 */
	resolveSandboxFallbackCwd?: (info: SandboxInfo) => Promise<string>;
	/** 清理驻留在该沙盒路径下的非活跃会话与终端（引擎私有） */
	cleanupSandboxConversations?: (sandboxPath: string) => Promise<void> | void;
	/** 可选：引擎自定义的沙盒生命周期协调器（如 pi 引擎需同时驱离所有子代理会话并恢复 cwd） */
	coordinateLifecycle?: <T extends "reset" | "destroy" | "apply">(
		target: string,
		action: T,
		expectedRevision?: string,
	) => Promise<
		T extends "reset"
			? Awaited<ReturnType<SandboxManager["reset"]>>
			: T extends "destroy"
				? Awaited<ReturnType<SandboxManager["destroy"]>>
				: Awaited<ReturnType<SandboxManager["applyToSource"]>>
	>;
	getWorktreeInfo?: () => WorktreeInfo | null;
	setWorktreeInfo?: (info: WorktreeInfo | null) => void;
}

function emitNotice(
	host: WorkspaceSandboxHost,
	level: "info" | "warning" | "error",
	text: string,
	textEn: string,
): void {
	host.emit({ type: "notice", level, text, textEn });
}

export async function createWorkspaceSandbox(
	host: WorkspaceSandboxHost,
	opts: { name?: string; sourcePath?: string; ephemeral?: boolean },
	unsupportedReason?: string,
): Promise<void> {
	try {
		if (unsupportedReason) {
			throw new Error(unsupportedReason);
		}
		const { sandbox, copiedFiles } = await host.sandboxes.create(opts);
		await host.setCwd(sandbox.path);
		await host.pushProjects();
		const modeZh = sandbox.sourcePath ? `已从源项目导入 ${copiedFiles} 个文件` : "空白隔离环境";
		const modeEn = sandbox.sourcePath ? `imported ${copiedFiles} files from source` : "blank isolated workspace";
		emitNotice(
			host,
			"info",
			`🧪 沙盒「${sandbox.name}」已启动（${modeZh}；仅支持受限文件编辑，禁止任意脚本执行）`,
			`🧪 Sandbox "${sandbox.name}" started (${modeEn}; restricted file editing only, arbitrary scripts are disabled)`,
		);
	} catch (err) {
		emitNotice(
			host,
			"error",
			`创建沙盒失败：${(err as Error).message}`,
			`Failed to create sandbox: ${(err as Error).message}`,
		);
	}
}

export async function resetWorkspaceSandbox(host: WorkspaceSandboxHost, path?: string): Promise<void> {
	const target = path?.trim() || host.cwd;
	try {
		const { sandbox, copiedFiles } = host.coordinateLifecycle
			? await host.coordinateLifecycle(target, "reset")
			: await host.sandboxes.withLifecycle(target, async (_info, lifecycle) => lifecycle.reset());
		await host.listFiles?.();
		host.flushSnapshot();
		emitNotice(
			host,
			"info",
			sandbox.sourcePath
				? `🔄 已重置沙盒「${sandbox.name}」（重新从源项目同步 ${copiedFiles} 个文件）`
				: `🔄 已清空并重置沙盒「${sandbox.name}」`,
			sandbox.sourcePath
				? `🔄 Reset sandbox "${sandbox.name}" (re-synced ${copiedFiles} files from source)`
				: `🔄 Cleared and reset sandbox "${sandbox.name}"`,
		);
	} catch (err) {
		emitNotice(
			host,
			"error",
			`重置沙盒失败：${(err as Error).message}`,
			`Failed to reset sandbox: ${(err as Error).message}`,
		);
	}
}

export async function persistWorkspaceSandbox(host: WorkspaceSandboxHost, path?: string): Promise<void> {
	const target = path?.trim() || host.cwd;
	try {
		const sandbox = await host.sandboxes.persist(target);
		await host.pushProjects();
		host.flushSnapshot();
		emitNotice(
			host,
			"info",
			`📌 沙盒「${sandbox.name}」已转为永久保留`,
			`📌 Sandbox "${sandbox.name}" is now saved permanently`,
		);
	} catch (err) {
		emitNotice(
			host,
			"error",
			`转换永久沙盒失败：${(err as Error).message}`,
			`Failed to persist sandbox: ${(err as Error).message}`,
		);
	}
}

export async function promoteWorkspaceSandbox(
	host: WorkspaceSandboxHost,
	targetPath: string,
	path?: string,
	switchToTarget = true,
): Promise<void> {
	const sbxTarget = path?.trim() || host.cwd;
	try {
		const { sandbox, targetPath: resolvedTarget, copiedFiles } = await host.sandboxes.promote(sbxTarget, targetPath);
		if (switchToTarget) {
			await host.setCwd(resolvedTarget);
		} else {
			await host.pushProjects();
		}
		emitNotice(
			host,
			"info",
			`📤 已将沙盒「${sandbox.name}」导出为正式项目：${resolvedTarget}（共 ${copiedFiles} 个文件）`,
			`📤 Exported sandbox "${sandbox.name}" to formal project: ${resolvedTarget} (${copiedFiles} files)`,
		);
	} catch (err) {
		emitNotice(
			host,
			"error",
			`导出沙盒失败：${(err as Error).message}`,
			`Failed to export sandbox: ${(err as Error).message}`,
		);
	}
}

export async function diffWorkspaceSandbox(
	host: WorkspaceSandboxHost,
	path?: string,
	requestId?: string,
): Promise<void> {
	const target = path?.trim() || host.cwd;
	try {
		const res = await host.sandboxes.diffWithSource(target);
		host.emit({
			type: "sandbox_diff",
			diff: {
				requestId,
				expectedRevision: res.expectedRevision,
				sandboxId: res.sandbox.id,
				path: res.sandbox.path,
				sourcePath: res.sourcePath,
				added: res.added,
				modified: res.modified,
				deleted: res.deleted,
				unchangedCount: res.unchangedCount,
			},
		});
	} catch (err) {
		host.emit({
			type: "sandbox_diff",
			diff: {
				requestId,
				sandboxId: "",
				path: target,
				added: [],
				modified: [],
				deleted: [],
				unchangedCount: 0,
				error: (err as Error).message,
			},
		});
	}
}

export async function applyWorkspaceSandboxToSource(
	host: WorkspaceSandboxHost,
	path: string | undefined,
	expectedRevision: string,
): Promise<void> {
	const target = path?.trim() || host.cwd;
	try {
		const { sandbox, sourcePath, copiedFiles, deletedFiles } = host.coordinateLifecycle
			? await host.coordinateLifecycle(target, "apply", expectedRevision)
			: await host.sandboxes.withLifecycle(target, async (_info, lifecycle) =>
					lifecycle.applyToSource(expectedRevision),
				);
		const delSuffixZh = deletedFiles ? `，清理 ${deletedFiles} 个已删除文件` : "";
		const delSuffixEn = deletedFiles ? `, pruned ${deletedFiles} deleted files` : "";
		emitNotice(
			host,
			"info",
			`✅ 已将沙盒「${sandbox.name}」中的改动同步回源项目：${sourcePath}（同步 ${copiedFiles} 个文件${delSuffixZh}）`,
			`✅ Applied changes from sandbox "${sandbox.name}" back to source project: ${sourcePath} (${copiedFiles} files synced${delSuffixEn})`,
		);
	} catch (err) {
		emitNotice(
			host,
			"error",
			`写回源项目失败：${(err as Error).message}`,
			`Failed to apply sandbox changes to source: ${(err as Error).message}`,
		);
	}
}

export async function destroyWorkspaceSandbox(host: WorkspaceSandboxHost, path: string): Promise<void> {
	const target = path?.trim() || host.cwd;
	const sbx = host.sandboxes.get(target) ?? host.sandboxes.getByCwd(target);
	if (!sbx) {
		host.removeProjectFromStore(target);
		await host.pushProjects();
		return;
	}
	try {
		if (host.coordinateLifecycle) {
			await host.coordinateLifecycle(sbx.id, "destroy");
		} else {
			await host.sandboxes.withLifecycle(sbx.id, async (info, lifecycle) => {
				if (isSameOrSubpath(host.cwd, info.path)) {
					const fallback = host.resolveSandboxFallbackCwd
						? await host.resolveSandboxFallbackCwd(info)
						: info.sourcePath && existsSync(info.sourcePath)
							? info.sourcePath
							: homedir();
					await host.setCwd(fallback);
				}
				await host.cleanupSandboxConversations?.(info.path);
				await lifecycle.destroy();
				return info;
			});
		}
		host.removeProjectFromStore(sbx.path);
		await host.pushProjects();
		host.flushSnapshot();
		emitNotice(
			host,
			"info",
			`🗑️ 已销毁沙盒项目「${sbx.name}」并清理隔离目录`,
			`🗑️ Destroyed sandbox project "${sbx.name}" and cleaned up isolated directory`,
		);
	} catch (err) {
		emitNotice(
			host,
			"error",
			`销毁沙盒失败：${(err as Error).message}`,
			`Failed to destroy sandbox: ${(err as Error).message}`,
		);
	}
}

/**
 * 跨引擎共享标准 `SandboxPort` 工厂：
 * 接收惰性 `getHost`（兼容 `Object.create(Session.prototype)` 假体），将沙盒及可选 Git 工作树操作统一委托给工作区沙盒原语。
 */
export function createWorkspaceSandboxPort(
	getHost: () => WorkspaceSandboxHost,
	opts?: { unsupportedNotice?: string; withWorktree?: boolean },
): SandboxPort {
	const port: SandboxPort = {
		create: (createOpts) => createWorkspaceSandbox(getHost(), createOpts, opts?.unsupportedNotice),
		reset: (path) => resetWorkspaceSandbox(getHost(), path),
		persist: (path) => persistWorkspaceSandbox(getHost(), path),
		promote: (targetPath, path, switchToTarget = true) =>
			promoteWorkspaceSandbox(getHost(), targetPath, path, switchToTarget),
		diff: (path, requestId) => diffWorkspaceSandbox(getHost(), path, requestId),
		applyToSource: (path, expectedRevision) => applyWorkspaceSandboxToSource(getHost(), path, expectedRevision),
		destroy: (path) => destroyWorkspaceSandbox(getHost(), path),
	};
	if (opts?.withWorktree) {
		port.refreshWorktreeInfo = () => refreshHostWorktreeInfo(getHost());
		port.switchWorktree = (targetPath) => switchHostWorktree(getHost(), targetPath);
		port.removeWorktree = (targetPath, force = false) => removeHostWorktree(getHost(), targetPath, force);
	}
	return port;
}

export async function refreshHostWorktreeInfo(host: WorkspaceSandboxHost): Promise<void> {
	const cwd = host.cwd;
	const info = await getWorktreeContext(cwd);
	if (host.cwd !== cwd) return;
	host.setWorktreeInfo?.(info);
	host.flushSnapshot();
}

export async function switchHostWorktree(host: WorkspaceSandboxHost, targetPath: string): Promise<void> {
	await host.setCwd(targetPath);
}

export async function removeHostWorktree(host: WorkspaceSandboxHost, targetPath: string, force = false): Promise<void> {
	try {
		const normTarget = normalizeWirePath(resolve(host.cwd, targetPath));
		const currentWt = host.getWorktreeInfo?.();
		const isCurrent =
			(currentWt?.currentPath ? isSameOrSubpath(currentWt.currentPath, normTarget) : false) ||
			isSameOrSubpath(host.cwd, normTarget);
		const fallback = currentWt?.mainPath;
		if (isCurrent && fallback && !isSameOrSubpath(fallback, normTarget)) {
			await host.setCwd(fallback);
		}
		await removeWorktree(host.cwd, normTarget, force, () => host.getLang());
		await refreshHostWorktreeInfo(host);
		emitNotice(host, "info", `🗑️ 已移除 Git 工作树：${normTarget}`, `🗑️ Removed Git worktree: ${normTarget}`);
	} catch (err) {
		emitNotice(
			host,
			"error",
			`移除工作树失败：${(err as Error).message}`,
			`Failed to remove worktree: ${(err as Error).message}`,
		);
	}
}
