/**
 * Universal 会话历史操作协作者（从 universal-session.ts 拆出）。
 *
 * 负责消息回退、编辑重发、分叉、固化、轮次文件回滚；
 * 原生回滚失败保持 fail-closed 不降级，回滚成功后先重置同步状态并停 watcher 再切底层会话。
 * AGY 适配调用一律通过 host.agyHost（真实 UniversalSession 实例）传入，禁止传窄对象。
 */
import { revertTurnFiles as revertTurnFilesSnapshot } from "../domains/turn-diff.js";
import { createLogger } from "../logger.js";
import type { PromptAttachment, ServerMessage } from "../protocol.js";
import {
	resetAgyRollbackSyncState,
	retireSupersededAgyDriverSession,
	type AgySessionAdapterHost,
} from "./agy/agy-session-adapter.js";
import type { BaseAgentDriver } from "./driver-base.js";
import { buildRebuiltContext } from "./universal-context-rebuild.js";
import type { UniversalPromptCallOpts } from "./universal-prompt-types.js";
import type { UniversalSessionStore } from "./session-store.js";
import {
	recalculateStatsFromMessages as recalculateStatsFromMessagesPure,
	resolveCurrentModelContextWindow as resolveCurrentModelContextWindowPure,
} from "./universal-model-stats.js";
import type { UniversalConversation } from "./universal-types.js";

const sessionLog = createLogger("universal-history-ops");

/** 历史操作所需的最小宿主视图（可变字段均为实时 getter，避免构造期快照） */
export interface UniversalHistoryOpsHost {
	readonly conversations: Map<string, UniversalConversation>;
	readonly activeConv: UniversalConversation;
	readonly activeConvId: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly currentModel: string;
	readonly isStreaming: boolean;
	readonly driver: BaseAgentDriver;
	readonly store: UniversalSessionStore;
	/** 标记消息序列发生结构性变更（如编辑重问截断），使下一次快照强制全量避免与前端乐观截断叠加 */
	markMessagesMutated(schedule?: boolean): void;
	/** 真实 UniversalSession 实例（满足 AgySessionAdapterHost 全量字段，禁止传窄对象） */
	readonly agyHost: AgySessionAdapterHost;
	readonly notifyPeerViewers?: (
		cwd: string,
		convId: string,
		opts?: { conv?: UniversalConversation; refreshSessions?: boolean },
	) => void;
	readonly findStreamingPeer?: (cwd: string, convId: string) => unknown;
	/** 统一收口激活会话切换（只委托私有 setActiveConvId，保持唯一赋值点） */
	setActiveConvId(id: string): void;
	setDriverSessionId(conv: UniversalConversation | null | undefined, sessionId: string | undefined): void;
	clearFollowUpQueue(convId: string): void;
	stopAgyWatcher(convId: string): void;
	createEmptyConversation(title: string, ephemeral?: boolean): UniversalConversation;
	isConvStreamingLocal(convId: string): boolean;
	abort(): Promise<void>;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
	flushSnapshot(forceFull?: boolean): void;
	refreshSessions(opts?: { force?: boolean }): Promise<void>;
	send(msg: ServerMessage): void;
	prompt(
		text: string,
		attachments?: PromptAttachment[],
		queue?: boolean,
		targetConvOrTurnId?: UniversalConversation | string,
		rebuiltContext?: string,
		opts?: UniversalPromptCallOpts,
	): Promise<void>;
}

/** 按剩余消息重算会话统计（复用 universal-model-stats 纯函数与实时上下文窗口） */
function recalcStats(host: UniversalHistoryOpsHost, conv: UniversalConversation): void {
	const win = resolveCurrentModelContextWindowPure(host.agentDir, host.currentModel, host.driver);
	recalculateStatsFromMessagesPure(conv, win);
}

/**
 * 计算回退/编辑消息时应一并截断紧邻前置 file 自定义消息卡片的起始索引
 */
export function computeCutIndexForMessage(conv: UniversalConversation, idx: number): number {
	let cutIdx = idx;
	while (
		cutIdx > 0 &&
		conv.messages[cutIdx - 1]?.role === "custom" &&
		(conv.messages[cutIdx - 1] as { customType?: string })?.customType === "file"
	) {
		cutIdx--;
	}
	return cutIdx;
}

