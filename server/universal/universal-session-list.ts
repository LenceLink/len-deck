import { existsSync } from "node:fs";
import { normalizePathKey } from "../client-state.js";
import { conversationRowKind } from "../conversation-rows.js";
import { isDefaultTitle } from "../domains/session-common.js";
import type { ConversationSummary, ServerMessage, SessionSummary, UiTextBlock } from "../protocol.js";
import { findAgyConversationWorkspaces } from "./agy/agy-session-sync.js";
import type { UniversalConversation } from "./universal-types.js";
import { createLogger } from "../logger.js";

const sessionListLog = createLogger("universal-session-list");

/** 会话列表投影与跨目录运行中合并所需的会话宿主视图 */
export interface UniversalSessionListHost {
	readonly cwd: string;
	lang: string;
	disposed: boolean;
	isStreaming: boolean;
	activeConvId: string;
	conversations: Map<string, UniversalConversation>;
	unpersistedConvIds: Set<string>;
	bgTurns: Map<string, { cwd: string; conv: UniversalConversation }>;
	sinks: Set<unknown>;
	sessionDrafts: { delete(convId: string): void };
	stateStore?: { getSessionTitle(cwd: string, convId: string): string | undefined };
	store: {
		listConversationSummaries(cwd: string): UniversalConversation[];
		loadConversation(
			cwd: string,
			convId: string,
			opts?: { allowSiblingEngines?: boolean },
		): UniversalConversation | null;
		/** 可选异步读方法：存在时优先走异步（不阻塞事件循环），缺失时降级回同步方法兼容旧 mock */
		listConversationSummariesAsync?(cwd: string): Promise<UniversalConversation[]>;
		listConversationsAsync?(cwd: string): Promise<UniversalConversation[]>;
		loadConversationAsync?(
			cwd: string,
			convId: string,
			opts?: { allowSiblingEngines?: boolean },
		): Promise<UniversalConversation | null>;
		getGlobalDriverSessionIdsAsync?(): Promise<Set<string>>;
	};
	driver: {
		invalidateSession?(sessionId: string): void;
		hasActiveSessionStream?(sessionId: string): boolean;
		resumeSession(sessionId: string): Promise<unknown>;
	};
	findStreamingPeer?: (cwd: string, convId: string) => unknown;
	listPeerStreamingTurns?: () => Array<{ cwd: string; conv: UniversalConversation }>;
	onLocalConversations?: (conversations: ConversationSummary[]) => void;
	isConvStreaming(convId: string): boolean;
	isConvStreamingLocal(convId: string): boolean;
	getPendingQuestionForConv?(convId: string): { id: string } | null;
	listLocalStreamingTurns(): Array<{ cwd: string; conv: UniversalConversation }>;
	getFollowUpQueue(convId: string): Array<unknown>;
	dismissConversation(convId: string, withFinishedSubagents?: boolean, force?: boolean): Promise<void>;
	refreshSessions(opts?: { force?: boolean }): Promise<void>;
	flushSnapshot(forceFull?: boolean): void;
	send(msg: ServerMessage): void;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn?: string): void;
}

/** 历史会话列表全量帧的最小重发间隔（毫秒）：慢链路下避免每步子代理同步都重发 20~40KB 的 sessions 帧 */
const SESSION_LIST_MIN_INTERVAL_MS = 5_000;

interface SessionListState {
	limits: Map<string, number>;
	refreshSeq: number;
	/** 上一次已下发的 conversations 帧序列化结果（内容一致时跳过重发） */
	lastConversationsWire: string;
	/** 按项目缓存上一次已下发的 sessions 帧序列化结果 */
	lastSessionsWire: Map<string, string>;
	/** 按项目记录上一次真正下发 sessions 帧的时间戳（节流窗口用） */
	lastSessionsSentAt: Map<string, number>;
	/** 节流窗口内待补发的最新会话列表（按项目 key 合并） */
	pendingSessionLists: Map<string, { cwd: string; list: UniversalConversation[] }>;
	sessionsFlushTimer: ReturnType<typeof setTimeout> | null;
}

const sessionListStates = new WeakMap<object, SessionListState>();

/** 获取（惰性创建）指定会话的列表分页上限与刷新代际状态 */
export function sessionListState(host: object): SessionListState {
	let state = sessionListStates.get(host);
	if (!state) {
		state = {
			limits: new Map<string, number>(),
			refreshSeq: 0,
			lastConversationsWire: "",
			lastSessionsWire: new Map<string, string>(),
			lastSessionsSentAt: new Map<string, number>(),
			pendingSessionLists: new Map<string, { cwd: string; list: UniversalConversation[] }>(),
			sessionsFlushTimer: null,
		};
		sessionListStates.set(host, state);
	}
	return state;
}

