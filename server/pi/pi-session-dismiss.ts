/**
 * Pi 会话删除、固化与关闭清理协调器（Layer 2）。
 *
 * 承载 `deleteSession`、`persistConversation`、`dismissConversation`、
 * `forceDismissConversation` 与 `dismissFinishedSubagents` 完整流程。
 */

import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { removeTouchSidecar } from "../claim-store.js";
import { normalizePathKey, type ClientStateStore } from "../client-state.js";
import type { ComposerDraftsStore } from "../composer-drafts.js";
import { removeContextEvidence } from "../context-evidence.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import type { DeliveryMode } from "../conversation-delivery.js";
import { conversationIdentity } from "../conversation-identity.js";
import { NATIVE_CLI_ENTRY, readNativeCliConfig } from "../native-cli.js";
import { remoteNativeCliCleanupQueue } from "../native-cli-remote-cleanup.js";
import { readNativeCliBinding } from "../native-cli-state.js";
import type { ServerMessage } from "../protocol.js";
import { terminatePersistentRemoteNativeCli } from "../remote-cli-persistence.js";
import { getGlobalRemoteSshService, restoreWorkspaceUriFromSessionDir } from "../remote-ssh-service.js";
import { isInsideSessionsDir, readCwdFromSessionHeader } from "../session-search.js";
import { collectSubagentDescendantIds } from "../subagents.js";
import {
	hasActiveSubagentRun,
	hasPendingWaitSubscription,
	hasRunningBackgroundTask,
	shouldRetainActive,
} from "../wait-subscription-scan.js";
export { runPiPersistConversation } from "./pi-session-ops.js";

/** 会话关闭与删除协调器依赖接口 */
export interface PiSessionDismissDeps {
	agentDir: string;
	convs: Map<string, Conversation>;
	stateStore: ClientStateStore;
	drafts: ComposerDraftsStore;
	getCwd: () => string;
	getActiveId: () => string;
	emit: (msg: ServerMessage) => void;
	emitConversations: () => void;
	flushSnapshot: (forceFull?: boolean) => void;
	pushProjects: () => Promise<void>;
	loadSessionInfos: (cwd?: string, opts?: { listOnly?: boolean }) => Promise<{ path: string; modified: Date }[]>;
	invalidateSessionInfos: (filePath?: string) => void;
	refreshSessions: (opts?: { force?: boolean }) => Promise<void>;
	pushSessionsForCwd: (targetCwd: string, opts?: { force?: boolean }) => Promise<void>;
	switchSession: (path: string) => Promise<void>;
	switchConversation: (id: string) => Promise<void>;
	newChat: () => Promise<unknown>;
	deliveryModeOf: (conv: Conversation) => DeliveryMode;
	removeConversation: (id: string, runtimeDisposed?: boolean) => void;
	findSessionOwner?: (abs: string) => { title: string; isStreaming: boolean } | null | undefined;
	shownInRunningList: (conv: Conversation) => boolean;
	parentExecutionKey: (conv: Conversation) => string | undefined;
	resolveExecution: (id: string) => { conv: Conversation } | undefined;
	parentExecution: (conv: Conversation) => { conv: Conversation } | undefined;
	isDismissableFinishedSubagent: (conv: Conversation) => boolean;
	stopNativeCliConversation: (conv: Conversation) => Promise<void>;
	stopSubagent: (identity: string) => Promise<unknown>;
	interruptRun: (conv: Conversation, reason: string) => Promise<void>;
}

/** 从活跃槽位切离目标对话 */
async function vacateActive(deps: PiSessionDismissDeps, id: string): Promise<boolean> {
	if (id !== deps.getActiveId()) return true;
	const other = [...deps.convs.values()].find((c) => c.id !== id && c.listed);
	if (other) {
		await deps.switchConversation(other.id);
	} else {
		await deps.newChat();
	}
	return deps.getActiveId() !== id;
}