/**
 * 在本地截断消息前，按需同步执行底层驱动的原生回滚（若回滚到无任何前置 user 消息，则清空 driverSessionId）
 */
async function applyNativeRollbackBeforeCut(
	host: UniversalHistoryOpsHost,
	conv: UniversalConversation,
	idx: number,
	cutIdx: number,
): Promise<boolean> {
	const targetMsg = conv.messages[idx];
	let revertIdx = idx;
	let inclusive = false;
	if (targetMsg?.role !== "user") {
		// 点击非 user 消息（如 assistant 回复）回退时，定位其之前最近一条 user 消息并保留该轮用户输入
		revertIdx = -1;
		for (let i = cutIdx - 1; i >= 0; i--) {
			if (conv.messages[i]?.role === "user") {
				revertIdx = i;
				inclusive = true;
				break;
			}
		}
	}

	// 若回滚到第 0 条 user 消息或保留区间已无 user 消息，则直接重置底层会话绑定
	if (revertIdx < 0) {
		const oldDriverSid = conv.driverSessionId;
		host.setDriverSessionId(conv, undefined);
		await retireSupersededAgyDriverSession(host.agyHost, conv, oldDriverSid);
		return true;
	}
	let userTurnIndex = 0;
	for (let i = 0; i < revertIdx; i++) {
		if (conv.messages[i]?.role === "user") {
			userTurnIndex++;
		}
	}
	if (!inclusive && userTurnIndex === 0) {
		const oldDriverSid = conv.driverSessionId;
		host.setDriverSessionId(conv, undefined);
		await retireSupersededAgyDriverSession(host.agyHost, conv, oldDriverSid);
		return true;
	}

	if (typeof host.driver.revertToTurn !== "function") {
		host.emitNotice(
			"error",
			"原生回滚失败：当前驱动不支持原生回滚",
			"Native rollback failed: current driver does not support native rollback",
		);
		host.flushSnapshot(true);
		return false;
	}
	if (!conv.driverSessionId) {
		host.emitNotice(
			"error",
			"原生回滚失败：当前会话缺少底层 sessionId",
			"Native rollback failed: missing driver sessionId",
		);
		host.flushSnapshot(true);
		return false;
	}

	const revertTarget = conv.messages[revertIdx];
	let targetMsgText = "";
	if (Array.isArray(revertTarget?.content)) {
		targetMsgText = revertTarget.content
			.filter((b): b is { type: "text"; text: string } => b?.type === "text" && typeof b.text === "string")
			.map((b) => b.text)
			.join("\n")
			.trim();
	}
	const reverted = await host.driver
		.revertToTurn(conv.driverSessionId, {
			messageId: revertTarget?.id || "",
			userTurnIndex,
			messageTimestamp: typeof revertTarget?.timestamp === "number" ? revertTarget.timestamp : undefined,
			messageText: targetMsgText || undefined,
			inclusive,
		})
		.catch((err: unknown): { ok: boolean; reason?: string; mutated?: boolean; newSessionId?: string } => ({
			ok: false,
			reason: err instanceof Error ? err.message : String(err),
		}));
	if (!reverted.ok) {
		const reason = reverted.reason || "未知错误";
		// mutated=true：底层持久化历史已经回滚/裁剪，只是游标刷新或进程重置失败。
		// 此时必须解绑旧会话并继续截断本地消息，否则界面与底层状态会彻底分裂。
		if (reverted.mutated) {
			const oldDriverSid = conv.driverSessionId;
			host.setDriverSessionId(conv, undefined);
			await retireSupersededAgyDriverSession(host.agyHost, conv, oldDriverSid);
			conv.agySyncedStep = -1;
			host.emitNotice(
				"warning",
				`底层历史已回退，但会话状态刷新失败（${reason}），下一轮将自动重建上下文`,
				`Underlying history was reverted, but session cursor refresh failed (${reason}); context will be rebuilt on the next turn`,
			);
			return true;
		}
		host.emitNotice("error", `原生回滚失败：${reason}`, `Native rollback failed: ${reason}`);
		host.flushSnapshot(true);
		return false;
	}
	// 若底层通过原生按轮次分叉生成了截断后的新会话 ID，原地换绑并重置监听器与同步水位
	const switchedSession = Boolean(reverted.newSessionId && reverted.newSessionId !== conv.driverSessionId);
	if (switchedSession && reverted.newSessionId) {
		const oldDriverSid = conv.driverSessionId;
		host.setDriverSessionId(conv, reverted.newSessionId);
		await retireSupersededAgyDriverSession(host.agyHost, conv, oldDriverSid);
	}
	// 回滚成功后重置 transcript 水位并停止 watcher，防止旧投影把已回滚的消息回写
	resetAgyRollbackSyncState(host.agyHost, conv, switchedSession, (id) => host.stopAgyWatcher(id));
	return true;
}