/**
 * 重置会话列表发送去重/节流状态（新客户端 sink 接入时调用，确保重连后能重新收到完整列表）。
 */
export function resetSessionListDedupe(host: object): void {
	const state = sessionListStates.get(host);
	if (!state) return;
	if (state.sessionsFlushTimer) {
		clearTimeout(state.sessionsFlushTimer);
		state.sessionsFlushTimer = null;
	}
	state.lastConversationsWire = "";
	state.lastSessionsWire.clear();
	state.lastSessionsSentAt.clear();
	state.pendingSessionLists.clear();
}

/** 优先调用 store 的异步摘要读方法，旧 mock 只实现同步方法时优雅降级 */
async function listConversationSummariesForHost(
	store: UniversalSessionListHost["store"],
	cwd: string,
): Promise<UniversalConversation[]> {
	return typeof store.listConversationSummariesAsync === "function"
		? await store.listConversationSummariesAsync(cwd)
		: store.listConversationSummaries(cwd);
}

/** 优先调用 store 的异步会话读方法，旧 mock 只实现同步方法时优雅降级 */
async function loadConversationForHost(
	store: UniversalSessionListHost["store"],
	cwd: string,
	convId: string,
): Promise<UniversalConversation | null> {
	return typeof store.loadConversationAsync === "function"
		? await store.loadConversationAsync(cwd, convId)
		: store.loadConversation(cwd, convId);
}

export function sessionConversations(
	host: UniversalSessionListHost,
	targetCwd: string,
): { list: UniversalConversation[]; activeConvUpdated: boolean } {
	const isCurrentCwd = normalizePathKey(targetCwd) === normalizePathKey(host.cwd);
	const memoryConvs = isCurrentCwd ? Array.from(host.conversations.values()) : [];
	const diskConvs = host.store.listConversationSummaries(targetCwd);
	const convMap = new Map<string, UniversalConversation>();
	for (const c of diskConvs) {
		convMap.set(c.id, c);
	}
	let activeConvUpdated = false;
	for (const c of memoryConvs) {
		// 尚未开始对话的空白新建草稿不列入会话目录，首次发送消息后再正式落盘展示
		if (host.unpersistedConvIds.has(c.id) && c.messages.length === 0 && !host.isConvStreaming(c.id)) {
			continue;
		}
		const disk = convMap.get(c.id);
		if (!c.isEphemeral && disk && disk.updatedAt > c.updatedAt && !host.isConvStreamingLocal(c.id)) {
			// 摘要列表里没有 messages：仅当读回完整会话时才替换内存态，读取失败时保留内存会话以免抹掉消息
			const full = host.store.loadConversation(targetCwd, c.id);
			if (full) {
				if (c.turnTiming && !full.turnTiming && full.messages.length === c.messages.length) {
					full.turnTiming = c.turnTiming;
				}
				if (full.driverSessionId && !host.driver.hasActiveSessionStream?.(full.driverSessionId)) {
					host.driver.invalidateSession?.(full.driverSessionId);
				}
				host.conversations.set(c.id, full);
				if (c.id === host.activeConvId) activeConvUpdated = true;
				continue;
			}
		}
		convMap.set(c.id, c);
	}
	if (isCurrentCwd) {
		for (const bgTurn of host.bgTurns.values()) {
			if (normalizePathKey(bgTurn.cwd) === normalizePathKey(targetCwd)) {
				convMap.set(bgTurn.conv.id, bgTurn.conv);
			}
		}
	}
	for (const c of convMap.values()) {
		const savedTitle = host.stateStore?.getSessionTitle(targetCwd, c.id);
		if (savedTitle && !isDefaultTitle(savedTitle)) {
			c.title = savedTitle;
		}
	}
	return {
		list: Array.from(convMap.values()).sort((a, b) => b.updatedAt - a.updatedAt),
		activeConvUpdated,
	};
}