/** 删除磁盘会话记录（含活跃切换、占用拦截与远程持久化 CLI 清理） */
export async function runPiDeleteSession(deps: PiSessionDismissDeps, path: string): Promise<void> {
	try {
		const abs = resolve(path);
		if (!isInsideSessionsDir(deps.agentDir, abs)) {
			deps.emit({
				type: "notice",
				level: "error",
				text: "只能删除会话目录中的对话记录",
				textEn: "Only transcripts inside the session directory can be deleted",
			});
			return;
		}
		const holdsTarget = (conv: Conversation): boolean => {
			const file = conv.session.sessionFile;
			return file !== undefined && resolve(file) === abs;
		};
		const fallbackCwd = deps.getCwd();
		let holder = [...deps.convs.values()].find(holdsTarget);
		const targetCwd =
			holder?.cwd ?? restoreWorkspaceUriFromSessionDir((await readCwdFromSessionHeader(abs)) ?? fallbackCwd);
		if (holder?.nativeCli) {
			await runPiDismissConversation(deps, holder.id);
			if ([...deps.convs.values()].some(holdsTarget)) return;
			holder = undefined;
		}
		if (holder && holder.id !== deps.getActiveId()) {
			deps.emit({
				type: "notice",
				level: "warning",
				text: "该对话正在后台运行，请先停止或关闭该对话再删除",
				textEn: "This conversation is still running — stop or close it before deleting",
			});
			return;
		}
		if (holder) {
			const infos = await deps.loadSessionInfos(undefined, { listOnly: true });
			const next = infos
				.filter((s) => resolve(s.path) !== abs)
				.sort((a, b) => b.modified.getTime() - a.modified.getTime())[0];
			if (next) await deps.switchSession(next.path);
			else await deps.newChat();
			const stillHeld = [...deps.convs.values()].find(holdsTarget);
			if (stillHeld) {
				let stillRunning: boolean;
				try {
					// 跑着 / 压缩中 / 还有待投递意图：都算「不是空闲」，别把会话从脚下抽走。
					stillRunning = deps.deliveryModeOf(stillHeld) !== "idle";
				} catch {
					stillRunning = true;
				}
				if (stillRunning) {
					deps.emit({
						type: "notice",
						level: "warning",
						text: "对话仍在后台运行，已停止删除；请等待其结束后再删除",
						textEn: "Conversation is still running in the background; delete aborted — wait for it to finish and retry",
					});
					return;
				}
				deps.removeConversation(stillHeld.id);
				if ([...deps.convs.values()].some(holdsTarget)) {
					deps.emit({
						type: "notice",
						level: "warning",
						text: "该对话仍被占用，无法删除；请先关闭它再重试",
						textEn: "The conversation is still held; close it and retry the delete",
					});
					return;
				}
			}
		}
		const otherOwner = deps.findSessionOwner?.(abs);
		if (otherOwner) {
			deps.emit({
				type: "notice",
				level: "warning",
				text: otherOwner.isStreaming
					? `该对话正在另一处运行中（「${otherOwner.title}」），已停止删除；请先回到原窗口停止或关闭它`
					: `该对话在另一处仍开着（「${otherOwner.title}」），已停止删除；请先在原窗口关闭它再删`,
				textEn: otherOwner.isStreaming
					? `This conversation is running in another window ("${otherOwner.title}"); delete aborted — stop or close it there first`
					: `This conversation is still open in another window ("${otherOwner.title}"); delete aborted — close it there first`,
			});
			return;
		}
		if (existsSync(abs) && readFileSync(abs, "utf8").includes(NATIVE_CLI_ENTRY)) {
			const manager = SessionManager.open(abs);
			const config = readNativeCliConfig(manager);
			if (config?.keepAlive) {
				const header = manager.getHeader();
				if (!header?.cwd) throw new Error("Remote CLI workspace identity is unavailable; history was retained");
				const cwd = restoreWorkspaceUriFromSessionDir(header.cwd);
				const binding = readNativeCliBinding(manager, config, cwd);
				const service = getGlobalRemoteSshService();
				if (!binding || !service)
					throw new Error("Remote CLI identity or SSH service is unavailable; history was retained");
				await terminatePersistentRemoteNativeCli(service, cwd, binding.key);
				if (binding.stagingPaths?.length) remoteNativeCliCleanupQueue.enqueue(service, cwd, binding.stagingPaths);
			}
		}
		rmSync(abs, { force: true });
		await removeContextEvidence(abs);
		deps.stateStore?.cleanPinnedSession(abs);
		removeTouchSidecar(abs);
		try {
			deps.drafts.pruneSessionFile(abs);
		} catch {}
		deps.invalidateSessionInfos(abs);
		await Promise.all([
			deps.refreshSessions(),
			...(normalizePathKey(targetCwd) !== normalizePathKey(deps.getCwd()) ? [deps.pushSessionsForCwd(targetCwd)] : []),
		]);
	} catch (err) {
		deps.emit({
			type: "notice",
			level: "error",
			text: `删除会话失败：${(err as Error).message}`,
			textEn: `Failed to delete session: ${(err as Error).message}`,
		});
	}
}