/** 回退会话到指定消息之前（保留该消息之前的历史，支持原生回滚与本地截断） */
export async function rollbackSession(
	host: UniversalHistoryOpsHost,
	messageId: string,
	conversationId?: string,
	_restoreWorkspace?: boolean,
): Promise<void> {
	let targetConv = conversationId
		? (host.conversations.get(conversationId) ??
			(await host.store.loadConversationAsync(host.cwd, conversationId)) ??
			undefined)
		: undefined;
	// 跨 await 后若内存已装入该会话，优先使用内存最新版本
	if (conversationId) targetConv = host.conversations.get(conversationId) ?? targetConv;
	if (!targetConv) {
		targetConv = host.activeConv;
	}

	const targetStreaming =
		host.isConvStreamingLocal(targetConv.id) || Boolean(host.findStreamingPeer?.(host.cwd, targetConv.id));
	if (targetStreaming) {
		if (targetConv.id === host.activeConvId) {
			await host.abort();
			targetConv = host.activeConv;
		} else {
			// 非当前激活会话正在后台流式生成时，不可静默截断（后台轮次结束写回会覆盖回滚结果）
			host.emitNotice(
				"warning",
				"该对话正在后台生成中，请先切入并停止后再回滚",
				"Conversation is streaming in background; switch to it and stop before rolling back",
			);
			host.flushSnapshot(true);
			return;
		}
	}

	const idx = targetConv.messages.findIndex((m) => m.id === messageId);
	if (idx < 0) {
		host.emitNotice("error", "找不到指定的回滚目标消息", "Rollback target message not found");
		host.flushSnapshot(true);
		return;
	}

	const cutIdx = computeCutIndexForMessage(targetConv, idx);
	const discardedCompaction = targetConv.messages.slice(cutIdx).some((m) => m.role === "compactionSummary");
	const nativeRollbackEnabled = typeof host.driver.revertToTurn === "function";
	if (nativeRollbackEnabled && targetConv.driverSessionId) {
		const ok = await applyNativeRollbackBeforeCut(host, targetConv, idx, cutIdx);
		if (!ok) return;
	} else if (targetConv.driverSessionId) {
		// 未开启原生回滚时解绑旧底层会话，防止已回退的上下文继续残留给下一轮
		const oldDriverSid = targetConv.driverSessionId;
		host.setDriverSessionId(targetConv, undefined);
		await retireSupersededAgyDriverSession(host.agyHost, targetConv, oldDriverSid);
	}

	targetConv.messages = targetConv.messages.slice(0, cutIdx);
	host.markMessagesMutated();
	// 截断后若已无底层会话绑定（非原生回滚解绑、mutated 解绑等），且仍有保留历史，下一轮需重建上下文再发送
	if (!targetConv.driverSessionId && targetConv.messages.length > 0) {
		targetConv.pendingContextRebuild = true;
	}
	recalcStats(host, targetConv);
	delete targetConv.turnTiming;
	targetConv.updatedAt = Date.now();
	host.clearFollowUpQueue(targetConv.id);
	if (!targetConv.isEphemeral) {
		await host.store.saveConversation(host.cwd, targetConv);
	}
	// 通知同工作区其他观察标签页同步截断后的消息与新绑定的 driverSessionId，避免旧标签页继续沿用未截断的旧会话
	host.notifyPeerViewers?.(host.cwd, targetConv.id, { conv: targetConv, refreshSessions: true });
	host.flushSnapshot(true);
	void host.refreshSessions();
	host.emitNotice(
		"info",
		discardedCompaction ? "已回滚到指定历史位置，之后的压缩记录与后续对话已移除" : "已回滚到指定历史位置",
		discardedCompaction ? "Rolled back to message; later compactions and history removed" : "Rolled back to message",
	);
}