/** sessionConversations 的异步版：只读列表与回读完整会话均优先走 store 的异步方法 */
export async function sessionConversationsAsync(
	host: UniversalSessionListHost,
	targetCwd: string,
): Promise<{ list: UniversalConversation[]; activeConvUpdated: boolean }> {
	const diskConvs = await listConversationSummariesForHost(host.store, targetCwd);
	// 在磁盘异步扫描完成后再读取内存会话快照，避免 await 期间会话替换或删除导致的旧引用回写
	const isCurrentCwd = normalizePathKey(targetCwd) === normalizePathKey(host.cwd);
	const memoryConvs = isCurrentCwd ? Array.from(host.conversations.values()) : [];
	const convMap = new Map<string, UniversalConversation>();
	for (const c of diskConvs) {
		convMap.set(c.id, c);
	}
	let activeConvUpdated = false;
	for (const c of memoryConvs) {
		// 尚未开始对话的空白新建草稿不列入会话目录，首次发送消息后再正式落盘展示
		if (host.unpersistedConvIds.has(c.id) && c.messages.length === 0 && !host.isConvStreaming(c.id)) {
			continue;
		}
		const disk = convMap.get(c.id);
		if (!c.isEphemeral && disk && disk.updatedAt > c.updatedAt && !host.isConvStreamingLocal(c.id)) {
			// 摘要列表里没有 messages：仅当读回完整会话时才替换内存态，读取失败时保留内存会话以免抹掉消息
			const full = await loadConversationForHost(host.store, targetCwd, c.id);
			if (full) {
				// 跨 await 后二次校验内存态：若期间已被删、开始流式或已有更新快照，则不覆盖内存会话
				const latestMem = host.conversations.get(c.id);
				if (!latestMem) {
					// 期间已被删除：同步从返回列表移除磁盘摘要，防止幽灵条目残留
					convMap.delete(c.id);
					continue;
				}
				if (host.isConvStreamingLocal(c.id) || latestMem.updatedAt > full.updatedAt) {
					convMap.set(c.id, latestMem);
					continue;
				}
				if (latestMem.turnTiming && !full.turnTiming && full.messages.length === latestMem.messages.length) {
					full.turnTiming = latestMem.turnTiming;
				}
				if (latestMem.isSubagent && latestMem.externalWorking && !full.externalWorking) {
					full.externalWorking = true;
				}
				if (full.driverSessionId && !host.driver.hasActiveSessionStream?.(full.driverSessionId)) {
					host.driver.invalidateSession?.(full.driverSessionId);
				}
				host.conversations.set(c.id, full);
				if (c.id === host.activeConvId) activeConvUpdated = true;
				continue;
			}
		}
		convMap.set(c.id, c);
	}
	if (isCurrentCwd) {
		for (const bgTurn of host.bgTurns.values()) {
			if (normalizePathKey(bgTurn.cwd) === normalizePathKey(targetCwd)) {
				convMap.set(bgTurn.conv.id, bgTurn.conv);
			}
		}
	}
	for (const c of convMap.values()) {
		const savedTitle = host.stateStore?.getSessionTitle(targetCwd, c.id);
		if (savedTitle && !isDefaultTitle(savedTitle)) {
			c.title = savedTitle;
		}
	}
	return {
		list: Array.from(convMap.values()).sort((a, b) => b.updatedAt - a.updatedAt),
		activeConvUpdated,
	};
}