/** 强行关闭对话（中断自身与运行中子代理，回收全部后代） */
async function forceDismissConversation(
	deps: PiSessionDismissDeps,
	conv: Conversation,
	descendants: Conversation[],
	isStreaming: (c: Conversation) => boolean,
): Promise<void> {
	if (conv.nativeCli?.config.keepAlive) {
		try {
			await deps.stopNativeCliConversation(conv);
		} catch (error) {
			deps.emit({
				type: "notice",
				level: "error",
				text: `Remote CLI stop could not be confirmed: ${(error as Error).message}`,
			});
			return;
		}
	}
	const title = conv.title;
	let stopped = 0;
	for (const d of descendants) {
		if (d.id === conv.id) continue;
		if (deps.convs.get(d.id) !== d) continue;
		if (isStreaming(d)) {
			try {
				await deps.stopSubagent(conversationIdentity(d));
				stopped++;
			} catch {}
		}
	}
	let selfAborted = false;
	if (isStreaming(conv)) {
		selfAborted = true;
		await deps.interruptRun(conv, "已强行关闭");
	}
	let removedKids = 0;
	const deferred: Conversation[] = [];
	for (const d of descendants) {
		const cur = deps.convs.get(d.id);
		if (cur !== d || cur === conv) continue;
		if (cur.id === deps.getActiveId()) {
			deferred.push(cur);
			continue;
		}
		deps.removeConversation(cur.id);
		removedKids++;
	}
	if (conv.id === deps.getActiveId()) {
		const vacated = await vacateActive(deps, conv.id);
		if (!vacated) {
			deps.emit({
				type: "notice",
				level: "warning",
				text: `对话「${title}」暂时无法强行关闭（无法创建接替对话）`,
				textEn: `Cannot force-dismiss conversation "${title}" right now (no replacement chat available)`,
			});
			deps.emitConversations();
			deps.flushSnapshot();
			return;
		}
	}
	for (const d of deferred) {
		if (deps.convs.get(d.id) === d && d.id !== deps.getActiveId()) {
			deps.removeConversation(d.id);
			removedKids++;
		}
	}
	if (deps.convs.get(conv.id) === conv && conv.id !== deps.getActiveId()) {
		deps.removeConversation(conv.id);
	}
	deps.emitConversations();
	deps.flushSnapshot();
	const remaining = descendants.filter((c) => deps.convs.get(c.id) === c).length;
	deps.emit({
		type: "notice",
		level: "info",
		text: `已强行关闭对话「${title}」${removedKids > 0 ? `（含 ${removedKids} 个子代理）` : ""}${selfAborted ? "，本轮运行已中止" : ""}${stopped > 0 ? `，${stopped} 个运行中的子代理已中止` : ""}${remaining > 0 ? `；还有 ${remaining} 个子代理未关闭（已切为当前对话）` : ""}`,
		textEn: `Force-dismissed conversation "${title}"${removedKids > 0 ? ` (incl. ${removedKids} subagent(s))` : ""}${selfAborted ? ", its run was aborted" : ""}${stopped > 0 ? `, ${stopped} running subagent(s) stopped` : ""}${remaining > 0 ? `; ${remaining} subagent(s) remain (now active)` : ""}`,
	});
}