/** 将临时会话固化为正式持久化会话 */
export async function persistConversation(host: UniversalHistoryOpsHost, id: string): Promise<void> {
	const conv = host.conversations.get(id) ?? (host.activeConvId === id ? host.activeConv : null);
	if (!conv) {
		host.emitNotice("warning", "该对话不存在或已关闭", "This conversation does not exist or is already closed");
		return;
	}
	if (!conv.isEphemeral) {
		host.emitNotice(
			"info",
			`对话「${conv.title}」已是持久化对话，无需固化`,
			`Conversation "${conv.title}" is already persistent`,
		);
		return;
	}
	conv.isEphemeral = false;
	conv.updatedAt = Date.now();
	await host.store.saveConversation(host.cwd, conv);
	host.flushSnapshot(true);
	void host.refreshSessions();
	host.emitNotice(
		"info",
		`临时对话「${conv.title}」已转为正式对话`,
		`Ephemeral conversation "${conv.title}" persisted`,
	);
}

/** 从指定消息分叉新会话（继承模型/思考档位/权限模式，尾部分叉尝试原生 fork） */
export async function forkSession(
	host: UniversalHistoryOpsHost,
	messageId: string,
	position: "before" | "at" = "before",
	targetConvId?: string,
): Promise<void> {
	let targetConv = targetConvId
		? (host.conversations.get(targetConvId) ??
			(await host.store.loadConversationAsync(host.cwd, targetConvId)) ??
			undefined)
		: undefined;
	if (targetConvId) targetConv = host.conversations.get(targetConvId) ?? targetConv;
	if (!targetConv) {
		targetConv = host.activeConv;
	}

	const idx = targetConv.messages.findIndex((m) => m.id === messageId);
	if (idx < 0) {
		host.emitNotice("error", "找不到指定的消息节点（可能不在当前分支）", "Message node to fork from not found");
		host.flushSnapshot();
		return;
	}

	const count = position === "at" ? idx + 1 : idx;
	const forkedMessages = structuredClone(targetConv.messages.slice(0, count));
	const forkedConv = host.createEmptyConversation(`${targetConv.title} (分支)`, Boolean(targetConv.isEphemeral));
	forkedConv.parentSessionPath = targetConv.id;
	forkedConv.messages = forkedMessages;
	// 继承分叉点会话的模型/思考档位/权限模式，避免新分支回落到全局默认而行为突变（P3-5）
	if (targetConv.lastModel) forkedConv.lastModel = targetConv.lastModel;
	if (targetConv.lastThinking) forkedConv.lastThinking = targetConv.lastThinking;
	if (targetConv.lastPermissionMode) forkedConv.lastPermissionMode = targetConv.lastPermissionMode;
	recalcStats(host, forkedConv);
	if (forkedMessages.length > 0) {
		forkedConv.updatedAt = Date.now();
	}

	const isTailFork = count === targetConv.messages.length;
	if (isTailFork && targetConv.driverSessionId && typeof host.driver.forkSession === "function") {
		try {
			const forkedSid = await host.driver.forkSession(targetConv.driverSessionId);
			if (forkedSid) {
				host.setDriverSessionId(forkedConv, forkedSid);
			}
		} catch (err) {
			sessionLog.warn("fork_session_failed", {
				convId: targetConv.id,
				err: err instanceof Error ? err.message : String(err),
			});
		}
	}
	if (!forkedConv.driverSessionId && forkedMessages.length > 0) {
		forkedConv.pendingContextRebuild = true;
	}

	host.conversations.set(forkedConv.id, forkedConv);
	if (!forkedConv.isEphemeral) {
		await host.store.saveConversation(host.cwd, forkedConv);
	}
	host.setActiveConvId(forkedConv.id);
	host.flushSnapshot(true);
	void host.refreshSessions();
	host.emitNotice("info", "已从指定消息分叉新会话", "Forked new session from message");
}