export async function refreshSessions(host: UniversalSessionListHost, _opts?: { force?: boolean }): Promise<void> {
	const listState = sessionListState(host);
	const mySeq = ++listState.refreshSeq;
	const { list: allList, activeConvUpdated } = await sessionConversationsAsync(host, host.cwd);
	if (listState.refreshSeq !== mySeq) return;
	// 动态兜底：若子代理记录的 subagentParentId 是 agy-<uuid>，而当前已有对应 driverSessionId=<uuid> 的会话（如 uconv-*），则映射至真实父会话 id
	const driverToConvId = new Map<string, string>();
	for (const c of allList) {
		if (c.driverSessionId && !c.isSubagent) {
			driverToConvId.set(c.driverSessionId, c.id);
		}
	}
	const resolveParentId = (rawParentId?: string): string | undefined => {
		if (!rawParentId) return undefined;
		const stripped = rawParentId.startsWith("agy-") ? rawParentId.slice(4) : rawParentId;
		return driverToConvId.get(stripped) ?? rawParentId;
	};
	// ConversationSummary 是单源协议；会话身份（sessionId=会话 id）必须带上，
	// 否则客户端无法把「运行中对话」和「历史会话」认成同一条，左栏会重复一遍。
	// rowKind：universal 底座的会话全部已落盘（sessions 里都有一条），所以只有需要自占一行的
	// （流式 / 活跃子代理 / 固定 / 临时 / 有活跃子代理的父节点）标 open，其余交给历史行代表。
	// 已结束的历史子代理已通过 sendSessionList 挂载到父历史行的 subagents 字段，不再强行把父节点拖成 open。
	const isSubagentOpen = (c: UniversalConversation): boolean => {
		if (!c.isSubagent) return false;
		if (host.isConvStreaming(c.id) || c.subagentStreaming) return true;
		if (c.id.startsWith("agy-") && c.externalWorking) return true;
		if (host.getFollowUpQueue(c.id).length > 0) return true;
		if (host.getPendingQuestionForConv?.(c.id)) return true;
		if (c.pinned || c.isEphemeral || c.id === host.activeConvId) return true;
		return false;
	};
	const subagentParentIds = new Set(
		allList
			.filter((c) => isSubagentOpen(c))
			.map((c) => resolveParentId(c.subagentParentId))
			.filter((id): id is string => Boolean(id)),
	);
	const openParentIds = new Set<string>();
	for (const c of allList) {
		if (c.isSubagent) continue;
		const streaming = Boolean(host.isConvStreaming(c.id) || c.subagentStreaming);
		const completionPending = host.getFollowUpQueue(c.id).length > 0;
		const pendingQuestion = host.getPendingQuestionForConv?.(c.id);
		if (streaming || completionPending || pendingQuestion || c.pinned || c.isEphemeral || subagentParentIds.has(c.id)) {
			openParentIds.add(c.id);
		}
	}
	// 记录本端真实流式运行的会话 ID（不含 findStreamingPeer 探测到的对端运行态），
	// 供 onLocalConversations 上报 GlobalRunningRegistry 时过滤，避免观测端把对端运行态回灌成幽灵记录。
	const localStreamingIds = new Set<string>();
	const convs: ConversationSummary[] = allList
		.filter((c) => {
			if (!c.isSubagent) return true;
			if (isSubagentOpen(c)) return true;
			// 父会话本身仍处于 open（如流式/固定/有其他活跃子代理）时，保留其已结束子代理以便同树展示；
			// 父会话已退回历史行时，整棵子树交由 sessions.subagents 展示。
			const pid = resolveParentId(c.subagentParentId);
			return Boolean(pid && openParentIds.has(pid));
		})
		.map((c) => {
			const resolvedParentId = resolveParentId(c.subagentParentId);
			const localStreaming = Boolean(
				host.isConvStreamingLocal(c.id) ||
				c.subagentStreaming ||
				(c.isSubagent && c.id.startsWith("agy-") && c.externalWorking),
			);
			if (localStreaming) localStreamingIds.add(c.id);
			const streaming = Boolean(localStreaming || host.isConvStreaming(c.id));
			// 排队续跑（followUp）还没开跑时也必须算「未完成」：否则客户端会把上一轮结束当成
			// 真正完成（提前响铃 / 标未读），而续跑轮结束时又没有任何状态边沿。
			const completionPending = host.getFollowUpQueue(c.id).length > 0;
			const pendingQuestion = host.getPendingQuestionForConv?.(c.id) ?? null;
			return {
				id: c.id,
				title: c.title,
				cwd: host.cwd,
				messageCount: c.messageCount ?? c.messages.length,
				isStreaming: streaming,
				completionPending,
				isSubagent: Boolean(c.isSubagent),
				pinned: Boolean(c.pinned),
				sessionId: c.id,
				// 与快照 sessionFile: conv.id 对齐，供左栏共享查看态下匹配运行中行高亮
				sessionFile: c.id,
				createdAt: c.createdAt,
				modified: c.updatedAt,
				rowKind: conversationRowKind({
					isStreaming: streaming,
					completionPending: completionPending || Boolean(pendingQuestion),
					isSubagent: c.isSubagent,
					parentId: resolvedParentId,
					pinned: c.pinned,
					isEphemeral: c.isEphemeral,
					hasHistoryRow: true,
					forceOpen: subagentParentIds.has(c.id),
				}),
				...(pendingQuestion ? { hasQuestion: true as const, questionId: pendingQuestion.id } : {}),
				...(c.isEphemeral ? { isEphemeral: true as const } : {}),
				...(resolvedParentId ? { parentId: resolvedParentId } : {}),
				...(c.subagentType ? { agentPreset: c.subagentType } : {}),
				...(c.subagentError ? { error: c.subagentError } : {}),
				...(c.lastTurnClientId ? { lastTurnClientId: c.lastTurnClientId } : {}),
			};
		});

	// 补充其他目录正在后台运行的任务（本连接 bgTurns + 同引擎其他连接运行中任务），
	// 切到别的目录后左栏仍能在原项目下显示运行中徽章和旋转图标。
	const curCwdKey = normalizePathKey(host.cwd);
	const includedIds = new Set(convs.map((c) => c.id));
	const localExternalRunning = host.listLocalStreamingTurns();
	const peerExternalRunning = host.listPeerStreamingTurns?.() ?? [];
	// 跨目录子代理必须连父会话一起下发：只带 isSubagent 不带 parentId 时，
	// 客户端拿不到父行，只能把它当根行平铺到项目最上面（切目录后就不折叠了）。
	const crossCwdLists = new Map<string, Promise<UniversalConversation[]>>();
	const listConvsOfCwd = (cwd: string): Promise<UniversalConversation[]> => {
		const key = normalizePathKey(cwd);
		const cached = crossCwdLists.get(key);
		if (cached) return cached;
		const pending = (async () => {
			try {
				return await listConversationSummariesForHost(host.store, cwd);
			} catch (error) {
				sessionListLog.warn("session_list.cross_cwd.load_failed", {
					cwd,
					error: error instanceof Error ? error.message : String(error),
				});
				return [];
			}
		})();
		crossCwdLists.set(key, pending);
		return pending;
	};
	/**
	 * 按 id / driverSessionId 在指定目录里找会话：先 O(1) 直读文件，未命中再退回整目录列表。
	 * 父 id 可能是 `agy-<uuid>`，此时真实父会话是 `uconv-*`（driverSessionId 对应），需要两条都试。
	 */
	const findConvInCwd = async (cwd: string, rawId: string): Promise<UniversalConversation | undefined> => {
		const direct = await loadConversationForHost(host.store, cwd, rawId);
		if (direct) return direct;
		const driverId = rawId.startsWith("agy-") ? rawId.slice(4) : rawId;
		return (await listConvsOfCwd(cwd)).find(
			(c) => c.id === rawId || (Boolean(c.driverSessionId) && c.driverSessionId === driverId),
		);
	};
	/** 父会话可能不在子代理自己的 cwd（子代理允许指定 cwd）：再试当前 cwd，最后按 agy 索引反查工作区 */
	const findParentConv = async (
		subCwd: string,
		rawParentId: string,
	): Promise<{ conv: UniversalConversation; cwd: string } | undefined> => {
		const direct = await findConvInCwd(subCwd, rawParentId);
		if (direct) return { conv: direct, cwd: subCwd };
		if (normalizePathKey(subCwd) !== curCwdKey) {
			const here = await findConvInCwd(host.cwd, rawParentId);
			if (here) return { conv: here, cwd: host.cwd };
		}
		if (!rawParentId.startsWith("agy-")) return undefined;
		for (const ws of findAgyConversationWorkspaces(rawParentId.slice(4))) {
			if (!ws || !existsSync(ws) || normalizePathKey(ws) === normalizePathKey(subCwd)) continue;
			const found = await findConvInCwd(ws, rawParentId);
			if (found) return { conv: found, cwd: ws };
		}
		return undefined;
	};
	const pushCrossCwdConv = (conv: UniversalConversation, cwd: string, streaming: boolean): void => {
		const savedTitle = host.stateStore?.getSessionTitle(cwd, conv.id);
		const title = savedTitle && !isDefaultTitle(savedTitle) ? savedTitle : conv.title;
		const pendingQuestion = host.getPendingQuestionForConv?.(conv.id) ?? null;
		convs.push({
			id: conv.id,
			title,
			cwd,
			messageCount: conv.messages.length,
			isStreaming: streaming,
			completionPending: host.getFollowUpQueue(conv.id).length > 0,
			isSubagent: Boolean(conv.isSubagent),
			pinned: Boolean(conv.pinned),
			sessionId: conv.id,
			sessionFile: conv.id,
			modified: conv.updatedAt,
			// 与同 cwd 分支一致：父节点因为有子代理而强制自占一行（forceOpen）
			rowKind: conversationRowKind({ forceOpen: true }),
			...(pendingQuestion ? { hasQuestion: true as const, questionId: pendingQuestion.id } : {}),
			...(conv.isEphemeral ? { isEphemeral: true as const } : {}),
			...(conv.subagentType ? { agentPreset: conv.subagentType } : {}),
			...(conv.subagentError ? { error: conv.subagentError } : {}),
			...(conv.lastTurnClientId ? { lastTurnClientId: conv.lastTurnClientId } : {}),
		});
	};
	const pushExternalRunning = async (items: Array<{ cwd: string; conv: UniversalConversation }>): Promise<void> => {
		for (const item of items) {
			if (!item?.conv?.id || !item.cwd) continue;
			if (normalizePathKey(item.cwd) === curCwdKey) continue;
			if (includedIds.has(item.conv.id)) continue;
			let parentId: string | undefined;
			if (item.conv.isSubagent) {
				const rawParentId = (item.conv.subagentParentId ?? "").trim();
				// 父会话定位不到（父文件被删/索引失效）→ 宁可不出这一行，也不留一条飘在项目顶部的孤儿行
				const parent = rawParentId ? await findParentConv(item.cwd, rawParentId) : undefined;
				if (!parent) continue;
				if (!includedIds.has(parent.conv.id)) {
					includedIds.add(parent.conv.id);
					// 父会话行按它自己的 cwd 下发：客户端按父会话的项目分组，子代理会跟着挂过去
					pushCrossCwdConv(parent.conv, parent.cwd, host.isConvStreamingLocal(parent.conv.id));
				}
				parentId = parent.conv.id;
			}
			includedIds.add(item.conv.id);
			const savedTitle = host.stateStore?.getSessionTitle(item.cwd, item.conv.id);
			const title = savedTitle && !isDefaultTitle(savedTitle) ? savedTitle : item.conv.title;
			const pendingQuestion = host.getPendingQuestionForConv?.(item.conv.id) ?? null;
			convs.push({
				id: item.conv.id,
				title,
				cwd: item.cwd,
				messageCount: item.conv.messages.length,
				isStreaming: true,
				isSubagent: Boolean(item.conv.isSubagent),
				pinned: Boolean(item.conv.pinned),
				sessionId: item.conv.id,
				sessionFile: item.conv.id,
				modified: item.conv.updatedAt,
				rowKind: "open",
				...(pendingQuestion ? { hasQuestion: true as const, questionId: pendingQuestion.id } : {}),
				...(parentId ? { parentId } : {}),
				...(item.conv.isEphemeral ? { isEphemeral: true as const } : {}),
				...(item.conv.lastTurnClientId ? { lastTurnClientId: item.conv.lastTurnClientId } : {}),
				...(item.conv.subagentType ? { agentPreset: item.conv.subagentType } : {}),
				...(item.conv.subagentError ? { error: item.conv.subagentError } : {}),
			});
		}
	};
	for (const item of localExternalRunning) {
		if (item?.conv?.id) localStreamingIds.add(item.conv.id);
	}
	await pushExternalRunning(localExternalRunning);
	if (listState.refreshSeq !== mySeq) return;
	// 直报纯本地会话列表（含本会话跨工作区 bgTurn，不含同目录/跨目录对端运行态），供服务端全局运行态注册表使用。
	// 若本端仅通过 findStreamingPeer 观测到他端正在跑某会话，绝不能把它以 isStreaming=true 回灌给注册表，
	// 否则观测端断线后会在 GlobalRunningRegistry 留下永久鬼影运行态。
	if (host.onLocalConversations) {
		const localOnlyConvs = convs.map((c) =>
			c.isStreaming && !localStreamingIds.has(c.id) ? { ...c, isStreaming: false } : c,
		);
		host.onLocalConversations(localOnlyConvs);
	}
	await pushExternalRunning(peerExternalRunning);
	if (listState.refreshSeq !== mySeq) return;

	const conversationsMsg: ServerMessage = { type: "conversations", conversations: convs, activeId: host.activeConvId };
	const conversationsWire = JSON.stringify(conversationsMsg);
	if (_opts?.force || listState.lastConversationsWire !== conversationsWire) {
		listState.lastConversationsWire = conversationsWire;
		host.send(conversationsMsg);
	}

	sendSessionList(host, host.cwd, allList, { immediate: Boolean(_opts?.force) });
	if (activeConvUpdated) {
		host.flushSnapshot(true);
	}
}