/** 从运行列表移出并关闭对话 */
export async function runPiDismissConversation(
	deps: PiSessionDismissDeps,
	id: string,
	withFinishedSubagents?: boolean,
	force?: boolean,
): Promise<void> {
	const conv = deps.convs.get(id);
	if (!conv) {
		deps.emit({
			type: "notice",
			level: "warning",
			text: "该对话不存在或已关闭",
			textEn: "This conversation does not exist or is already closed",
		});
		return;
	}
	if (!deps.shownInRunningList(conv)) {
		deps.emitConversations();
		return;
	}
	const isStreaming = (c: Conversation): boolean => {
		try {
			return c.session.isStreaming;
		} catch {
			return true;
		}
	};
	const descendants = collectSubagentDescendantIds(
		[...deps.convs.values()].map((c) => ({
			id: conversationIdentity(c),
			parentId: deps.parentExecutionKey(c),
			isSubagent: c.isSubagent,
		})),
		conversationIdentity(conv),
	)
		.map((did) => deps.resolveExecution(did)?.conv)
		.filter((c): c is Conversation => !!c);
	if (force) {
		await forceDismissConversation(deps, conv, descendants, isStreaming);
		return;
	}
	const runningKids = descendants.filter((c) => isStreaming(c));
	const selfStreaming = isStreaming(conv);
	if (selfStreaming) {
		deps.emit({
			type: "notice",
			level: "warning",
			text: `对话「${conv.title}」仍在运行中，请先等待结束或点击停止后再移出`,
			textEn: `Conversation "${conv.title}" is still running — wait for it to finish or press Stop before removing`,
		});
		return;
	}
	if (conv.terminals.countUserBlockingLive() > 0) {
		deps.emit({
			type: "notice",
			level: "warning",
			text: `对话「${conv.title}」还有未关闭的终端，请先关闭终端或右键选择「强行关闭」后再移出`,
			textEn: `Conversation "${conv.title}" still has open terminals — close them or right-click to force-dismiss`,
		});
		return;
	}
	if (
		shouldRetainActive({
			reviewing: conv.goal.reviewing,
			wizardRunning: conv.wizardRunning,
			streaming: false,
			openTerminals: 0,
			listed: conv.listed,
			promptedSinceActive: false,
			promptInFlight: Boolean(conv.promptInFlight),
			hasActiveSubagentRun: () => hasActiveSubagentRun({ sessionId: conv.session.sessionFile }),
			hasPendingWake: () => hasPendingWaitSubscription({ sessionId: conv.session.sessionFile }),
			hasRunningBackgroundTask: () =>
				hasRunningBackgroundTask({ cwd: conv.cwd, sessionFile: conv.session.sessionFile }),
		})
	) {
		deps.emit({
			type: "notice",
			level: "warning",
			text: `对话「${conv.title}」暂时无法移出（存在待处理的后台任务/审查）`,
			textEn: `Conversation "${conv.title}" cannot be removed right now (pending background task/review)`,
		});
		return;
	}
	const finishedKids = descendants.filter(
		(c) => c.listed && c.id !== deps.getActiveId() && deps.isDismissableFinishedSubagent(c),
	);
	if (runningKids.length > 0 && finishedKids.length === 0) {
		deps.emit({
			type: "notice",
			level: "warning",
			text: `对话「${conv.title}」还有 ${runningKids.length} 个运行中的子代理，请先等待结束或停止后再移出`,
			textEn: `Conversation "${conv.title}" still has ${runningKids.length} running subagent(s) — wait for them to finish or stop them before removing`,
		});
		return;
	}
	if (finishedKids.length > 0 && !withFinishedSubagents) {
		deps.emit({
			type: "notice",
			level: "warning",
			text: `对话「${conv.title}」下还有 ${finishedKids.length} 个已结束的子代理：连带关闭请确认，仅关闭父级请先在右键菜单清理子代理`,
			textEn: `Conversation "${conv.title}" still has ${finishedKids.length} finished subagent(s): confirm to dismiss them together, or clear the subagents first (right-click menu) to dismiss only the parent`,
		});
		return;
	}
	let removedKids = 0;
	for (const kid of finishedKids) {
		if (kid.id === deps.getActiveId()) continue;
		if (deps.convs.get(kid.id) !== kid) continue;
		deps.removeConversation(kid.id);
		removedKids++;
	}
	if (withFinishedSubagents && removedKids > 0) {
		const remaining = descendants.filter((c) => deps.convs.get(c.id) === c);
		if (remaining.length > 0) {
			const stillRunning = remaining.filter((c) => isStreaming(c)).length;
			deps.emit({
				type: "notice",
				level: "info",
				text: `已关闭 ${removedKids} 个已结束的子代理，还有 ${remaining.length} 个子代理未关闭${stillRunning > 0 ? `（${stillRunning} 个运行中）` : ""}，父对话暂留`,
				textEn: `Dismissed ${removedKids} finished subagent(s); ${remaining.length} subagent(s) remain${stillRunning > 0 ? ` (${stillRunning} running)` : ""}, keeping the parent`,
			});
			deps.emitConversations();
			deps.flushSnapshot();
			return;
		}
	}
	if (conv.nativeCli?.config.keepAlive) {
		try {
			await deps.stopNativeCliConversation(conv);
		} catch (error) {
			deps.emit({
				type: "notice",
				level: "error",
				text: `Remote CLI stop could not be confirmed: ${(error as Error).message}`,
			});
			return;
		}
	}
	if (id === deps.getActiveId()) {
		const vacated = await vacateActive(deps, id);
		if (!vacated) {
			deps.emit({
				type: "notice",
				level: "warning",
				text: `当前对话「${conv.title}」暂时无法移出（无法创建接替对话）`,
				textEn: `Cannot dismiss the active conversation "${conv.title}" right now (no replacement chat available)`,
			});
			deps.emitConversations();
			deps.flushSnapshot();
			return;
		}
	}
	if (deps.convs.get(conv.id) === conv && conv.id !== deps.getActiveId()) deps.removeConversation(conv.id);
	deps.emitConversations();
	deps.flushSnapshot();
}