/** 回滚指定轮次的文件改动快照 */
export async function revertTurnFiles(
	host: UniversalHistoryOpsHost,
	turnId: string,
	paths?: string[],
	conversationId?: string,
): Promise<void> {
	if (host.isStreaming) {
		host.emitNotice(
			"warning",
			"当前轮次正在生成中，请等待完成或停止后再回滚文件",
			"Generation in progress, wait or abort before reverting files",
		);
		return;
	}
	const conv = (conversationId ? host.conversations.get(conversationId) : null) ?? host.activeConv;
	const target = conv?.turnDiffs?.find((d) => d.turnId === turnId);
	if (!conv || !target) {
		host.emitNotice("warning", "找不到该轮次的改动快照", "Turn diff snapshot not found");
		return;
	}
	const { revertedCount, errors } = await revertTurnFilesSnapshot(target, paths);
	if (revertedCount > 0 && !conv.isEphemeral) {
		host.store.saveConversation(host.cwd, conv);
	}
	host.flushSnapshot(true);
	if (errors.length > 0) {
		host.emitNotice(
			"warning",
			`已回滚 ${revertedCount} 个文件，部分失败：${errors[0]}`,
			`Reverted ${revertedCount} files with errors: ${errors[0]}`,
		);
	} else if (revertedCount > 0) {
		host.emitNotice("info", `已回滚 ${revertedCount} 个文件至该轮修改前状态`, `Reverted ${revertedCount} file(s)`);
	} else {
		host.emitNotice("info", "所选文件已处于回滚状态或无需还原", "Selected files already reverted");
	}
}

