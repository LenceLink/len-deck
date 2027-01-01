import { existsSync } from "node:fs";
import {
	getAgyCliDataDirs,
	getAgyMagpieDualRoute,
	hasAgyConversationDb,
	resolveAgyCliDataDirForModel,
	resolveAgyGeminiRoute,
} from "../../domains/agy-magpie-route.js";
import { discoverAgySkills } from "../../domains/engine-skill-config.js";
import type { BgServer, ServerMessage, UiContentBlock, UiMessage, UiThinkingBlock } from "../../protocol.js";
import type { DiscoveredSkill } from "../../skill-discovery.js";
import { normalizeAgySteerDelaySec } from "../../client-state.js";
import { AGY_DEFAULT_MODELS, probeAgy, stripAgyEnginePrefix } from "../drivers/agy.js";
import { findAgyConversationWorkspaces, findAgyTurnWatermark, isAgyOneShotTimerText } from "./agy-session-sync.js";
import type { UniversalConversation } from "../universal-types.js";
/** 工具调用期间暂存的元数据（供 agy / Claude 后台任务识别使用） */
export interface AgyToolCallMeta {
	name: string;
	summary?: string;
	command?: string;
	action?: string;
	taskId?: string;
	runInBackground?: boolean;
	description?: string;
	taskStopId?: string;
}
/** agy 默认模型表条目（与 UniversalSession.modelsMap 的值结构对齐） */
export interface AgyModelEntry {
	id: string;
	name: string;
	provider: string;
	vision: boolean;
	contextWindow?: number;
	credits?: string;
}
/** 是否为 agy 族引擎（含 quick / q 变体） */
export function isAgyEngineId(engineOrDriverId: string | undefined | null): boolean {
	return (
		engineOrDriverId === "agy" ||
		engineOrDriverId === "agy-acp" ||
		engineOrDriverId === "agy-quick" ||
		engineOrDriverId === "agy-q"
	);
}
/** 是否为 agy 编码模式引擎（agy / agy-acp） */
export function isAgyCodingEngineId(engineOrDriverId: string | undefined | null): boolean {
	return engineOrDriverId === "agy" || engineOrDriverId === "agy-acp";
}
/** 是否以 agy 开头的驱动 ID（含 agy-quick / agy-q） */
export function isAgyDriverId(driverId: string | undefined | null): boolean {
	return typeof driverId === "string" && driverId.startsWith("agy");
}
/** 是否为原生导入的 agy-* 镜像会话 ID */
export function isAgyMirrorConversationId(id: string): boolean {
	return id.startsWith("agy-");
}
/** 将驱动 ID 归一到引擎规则配置使用的引擎名（agy 或 pi） */
export function resolveEngineRuleEngineId(driverId: string): "agy" | "pi" {
	return isAgyDriverId(driverId) ? "agy" : "pi";
}
/** 判断指定 driverSessionId 是否已由原生 agy 驱动的长驻流实时接管 */
export function hasActiveAgyNativeSessionStream(
	driver: { id: string; hasActiveSessionStream?: (sid: string) => boolean },
	sessionId: string,
): boolean {
	if (!sessionId || driver.id !== "agy") return false;
	return driver.hasActiveSessionStream?.(sessionId) === true;
}
/** 读取 agy 专属插话设置（发送即插话开关与延迟秒数） */
export function resolveAgySteerSettings(host: {
	clientId: string;
	stateStore?: {
		getSettingsSnapshot(clientId: string): { agySteerOnSend?: boolean; agySteerDelaySec?: number } | undefined;
	};
}): {
	steerOnSend: boolean;
	delayMs: number;
} {
	const snap = host.stateStore?.getSettingsSnapshot(host.clientId);
	return {
		steerOnSend: snap?.agySteerOnSend ?? true,
		delayMs: Math.round(normalizeAgySteerDelaySec(snap?.agySteerDelaySec) * 1000),
	};
}
/** 是否应把当前引擎归属写入会话（仅空归属或同属 agy / agy-acp 编码模式时） */
export function shouldAdoptAgyConversationEngine(
	currentEngine: string | undefined,
	convEngine: string | undefined,
): boolean {
	return !convEngine || (isAgyCodingEngineId(currentEngine) && isAgyCodingEngineId(convEngine));
}
/** 是否为已绑定底层会话且需监听 agy transcript 的会话 */
export function shouldWatchAgyTranscript(
	driverId: string,
	conv: UniversalConversation | null | undefined,
	disposed: boolean,
): boolean {
	return isAgyCodingEngineId(driverId) && Boolean(conv?.driverSessionId) && !conv?.isEphemeral && !disposed;
}
/** 填充 agy 默认模型种子列表（AGY 路由下的模型默认支持识图，避免列表尚未动态刷新前前端误报不支持识图） */
export function seedDefaultAgyModels(modelsMap: Map<string, AgyModelEntry>, driverId: string): void {
	for (const d of AGY_DEFAULT_MODELS) {
		const canonicalId = `${driverId}/${d.id}`;
		const entry = { id: d.id, name: d.name, provider: driverId, vision: true };
		modelsMap.set(canonicalId, entry);
		modelsMap.set(d.id, entry);
	}
}
/** 计算 `(engine, driver, model)` 对应的 agy 路线槽位键（非 agy 返回空串） */
export function resolveAgyDriverRouteKey(
	engine: string | undefined,
	driverId: string,
	modelId: string | undefined,
): string {
	const isAgy = isAgyCodingEngineId(engine) || isAgyCodingEngineId(driverId);
	if (!isAgy) return "";
	return resolveAgyGeminiRoute(stripAgyEnginePrefix(modelId ?? "")).routeKey;
}
/** 检测不到 agy CLI 时向客户端发出安装提示 */
export function notifyAgyAvailability(host: {
	disposed: boolean;
	emitNotice(level: "info" | "warning" | "error", text: string, textEn: string): void;
}): void {
	void probeAgy().then((probe) => {
		if (!probe.installed && !host.disposed) {
			host.emitNotice(
				"warning",
				"未检测到 Antigravity CLI (agy)。请先安装 agy 并完成登录。",
				"Antigravity CLI (agy) not found; please install agy and log in.",
			);
		}
	});
}
/** 将 agy 原生技能合并进通用技能发现结果（按名称去重） */
export function appendAgyDiscoveredSkills(out: DiscoveredSkill[], cwd: string): void {
	for (const agySk of discoverAgySkills({ cwd })) {
		if (!out.some((s) => s.name.toLowerCase() === agySk.name.toLowerCase())) {
			out.push({
				name: agySk.name,
				description: agySk.description,
				filePath: agySk.filePath,
				dirPath: agySk.dirPath,
				source: "custom",
				scope: agySk.scope === "project" ? "project" : "global",
			});
		}
	}
}
/** 查找原生 agy-* 会话在 agy 全局工作区索引中对应的会话与工作区 */
export function findAgyMirrorConversationInWorkspaces(
	id: string,
	currentCwd: string,
	store: {
		loadConversation(cwd: string, id: string): UniversalConversation | null | undefined;
		listConversationSummaries(cwd: string): unknown;
	},
): { ws: string; conv: UniversalConversation } | null {
	const workspaces = findAgyConversationWorkspaces(id.slice(4));
	for (const ws of workspaces) {
		if (!ws || ws === currentCwd || !existsSync(ws)) continue;
		let found = store.loadConversation(ws, id);
		if (!found) {
			store.listConversationSummaries(ws);
			found = store.loadConversation(ws, id);
		}
		if (found) return { ws, conv: found };
	}
	return null;
}
/** 按 agy 全局工作区索引解析原生 agy-* 会话所属工作区路径 */
export function findAgyMirrorWorkspacePath(
	id: string,
	store: {
		loadConversation(cwd: string, id: string): UniversalConversation | null | undefined;
		listConversationSummaries(cwd: string): unknown;
	},
): string | null {
	for (const ws of findAgyConversationWorkspaces(id.slice(4))) {
		if (!ws || !existsSync(ws)) continue;
		if (store.loadConversation(ws, id)) return ws;
		store.listConversationSummaries(ws);
		if (store.loadConversation(ws, id)) return ws;
		return ws;
	}
	return null;
}
/** agy 工具后台任务辅助函数所需的最小宿主视图 */
export interface AgyBgToolHost {
	cwd: string;
	agyBgTasks: Map<string, BgServer>;
	agyOneShotTimers: Set<string>;
	pushLocalBgTasksChanged(): void;
	ensureAgyBgPoll(): void;
}
/** agy 工具转后台时按需启动 transcript 后台任务轮询（原生长驻流接管时跳过防双源争权） */
export function maybeStartAgyBgPollForTool(
	host: AgyBgToolHost,
	turnDriver: { id: string; hasActiveSessionStream?: (sid: string) => boolean },
	toolName: string,
	conv: UniversalConversation,
	turnDriverSessionId?: string | null,
): void {
	if (toolName !== "run_command" && toolName !== "schedule") return;
	if (!isAgyEngineId(turnDriver.id)) return;
	const activeNativeSid = conv.driverSessionId || turnDriverSessionId || "";
	if (!hasActiveAgyNativeSessionStream(turnDriver, activeNativeSid)) {
		host.ensureAgyBgPoll();
	}
}
/**
 * 处理工具流式输出中出现的 agy 转后台任务通知（onToolUpdate）。
 * 返回 true 表示已匹配到后台任务标记（调用方需标记等待新一步锚点）。
 */