/**
 * 接收同工作目录下其他客户端的对话落盘变更通知：
 * - 不抢切当前正在查看的对话；
 * - 若正好停留在同一对话且未在流式生成，立即重载并推送快照；
 * - 始终同步刷新内存副本与左侧会话列表。
 */
export function syncExternalConversation(
	host: UniversalSessionListHost,
	cwd: string,
	convId: string,
	kind: "updated" | "deleted",
): void {
	if (host.disposed || !convId) return;
	if (host.isConvStreamingLocal(convId)) {
		// 本端正在对该对话流式输出，不覆盖本端进行中的消息
		return;
	}
	if (kind === "deleted") {
		const existed = host.conversations.has(convId);
		if (existed) {
			if (host.activeConvId === convId) {
				void host.dismissConversation(convId, false, true);
				return;
			}
			host.conversations.delete(convId);
			host.sessionDrafts.delete(convId);
		}
		if (host.sinks.size > 0) {
			void host.refreshSessions();
		}
		return;
	}
	const fresh = host.store.loadConversation(cwd, convId);
	if (fresh) {
		const hasActiveNativeStream = Boolean(
			fresh.driverSessionId && host.driver.hasActiveSessionStream?.(fresh.driverSessionId),
		);
		if (fresh.driverSessionId && !hasActiveNativeStream) {
			// 另一端已修改该会话并落盘，清除本端 ACP driver 的 loadedSessions 缓存，确保下次本端发消息时重新 session/resume 加载最新历史；
			// 若本端原生 agy 驱动正持有该会话活跃长驻流，禁止 invalidateSession 掐断实时状态流。
			host.driver.invalidateSession?.(fresh.driverSessionId);
		}
		const existing = host.conversations.get(convId);
		const isStaleAgyDisk =
			hasActiveNativeStream &&
			typeof existing?.agySyncedStep === "number" &&
			typeof fresh.agySyncedStep === "number" &&
			fresh.agySyncedStep < existing.agySyncedStep;
		const changed =
			!isStaleAgyDisk &&
			(!existing ||
				fresh.updatedAt >= existing.updatedAt ||
				fresh.messages.length !== existing.messages.length ||
				fresh.title !== existing.title ||
				Boolean(fresh.pinned) !== Boolean(existing.pinned));
		if (changed) {
			if (existing?.turnTiming && !fresh.turnTiming && fresh.messages.length === existing.messages.length) {
				fresh.turnTiming = existing.turnTiming;
			}
			if ((hasActiveNativeStream || existing?.isSubagent) && existing?.externalWorking && !fresh.externalWorking) {
				fresh.externalWorking = true;
			}
			const prevDriverSid = existing?.driverSessionId;
			host.conversations.set(convId, fresh);
			if (host.activeConvId === convId) {
				if (
					!host.isStreaming &&
					!host.findStreamingPeer?.(cwd, convId) &&
					fresh.driverSessionId &&
					fresh.driverSessionId !== prevDriverSid
				) {
					void host.driver.resumeSession(fresh.driverSessionId).catch((err) => {
						sessionListLog.warn("session_list.resume_after_sync_failed", {
							convId,
							driverSessionId: fresh.driverSessionId,
							error: err instanceof Error ? err.message : String(err),
						});
					});
				}
				if (host.sinks.size > 0) {
					host.flushSnapshot(true);
				}
			}
		}
	}
	if (host.sinks.size > 0) {
		void host.refreshSessions();
	}
}