/** 编辑历史消息并回滚重发（原生回滚失败直接报错不降级） */
export async function editMessage(
	host: UniversalHistoryOpsHost,
	messageId: string,
	text: string,
	attachments?: PromptAttachment[],
	clientTurnId?: string,
): Promise<void> {
	const trimmed = text.trim();
	const hasAttachments = Boolean(attachments && attachments.length > 0);
	if (!trimmed && !hasAttachments) {
		host.emitNotice("warning", "编辑内容为空，已取消", "Edited content is empty — cancelled");
		if (clientTurnId)
			host.send({
				type: "prompt_rejected",
				conversationId: host.activeConv.id,
				clientTurnId,
				text: trimmed,
			});
		host.flushSnapshot(true);
		return;
	}

	// 与 rollbackSession / pi 引擎对齐：仅当目标会话自身正在流式生成时先中止当前轮次再回滚编辑，不误杀其他后台/同工作区会话
	if (
		host.isConvStreamingLocal(host.activeConv.id) ||
		Boolean(host.findStreamingPeer?.(host.cwd, host.activeConv.id))
	) {
		await host.abort();
	}

	const conv = host.activeConv;
	const idx = conv.messages.findIndex((m) => m.id === messageId);
	if (idx < 0) {
		host.emitNotice("warning", "找不到要编辑的消息", "Message to edit not found");
		if (clientTurnId)
			host.send({
				type: "prompt_rejected",
				conversationId: conv.id,
				clientTurnId,
				text: trimmed,
			});
		host.flushSnapshot(true);
		return;
	}

	const cutIdx = computeCutIndexForMessage(conv, idx);
	const discardedCompaction = conv.messages.slice(cutIdx).some((m) => m.role === "compactionSummary");

	// 驱动支持原生回滚（如 agy）时默认直接走原生回滚（编辑第 0 条无前置上下文除外），不兼容或失败直接报错不降级
	const nativeRollbackEnabled = typeof host.driver.revertToTurn === "function";
	let userTurnIndex = 0;
	for (let i = 0; i < idx; i++) {
		if (conv.messages[i]?.role === "user") {
			userTurnIndex++;
		}
	}
	if (nativeRollbackEnabled && userTurnIndex > 0) {
		const ok = await applyNativeRollbackBeforeCut(host, conv, idx, cutIdx);
		if (!ok) {
			if (clientTurnId)
				host.send({
					type: "prompt_rejected",
					conversationId: conv.id,
					clientTurnId,
					text: trimmed,
				});
			return;
		}
		conv.messages.splice(cutIdx);
		host.markMessagesMutated();
		recalcStats(host, conv);
		delete conv.turnTiming;
		conv.updatedAt = Date.now();
		host.clearFollowUpQueue(conv.id);
		// mutated 解绑（或回退到第 0 条）后已无底层会话：紧随其后的 prompt 必须重建历史上下文
		if (!conv.driverSessionId && conv.messages.length > 0) {
			conv.pendingContextRebuild = true;
		}
		if (!conv.isEphemeral) {
			// 会话文件是真值存储：等真正落盘再发新消息，避免 prompt 与回滚写入竞争
			await host.store.saveConversation(host.cwd, conv);
		}
		host.notifyPeerViewers?.(host.cwd, conv.id, { conv, refreshSessions: true });
		// 先推一次截断后的全量快照刷新 SnapshotEmitter 基线：避免紧随其后的 prompt() 在流式态走 replaceTail 或被 canStayDeltaInStream 吞掉，与前端乐观截断叠加误删前置消息
		host.flushSnapshot(true);
		void host.refreshSessions();
		if (discardedCompaction) {
			host.emitNotice(
				"info",
				"已回退至该消息重新提问，之后的压缩记录与后续对话已移除",
				"Re-asked from this message; later compactions and history removed",
			);
		}
		// 回滚与落盘已完成：重发提问异步启动，不阻塞工作区命令队列（避免整轮生成超过 60s 触发 edit_message 超时）
		void host.prompt(text, attachments, undefined, conv, "", { clientTurnId }).catch((err) => {
			if (clientTurnId)
				host.send({
					type: "prompt_rejected",
					conversationId: conv.id,
					clientTurnId,
					text: trimmed,
				});
			host.emitNotice(
				"error",
				`编辑重问失败：${(err as Error).message}`,
				`Edit-and-reask failed: ${(err as Error).message}`,
			);
		});
		return;
	}

	conv.messages.splice(cutIdx);
	host.markMessagesMutated();
	recalcStats(host, conv);
	delete conv.turnTiming;
	const oldDriverSid = conv.driverSessionId;
	host.setDriverSessionId(conv, undefined);
	await retireSupersededAgyDriverSession(host.agyHost, conv, oldDriverSid);
	conv.pendingContextRebuild = false;
	const context = buildRebuiltContext(conv.messages);
	conv.updatedAt = Date.now();
	host.clearFollowUpQueue(conv.id);
	if (!conv.isEphemeral) {
		await host.store.saveConversation(host.cwd, conv);
	}
	// 先推一次截断后的全量快照刷新 SnapshotEmitter 基线，避免后续 prompt() 产生与前端乐观截断叠加的增量帧
	host.flushSnapshot(true);
	void host.refreshSessions();
	if (discardedCompaction) {
		host.emitNotice(
			"info",
			"已回退至该消息重新提问，之后的压缩记录与后续对话已移除",
			"Re-asked from this message; later compactions and history removed",
		);
	}

	const header =
		"[Previous conversation context (background continuity only — do NOT reply acknowledging context sync; answer the Current User Message below directly)]";
	// 回滚与落盘已完成：重发提问异步启动，不阻塞工作区命令队列（避免整轮生成超过 60s 触发 edit_message 超时）
	void host
		.prompt(text, attachments, undefined, conv, context ? `${header}\n${context}` : "", {
			clientTurnId,
		})
		.catch((err) => {
			if (clientTurnId)
				host.send({
					type: "prompt_rejected",
					conversationId: conv.id,
					clientTurnId,
					text: trimmed,
				});
			host.emitNotice(
				"error",
				`编辑重问失败：${(err as Error).message}`,
				`Edit-and-reask failed: ${(err as Error).message}`,
			);
		});
}