/** 批量关闭已结束的子代理对话 */
export async function runPiDismissFinishedSubagents(deps: PiSessionDismissDeps, parentId?: string): Promise<void> {
	const root = parentId?.trim() ? parentId.trim() : undefined;
	if (root && !deps.convs.has(root)) {
		deps.emit({
			type: "notice",
			level: "warning",
			text: "该对话不存在或已关闭",
			textEn: "This conversation does not exist or is already closed",
		});
		return;
	}
	const depthOf = (id: string): number => {
		let d = 0;
		let cur = deps.convs.get(id);
		const seen = new Set<string>([id]);
		while (cur) {
			const parent = deps.parentExecution(cur);
			if (!parent || seen.has(conversationIdentity(parent.conv))) break;
			seen.add(conversationIdentity(parent.conv));
			d++;
			cur = parent.conv;
		}
		return d;
	};
	const inScope = (conv: Conversation): boolean => {
		if (!conv.isSubagent) return false;
		if (conv.id === deps.getActiveId()) return false;
		if (!conv.listed) return false;
		if (!root) return true;
		if (conv.id === root) return true;
		let cur: Conversation | undefined = conv;
		const seen = new Set<string>();
		while (cur) {
			const parent = deps.parentExecution(cur);
			if (!parent || seen.has(conversationIdentity(parent.conv))) return false;
			if (parent.conv === deps.convs.get(root)) return true;
			seen.add(conversationIdentity(parent.conv));
			cur = parent.conv;
		}
		return false;
	};
	const isStreaming = (conv: Conversation): boolean => {
		try {
			return conv.session.isStreaming;
		} catch {
			return true;
		}
	};
	const candidates = [...deps.convs.values()]
		.filter(inScope)
		.filter((conv) => !isStreaming(conv))
		.filter(
			(conv) =>
				!shouldRetainActive({
					reviewing: conv.goal.reviewing,
					wizardRunning: conv.wizardRunning,
					streaming: false,
					openTerminals: conv.terminals.countUserBlockingLive(),
					listed: false,
					promptInFlight: Boolean(conv.promptInFlight),
					promptedSinceActive: false,
					hasActiveSubagentRun: () => hasActiveSubagentRun({ sessionId: conv.session.sessionFile }),
					hasPendingWake: () => hasPendingWaitSubscription({ sessionId: conv.session.sessionFile }),
					hasRunningBackgroundTask: () =>
						hasRunningBackgroundTask({ cwd: conv.cwd, sessionFile: conv.session.sessionFile }),
				}),
		)
		.sort((a, b) => depthOf(b.id) - depthOf(a.id));
	if (candidates.length === 0) {
		deps.emit({
			type: "notice",
			level: "info",
			text: "没有可关闭的已结束子代理",
			textEn: "No finished subagents to dismiss",
		});
		return;
	}
	let removed = 0;
	let skippedRunning = 0;
	for (const conv of candidates) {
		const cur = deps.convs.get(conv.id);
		if (!cur || cur.id === deps.getActiveId()) continue;
		if (isStreaming(cur)) {
			skippedRunning++;
			continue;
		}
		const liveChild = [...deps.convs.values()].some(
			(child) => deps.parentExecution(child)?.conv === cur && isStreaming(child),
		);
		if (liveChild) {
			skippedRunning++;
			continue;
		}
		deps.removeConversation(cur.id);
		removed++;
	}
	deps.emitConversations();
	deps.flushSnapshot();
	if (removed > 0) {
		deps.emit({
			type: "notice",
			level: "info",
			text: `已关闭 ${removed} 个已结束的子代理${skippedRunning > 0 ? `（${skippedRunning} 个仍在运行，已跳过）` : ""}`,
			textEn: `Dismissed ${removed} finished subagent(s)${skippedRunning > 0 ? ` (${skippedRunning} still running, skipped)` : ""}`,
		});
	} else {
		deps.emit({
			type: "notice",
			level: "info",
			text: "没有可关闭的已结束子代理（剩余的仍在运行）",
			textEn: "No finished subagents to dismiss (the rest are still running)",
		});
	}
}