export function onAgyToolUpdateBackgroundTask(
	host: AgyBgToolHost,
	conv: UniversalConversation,
	toolName: string,
	callId: string,
	safeText: string,
	meta: AgyToolCallMeta | undefined,
): boolean {
	const bgUpdateMatch =
		/^(?:Created At:[^\r\n]*\r?\n)?Tool is running as a background task with task id:\s*([^\s\r\n]+)/i.exec(
			safeText.trimStart(),
		);
	if (!bgUpdateMatch?.[1]) return false;
	const taskId = bgUpdateMatch[1].replace(/[.,;]+$/, "");
	if (!conv.driverSessionId || taskId.startsWith(`${conv.driverSessionId}/task-`)) {
		if (isAgyOneShotTimerText(safeText)) {
			host.agyOneShotTimers.add(taskId);
		}
		const logMatch = /Task logs are available at:\s*(?:file:\/\/)?([^\s\r\n"']+?\.log)/i.exec(safeText);
		const existing = host.agyBgTasks.get(taskId);
		if (!existing) {
			host.agyBgTasks.set(taskId, {
				taskId,
				kind: "job",
				name: meta?.summary || meta?.command || meta?.name || toolName,
				command: meta?.command,
				since: Date.now(),
				status: "agy-readonly",
				origin: conv.id,
				originTitle: conv.title || undefined,
				originCwd: host.cwd,
				logPath: logMatch?.[1],
			});
			host.pushLocalBgTasksChanged();
		} else if ((!existing.logPath && logMatch?.[1]) || (!existing.command && meta?.command)) {
			host.agyBgTasks.set(taskId, {
				...existing,
				name: meta?.summary || existing.name,
				command: existing.command || meta?.command,
				logPath: existing.logPath || logMatch?.[1],
			});
			host.pushLocalBgTasksChanged();
		}
	}
	return true;
}
/** 识别 agy 转后台任务与 manage_task / Bash / TaskStop 等工具结束结果，同步到 BgTasksModal */
export function onAgyToolEndBackgroundTask(
	host: AgyBgToolHost,
	conv: UniversalConversation,
	text: string,
	meta: AgyToolCallMeta,
): void {
	const bgMatch =
		/^(?:Created At:[^\r\n]*\r?\n)?Tool is running as a background task with task id:\s*([^\s\r\n]+)/i.exec(
			text.trimStart(),
		);
	if (bgMatch?.[1]) {
		const taskId = bgMatch[1].replace(/[.,;]+$/, "");
		if (!conv.driverSessionId || taskId.startsWith(`${conv.driverSessionId}/task-`)) {
			if (isAgyOneShotTimerText(text)) {
				host.agyOneShotTimers.add(taskId);
			}
			const logMatch = /Task logs are available at:\s*(?:file:\/\/)?([^\s\r\n"']+?\.log)/i.exec(text);
			host.agyBgTasks.set(taskId, {
				taskId,
				kind: "job",
				name: meta.summary || meta.name,
				command: meta.command,
				since: Date.now(),
				status: "agy-readonly",
				origin: conv.id,
				originTitle: conv.title || undefined,
				originCwd: host.cwd,
				logPath: logMatch?.[1],
			});
			host.pushLocalBgTasksChanged();
		}
	} else if (meta.name === "manage_task" && meta.action === "kill" && meta.taskId) {
		let deleted = host.agyBgTasks.delete(meta.taskId);
		if (deleted) host.agyOneShotTimers.delete(meta.taskId);
		if (!deleted && !meta.taskId.includes("/")) {
			const suffix = `/${meta.taskId}`;
			for (const existingTid of [...host.agyBgTasks.keys()]) {
				if (
					existingTid.endsWith(suffix) &&
					(!conv.driverSessionId || existingTid.startsWith(`${conv.driverSessionId}/`))
				) {
					host.agyBgTasks.delete(existingTid);
					host.agyOneShotTimers.delete(existingTid);
					deleted = true;
				}
			}
		}
		if (deleted) {
			host.pushLocalBgTasksChanged();
		}
	} else if (meta.name === "Bash" || meta.name === "bash") {
		const claudeBgMatch =
			/Command running in background with ID:\s*([^\s.,;]+)|"backgroundTaskId"\s*:\s*"([^"]+)"/i.exec(text);
		const bgTaskId = claudeBgMatch?.[1] || claudeBgMatch?.[2];
		if (bgTaskId) {
			const outFileMatch = /Output file:\s*([^\s\r\n]+)|"outputFilePath"\s*:\s*"([^"]+)"/i.exec(text);
			const logPath = outFileMatch?.[1] || outFileMatch?.[2];
			host.agyBgTasks.set(bgTaskId, {
				taskId: bgTaskId,
				kind: "job",
				name: meta.description || meta.command || meta.name,
				command: meta.command,
				since: Date.now(),
				status: "agy-readonly",
				origin: conv.id,
				originTitle: conv.title || undefined,
				originCwd: host.cwd,
				...(logPath ? { logPath } : {}),
			});
			host.pushLocalBgTasksChanged();
		}
	} else if ((meta.name === "TaskStop" || meta.name === "StopShell") && meta.taskStopId) {
		if (host.agyBgTasks.delete(meta.taskStopId)) {
			host.pushLocalBgTasksChanged();
		}
	} else if (meta.name === "TaskOutput" && meta.taskStopId) {
		if (!/"status"\s*:\s*"running"/i.test(text) && !/Status:\s*running/i.test(text)) {
			if (host.agyBgTasks.delete(meta.taskStopId)) {
				host.pushLocalBgTasksChanged();
			}
		}
	}
}
/** 识别 agy 后台任务终态 / 强制中断通知并从内存任务表移除 */
export function onAgyUserMessageChunkBgCleanup(
	host: AgyBgToolHost,
	conv: UniversalConversation,
	chunkText: string,
): void {
	const doneRe =
		/Task id "([^"]+)"\s+(?:finished|was cancel(?:l)?ed|cancel(?:l)?ed|failed|timed out|terminated|stopped|exited)|Task "([^"]+)"\s+(?:cancel(?:l)?ed|killed|stopped|terminated|finished)/gi;
	let doneMatch: RegExpExecArray | null;
	let bgChanged = false;
	while ((doneMatch = doneRe.exec(chunkText)) !== null) {
		const fid = doneMatch[1] || doneMatch[2];
		if (fid && host.agyBgTasks.delete(fid)) {
			host.agyOneShotTimers.delete(fid);
			bgChanged = true;
		}
	}
	// agy 重启或用户强制中断时会一次性停止该会话所有后台任务，通知本身不带 task id，需按会话清理
	if (/stopped due to (?:server restart|user force cancellation)/i.test(chunkText)) {
		for (const [tid, item] of host.agyBgTasks.entries()) {
			if (item.origin === conv.id || (conv.driverSessionId && tid.startsWith(`${conv.driverSessionId}/task-`))) {
				host.agyBgTasks.delete(tid);
				host.agyOneShotTimers.delete(tid);
				bgChanged = true;
			}
		}
	}
	if (bgChanged) host.pushLocalBgTasksChanged();
}
/**
 * 双路目录隔离下，若 agy 会话在「官方 ↔ Magpie」跨路切换导致目标目录缺少底层会话库，
 * 则清除旧底层会话并标记上下文重建（保留 lastModel 供后续路线判定）。
 */
export function resetAgyCrossRouteSession(
	driverId: string,
	conv: UniversalConversation,
	model: string | undefined,
	clearDriverSession: () => void,
): void {
	if (!getAgyMagpieDualRoute() || !isAgyCodingEngineId(driverId) || !conv.driverSessionId) return;
	const targetCliDir = resolveAgyCliDataDirForModel(stripAgyEnginePrefix(model ?? ""));
	if (hasAgyConversationDb(conv.driverSessionId, targetCliDir)) return;
	const existsInOtherRoute = getAgyCliDataDirs().some(
		(dir) => dir !== targetCliDir && hasAgyConversationDb(conv.driverSessionId!, dir),
	);
	if (!existsInOtherRoute) return;
	const prevLastModel = conv.lastModel;
	clearDriverSession();
	if (prevLastModel) conv.lastModel = prevLastModel;
	conv.pendingContextRebuild = true;
}
/** 向流式消息追加思考增量（agy 族记录块级时间，并在正文块末尾前插入/续写思考块） */
export function appendStreamingThinkingDelta(
	turn: {
		activeThinkingBlock?: UiThinkingBlock | null;
		pendingThinkingBlock?: UiContentBlock | null;
		invocationAnchors: Array<{ anchorBlock: unknown }>;
	},
	sm: UiMessage,
	delta: string,
	opts: {
		driverId: string;
		finishActiveThinking: () => void;
		recordInvocationAnchor: (block: UiContentBlock) => void;
	},
): boolean {
	// 仅 agy 族（多步合并进同一条消息）记录块级开始/耗时；其它引擎沿用父消息时间
	const isAgyFamily = isAgyEngineId(opts.driverId);
	const lastBlock = sm.content.at(-1);
	if (lastBlock?.type === "thinking") {
		lastBlock.thinking += delta;
		if (isAgyFamily) turn.activeThinkingBlock = lastBlock as UiThinkingBlock;
		return false;
	}
	if (isAgyCodingEngineId(opts.driverId) && lastBlock?.type === "text") {
		// 正文块已占住末尾时，思考要插在它前面；同一段思考的后续 delta 必须续写进刚插入的那块，
		// 否则每个 delta 各插一块，一段思考被切成碎片（卡片标题只剩半个单词）。
		// 指针仅在仍紧贴末尾正文块时生效：换了流式消息、中间插了工具/hook 块或已开始吐正文都会校验不过，
		// 退化成原来的「新建一块」，不会把两段不同步骤的思考错并。
		const pendingThinking = turn.pendingThinkingBlock;
		if (pendingThinking?.type === "thinking" && sm.content.at(sm.content.length - 2) === pendingThinking) {
			pendingThinking.thinking += delta;
			if (isAgyFamily) turn.activeThinkingBlock = pendingThinking as UiThinkingBlock;
		} else {
			opts.finishActiveThinking();
			const thinkingBlock: UiThinkingBlock = {
				type: "thinking",
				thinking: delta,
				...(isAgyFamily ? { timestamp: Date.now() } : {}),
			};
			sm.content.splice(sm.content.length - 1, 0, thinkingBlock);
			turn.pendingThinkingBlock = thinkingBlock;
			if (isAgyFamily) turn.activeThinkingBlock = thinkingBlock;
			// 若当前步锚点正好指在刚到达的 text 块上，将锚点前移至新插在前面的 thinking 块
			const latestAnchor = turn.invocationAnchors[turn.invocationAnchors.length - 1];
			if (latestAnchor && latestAnchor.anchorBlock === lastBlock) {
				latestAnchor.anchorBlock = thinkingBlock;
			}
		}
		return true;
	}
	opts.finishActiveThinking();
	const thinkingBlock: UiThinkingBlock = {
		type: "thinking",
		thinking: delta,
		...(isAgyFamily ? { timestamp: Date.now() } : {}),
	};
	sm.content.push(thinkingBlock);
	if (isAgyFamily) turn.activeThinkingBlock = thinkingBlock;
	opts.recordInvocationAnchor(thinkingBlock);
	return false;
}
/** 子代理消息追加思考增量（agy 族记录块级时间与活动块指针） */
export function appendSubagentThinkingDelta(
	msg: UiMessage,
	delta: string,
	recordTimestamps: boolean,
	finishPrev: () => void,
	setActive: (block: UiThinkingBlock) => void,
): void {
	const lastBlock = msg.content.at(-1);
	if (lastBlock?.type === "thinking") {
		lastBlock.thinking += delta;
		if (recordTimestamps) setActive(lastBlock as UiThinkingBlock);
		return;
	}
	finishPrev();
	const thinkingBlock: UiThinkingBlock = {
		type: "thinking",
		thinking: delta,
		...(recordTimestamps ? { timestamp: Date.now() } : {}),
	};
	msg.content.push(thinkingBlock);
	if (recordTimestamps) setActive(thinkingBlock);
}
/** 外部模型变化同步所需的最小宿主视图 */
export interface AgyExternalModelHost {
	disposed: boolean;
	activeConvId: string;
	isStreaming: boolean;
	turnConvId: string | null;
	currentModel: string;
	thinkingLevel: string;
	restoreConversationModel(conv: UniversalConversation, opts?: { silent?: boolean }): Promise<void>;
	flushSnapshot(forceFull?: boolean): void;
}
/** 外部交互消框所需的最小宿主视图 */
export interface AgyExternalInteractionHost {
	cwd: string;
	approvalCoordinator: {
		resolve(
			id: string,
			decision: "approve" | "edit" | "deny",
			editedParams?: Record<string, unknown>,
			reason?: string,
		): boolean;
	};
	pendingQuestions: Map<string, unknown>;
	convCwdFor(convId: string): string;
	emitConvEvent(cwd: string, convId: string, msg: ServerMessage, opts?: { local?: boolean }): void;
	emitQuestionQueue(): void;
	pushSessionsForCwd(cwd: string): Promise<void> | void;
	notifyPeerViewers?: (cwd: string, convId: string) => void;
}
/** 外部原生会话/transcript 同步导致活跃会话 lastModel 变化时，同步当前模型与思考强度 */
export function onAgyExternalModelChanged(host: AgyExternalModelHost, conv: UniversalConversation): void {
	if (host.disposed || host.activeConvId !== conv.id) return;
	if (host.isStreaming && host.turnConvId && host.turnConvId !== conv.id) return;
	const prevModel = host.currentModel;
	const prevThinking = host.thinkingLevel;
	void host
		.restoreConversationModel(conv, { silent: true })
		.then(() => {
			if (host.disposed || host.activeConvId !== conv.id) return;
			if (host.currentModel !== prevModel || host.thinkingLevel !== prevThinking) {
				host.flushSnapshot(true);
			}
		})
		.catch(() => {});
}
/** 外部原生会话交互已在终端侧处理或旁观结束时同步消框 */
export function onAgyExternalInteractionResolved(
	host: AgyExternalInteractionHost,
	convId: string,
	requestId: string,
	kind: "approval" | "question",
): void {
	if (kind === "approval") {
		host.approvalCoordinator.resolve(`ua-${requestId}`, "deny", undefined, "resolved externally");
		return;
	}
	const id = `uq-${requestId}`;
	if (host.pendingQuestions.delete(id)) {
		const retractedMsg: ServerMessage = { type: "question_retracted", id };
		const targetCwd = host.convCwdFor(convId);
		host.emitConvEvent(targetCwd, convId, retractedMsg, { local: true });
		host.emitQuestionQueue();
		void Promise.resolve(host.pushSessionsForCwd(host.cwd)).catch(() => {});
		host.notifyPeerViewers?.(targetCwd, convId);
	}
}
/** 锁定本轮 agy transcript 水位上界（供收尾后 350/1000/2500ms 补刷使用，防止误并入后续唤醒步） */
export function syncAgyTurnWatermark(
	conv: UniversalConversation,
	turnDriver: {
		id: string;
		getProjectionMaxStepIndex?: (sessionId: string) => number;
	},
	finalText: string,
	lastStepUsage:
		{ inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number } | undefined,
	turnMaxStepRef: { value: number },
): void {
	if (!isAgyEngineId(turnDriver.id) || !conv.driverSessionId || conv.isEphemeral) return;
	const prevSyncedStep = typeof conv.agySyncedStep === "number" ? conv.agySyncedStep : -1;
	const driverMaxStep =
		turnDriver.id === "agy" && typeof turnDriver.getProjectionMaxStepIndex === "function"
			? turnDriver.getProjectionMaxStepIndex(conv.driverSessionId)
			: -1;
	const transcriptWatermark = findAgyTurnWatermark(conv.driverSessionId, {
		lastAssistantText: finalText,
		lastStepUsage,
		minStepIndex: prevSyncedStep,
	});
	conv.agySyncedStep = Math.max(prevSyncedStep, transcriptWatermark, driverMaxStep);
	// 仅当水位线确实向前推进时才锁定上界；
	// 若 transcript 尚滞后导致水位停留在旧值，保持 -1 避免 350/1000/2500ms 补刷被旧水位截断。
	if (conv.agySyncedStep > prevSyncedStep) {
		turnMaxStepRef.value = conv.agySyncedStep;
	}
}
/** 轮次收尾后为 agy 会话挂 transcript 监听；非原生单流引擎额外延迟 300ms 做一次唤醒同步 */
export function watchAgyTurnEnd(
	host: {
		disposed: boolean;
		watchAgyTranscript(conv: UniversalConversation, cwd: string): void;
		syncAgyWakeupForConv(conv: UniversalConversation, cwd: string, force?: boolean): boolean;
	},
	conv: UniversalConversation,
	turnDriverId: string,
	cwd: string,
): void {
	if (!isAgyEngineId(turnDriverId) || !conv.driverSessionId || conv.isEphemeral || host.disposed) return;
	host.watchAgyTranscript(conv, cwd);
	if (turnDriverId !== "agy") {
		const postTimer = setTimeout(() => host.syncAgyWakeupForConv(conv, cwd), 300);
		postTimer.unref?.();
	}
}