export function setSessionListLimit(host: UniversalSessionListHost, cwd: string, limit?: number): number {
	const key = normalizePathKey(cwd);
	const limits = sessionListState(host).limits;
	if (typeof limit === "number" && Number.isFinite(limit))
		limits.set(key, Math.max(20, Math.min(5000, Math.floor(limit))));
	return limits.get(key) ?? 200;
}

export async function pushSessionsForCwd(
	host: UniversalSessionListHost,
	targetCwd: string,
	_opts?: { force?: boolean },
): Promise<void> {
	try {
		// 该函数被 list_sessions 处理路径 fire-and-forget 调用，且调用方/既有契约依赖首帧同步发出；
		// 因此这里保持同步列表读取（命中缓存时零解析），异步读热路径由 refreshSessions 承担。
		sendSessionList(host, targetCwd, sessionConversations(host, targetCwd).list);
	} catch (error) {
		sessionListLog.warn("session_list.push_failed", {
			cwd: targetCwd,
			error: error instanceof Error ? error.message : String(error),
		});
		host.emitNotice(
			"error",
			"无法读取项目历史会话，请检查目录权限后重试。",
			"Could not read project sessions. Check directory permissions and retry.",
		);
	}
}

export function sendSessionList(
	host: UniversalSessionListHost,
	targetCwd: string,
	allList: UniversalConversation[],
	opts?: { immediate?: boolean },
): void {
	// 将子代理按父会话 id 分组（兼容 subagentParentId 为 agy-<uuid> 而父会话为 uconv-* 的映射），
	// 仅挂载到当前页父会话的 subagents 字段，不占 sessions 分页名额与 total 计数。
	const driverToConvId = new Map<string, string>();
	for (const c of allList) {
		if (c.driverSessionId && !c.isSubagent) {
			driverToConvId.set(c.driverSessionId, c.id);
		}
	}
	const resolveParentId = (rawParentId?: string): string | undefined => {
		if (!rawParentId) return undefined;
		const stripped = rawParentId.startsWith("agy-") ? rawParentId.slice(4) : rawParentId;
		return driverToConvId.get(stripped) ?? rawParentId;
	};
	const subagentsByParent = new Map<
		string,
		Array<{ id: string; title: string; modified: number; agentPreset?: string; error?: string }>
	>();
	for (const c of allList) {
		if (!c.isSubagent) continue;
		const parentId = resolveParentId(c.subagentParentId);
		if (!parentId) continue;
		const arr = subagentsByParent.get(parentId) ?? [];
		arr.push({
			id: c.id,
			title: c.title,
			modified: c.updatedAt,
			...(c.subagentType ? { agentPreset: c.subagentType } : {}),
			...(c.subagentError ? { error: c.subagentError } : {}),
		});
		subagentsByParent.set(parentId, arr);
	}

	const sessionSummaries: SessionSummary[] = allList
		.filter((c) => !c.isSubagent)
		.map((c) => {
			const firstUser = c.messages.find((m) => m.role === "user");
			const firstText = firstUser?.content.find((b) => b.type === "text");
			const firstMsg =
				c.firstUserText ??
				(firstText && "text" in firstText && typeof (firstText as UiTextBlock).text === "string"
					? (firstText as UiTextBlock).text
					: c.title);
			const displayName = resolveSessionDisplayName(host, c, firstMsg);
			const kids = subagentsByParent.get(c.id);
			return {
				path: c.id,
				sessionId: c.id,
				// Ids carry no project slug; without cwd the left panel attaches them to every project.
				cwd: targetCwd,
				name: c.title,
				displayName,
				firstMessage: firstMsg,
				messageCount: c.messageCount ?? c.messages.length,
				modified: c.updatedAt,
				source: "web" as const,
				pinned: Boolean(c.pinned),
				...(c.parentSessionPath ? { parentSessionPath: c.parentSessionPath } : {}),
				...(kids && kids.length > 0 ? { subagents: kids } : {}),
			};
		});
	const limit = setSessionListLimit(host, targetCwd);
	const sessionsMsg: ServerMessage = {
		type: "sessions",
		sessions: sessionSummaries.slice(0, limit),
		cwd: targetCwd,
		hasMore: sessionSummaries.length > limit,
		// 这里已经是全量列表，总数无需额外扫描
		total: sessionSummaries.length,
	};
	const listState = sessionListState(host);
	const cwdKey = normalizePathKey(targetCwd);
	const wire = JSON.stringify(sessionsMsg);
	// 内容未变直接跳过：避免子代理轮询/高频刷新重复下发整份历史列表
	if (listState.lastSessionsWire.get(cwdKey) === wire) {
		listState.pendingSessionLists.delete(cwdKey);
		return;
	}
	const now = Date.now();
	const lastAt = listState.lastSessionsSentAt.get(cwdKey) ?? 0;
	if (!opts?.immediate && now - lastAt < SESSION_LIST_MIN_INTERVAL_MS) {
		// 节流窗口内只保留最新一份，到点后补发（防止慢链路积压大包）
		listState.pendingSessionLists.set(cwdKey, { cwd: targetCwd, list: allList });
		if (!listState.sessionsFlushTimer) {
			const delay = Math.max(0, SESSION_LIST_MIN_INTERVAL_MS - (now - lastAt));
			listState.sessionsFlushTimer = setTimeout(() => {
				listState.sessionsFlushTimer = null;
				const pending = Array.from(listState.pendingSessionLists.values());
				listState.pendingSessionLists.clear();
				for (const item of pending) {
					sendSessionList(host, item.cwd, item.list, { immediate: true });
				}
			}, delay);
			listState.sessionsFlushTimer.unref?.();
		}
		return;
	}
	listState.lastSessionsWire.set(cwdKey, wire);
	listState.lastSessionsSentAt.set(cwdKey, now);
	listState.pendingSessionLists.delete(cwdKey);
	host.send(sessionsMsg);
}

export function resolveSessionDisplayName(
	host: { lang: string },
	conv: UniversalConversation,
	firstMsg: string,
): string {
	if (conv.title && !isDefaultTitle(conv.title)) {
		return conv.title;
	}
	if (firstMsg && !isDefaultTitle(firstMsg)) {
		const t = firstMsg.trim().replace(/\s+/g, " ");
		return t.length > 30 ? `${t.slice(0, 30)}…` : t;
	}
	return conv.title || (host.lang === "zh" ? "新对话" : "New chat");
}
