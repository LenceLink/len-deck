import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isPseudoClientId } from "../client-id-utils.js";
import { resolveDataDir } from "../data-dir.js";
import { assertEngineWorkspaceSupported } from "../sandbox-engines.js";
import { SessionRetiredError } from "../session-turns.js";
import { parseSlash } from "../slash-commands.js";
import { readSkillInstruction } from "../skill-discovery.js";
import { startTurnTiming } from "../turn-timing.js";
import { isDefaultTitle } from "../domains/session-common.js";
import { startTurnDiffCapture } from "../domains/turn-diff.js";
import {
	scanAtMentions,
	createAttachmentUiMessages,
	formatPromptWithSkills,
	materializeUploads,
} from "../domains/attachments.js";
import { createQueuedEntry } from "../queue-utils.js";
import { clampThinkingLevelToAvailable } from "../model-admin.js";
import { formatMessageModelForEngine } from "./universal-model-stats.js";
import { buildRebuiltContext } from "./universal-context-rebuild.js";
import { isAgyCodingEngineId, isAgyEngineId } from "./agy/agy-session-helpers.js";
import { resetAgyCrossRouteSession, shouldAdoptAgyConversationEngine } from "./agy/agy-session-helpers.js";
import * as universalDelivery from "./universal-delivery-host.js";
import { buildPromptEventSink } from "./universal-prompt-sink.js";
import { restoreConversationPermissionMode } from "./permission-mode-state.js";
import type { PromptAttachment, UiMessage } from "../protocol.js";
import type { UniversalConversation } from "./universal-types.js";
import { createLogger, updateLogContext, withLogContext } from "../logger.js";

const runnerLog = createLogger("universal-session");
import type {
	SteeringQueueItem,
	UniversalPromptCallOpts,
	UniversalPromptRunnerHost,
	UniversalTurn,
} from "./universal-prompt-types.js";

/**
 * 执行一轮 Universal prompt：门禁/排队/斜杠命令/轮次建立/事件 sink/驱动投递/错误收尾。
 */
export async function runUniversalPrompt(
	host: UniversalPromptRunnerHost,
	text: string,
	attachments?: PromptAttachment[],
	_queue?: boolean,
	targetConvOrTurnId: UniversalConversation | string = host.activeConv,
	rebuiltContext = "",
	opts?: UniversalPromptCallOpts,
): Promise<void> {
	const targetConv = typeof targetConvOrTurnId === "string" ? host.activeConv : targetConvOrTurnId;
	// 在回合入口绑定 AsyncLocalStorage 日志上下文，内部所有 logger 与 console.* 自动携带关键参数
	return withLogContext(
		{
			convId: targetConv.id,
			engine: targetConv.engine || host.engine,
			...(targetConv.driverSessionId ? { sid: targetConv.driverSessionId } : {}),
		},
		() => runUniversalPromptInner(host, text, attachments, _queue, targetConvOrTurnId, rebuiltContext, opts),
	);
}

async function runUniversalPromptInner(
	host: UniversalPromptRunnerHost,
	text: string,
	attachments?: PromptAttachment[],
	_queue?: boolean,
	targetConvOrTurnId: UniversalConversation | string = host.activeConv,
	rebuiltContext = "",
	opts?: UniversalPromptCallOpts,
): Promise<void> {
	const clientTurnId = typeof targetConvOrTurnId === "string" ? targetConvOrTurnId : opts?.clientTurnId;
	const targetConv = typeof targetConvOrTurnId === "string" ? host.activeConv : targetConvOrTurnId;
	// 记录本轮真正发起请求的 Web 客户端 ID；伪客户端（定时任务/代理）留空，确保无归属来源不触发提醒
	targetConv.lastTurnClientId = isPseudoClientId(host.clientId ?? "") ? undefined : host.clientId;
	const effectiveCwd = opts?.cwd || host.cwd;
	const isBgStart = Boolean(opts?.background && host.driverFactory);
	const gateOpts = { ...opts, clientTurnId, queue: _queue };
	const cancelTicket = () => {
		if (opts?.deliveryTicket) opts.deliveryTicket.accepted = false;
	};
	const requeueIfSkipped = () => {
		const ticket = opts?.deliveryTicket;
		if (ticket) ticket.accepted = false;
		if (host.disposed) return;
		if (opts?.requeueEntry) {
			host.unshiftFollowUpQueue(targetConv.id, [opts.requeueEntry]);
			if (host.activeConvId === targetConv.id) host.flushSnapshot(true);
			else host.notifyPeerViewers?.(effectiveCwd, targetConv.id);
			return;
		}
		if (!ticket) {
			const payload = universalDelivery.buildParkedPromptPayload(
				attachments,
				rebuiltContext,
				effectiveCwd,
				gateOpts,
				isBgStart,
			);
			host.deliveryGate.parkPrompt(targetConv, text, attachments, payload);
		}
	};
	assertEngineWorkspaceSupported(host.sandboxes, effectiveCwd, host.engine);
	const modeNow = host.deliveryGate.modeOf(targetConv, opts?.ignoreCompaction === true);
	if (modeNow === "gated" || modeNow === "closed") {
		host.deliveryGate.handleGatedPrompt(targetConv, text, attachments, modeNow, effectiveCwd, rebuiltContext, gateOpts);
		return;
	}
	host.clearDeferredFollowUpTimer(targetConv.id);
	const generation = host.projectGeneration;
	// 纯只读本地查询斜杠命令不修改对话流，流式生成期间也直接执行而不中断正在输出的回合
	const preSlash = parseSlash(text);
	if (
		preSlash &&
		new Set(["usage", "help", "?", "", "copy", "resume"]).has(preSlash.name) &&
		!host.driver.handlesNativeSlashCommand?.(preSlash.name)
	) {
		const handled = await host.slash.exec(preSlash.name, preSlash.args);
		if (handled) return;
	}
	// 流式期间也先展开本地 skill: 指令，避免原始 /skill:xxx 文本被直接当作 steer 注入底层引擎
	if (preSlash && preSlash.name.startsWith("skill:")) {
		const skillName = preSlash.name.slice(6);
		const skills = await host.collectUniversalSkills();
		if (host.disposed) return cancelTicket();
		const found = skills.find(
			(s) =>
				s.name.toLowerCase() === skillName.toLowerCase() ||
				`skill:${s.name}`.toLowerCase() === preSlash.name.toLowerCase(),
		);
		if (found) {
			const instruction = readSkillInstruction(found.filePath);
			text = instruction
				? `[Skill: ${found.name}]\n${instruction}\n\n[User Prompt]\n${preSlash.args || "执行此技能"}`
				: preSlash.args || text;
		}
	}
	// /subagent 派发独立子代理会话，流式期间也直接执行而不误走 steer 注入
	if (preSlash && (preSlash.name === "subagent" || preSlash.name.startsWith("subagent:"))) {
		const type = preSlash.name.startsWith("subagent:") ? preSlash.name.slice(9) : "general";
		const subPrompt = preSlash.args.trim();
		if (!subPrompt) {
			host.emitNotice(
				"warning",
				"请提供子代理的任务指令，如 /subagent 探索当前代码库",
				"Please provide a prompt for the subagent, e.g. /subagent explore code repository",
			);
			return;
		}
		try {
			const { convId } = await host.spawnSubagent(subPrompt, type, host.cwd);
			const dispatchNow = Date.now();
			const dispatchConv = targetConv;
			if (dispatchConv) {
				dispatchConv.messages.push({
					id: `u-${dispatchNow}-${randomUUID().slice(0, 6)}`,
					role: "user",
					content: [{ type: "text", text }],
					timestamp: dispatchNow,
				});
				dispatchConv.updatedAt = dispatchNow;
				const wasUnpersisted = host.unpersistedConvIds.delete(dispatchConv.id);
				if (!dispatchConv.isEphemeral) {
					await host.store.saveConversation(host.cwd, dispatchConv);
				}
				if (wasUnpersisted) {
					void host.refreshSessions();
				}
				host.flushSnapshot();
			}
			host.emitNotice(
				"info",
				`已派发子代理（ID: ${convId.slice(0, 8)}），可在左侧对话列表查看其流式进展`,
				`Spawned subagent (${convId.slice(0, 8)}). Track its progress in the left conversation list`,
			);
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err);
			host.emitNotice("error", `派发子代理失败: ${msg}`, `Failed to spawn subagent: ${msg}`);
		}
		return;
	}
	if (!host.isConvStreamingLocal(targetConv.id)) {
		const peerOwner = host.findStreamingPeer?.(host.cwd, targetConv.id);
		if (peerOwner) {
			host.sessionDrafts.delete(targetConv.id);
			const result = await peerOwner.promptFromPeer(targetConv.id, text, attachments, _queue);
			if (result === "queued") {
				host.emitNotice(
					"info",
					"已加入排队，将在当前回复生成完成后自动发送",
					"Queued — will send after current response settles",
				);
			} else if (result === "abort_and_prompt") {
				host.emitNotice(
					"info",
					"正在插队，中断当前生成并提交新问题...",
					"Steering: aborting current turn and submitting prompt...",
				);
			}
			host.flushSnapshot(true);
			return;
		}
	}
	if (!isBgStart && host.bgTurns.has(targetConv.id) && host.driverFactory) {
		if (host.isStreaming && host.turn && host.turnConvId !== targetConv.id) {
			host.detachForegroundTurnToBg(host.cwd, false);
		}
		host.attachBgTurnToForeground(targetConv.id);
	}
	if (!isBgStart && host.isStreaming) {
		if (host.turnConvId && host.turnConvId !== targetConv.id && host.driverFactory) {
			// 切到同项目其他会话发送消息时，将原正在生成的会话挂入后台继续跑，不中断原会话
			host.detachForegroundTurnToBg(host.cwd);
		} else {
			const agySteer = host.resolveAgySteerSettings();
			// 保守引擎（如 codebuddy-acp）通过驱动能力声明"默认排队"，不依赖 agy 专属设置项名，也不硬编码引擎名
			const steerAsQueueByCapability = host.driver?.capabilities?.steerAsQueue === true;
			const forceFollowUp =
				_queue === true || (isAgyEngineId(host.engine) && !agySteer.steerOnSend) || steerAsQueueByCapability;
			if (forceFollowUp) {
				host.sessionDrafts.delete(targetConv.id);
				const entry = createQueuedEntry(text, { attachments });
				host.pushFollowUpQueue(targetConv.id, entry);
				host.flushSnapshot(true);
				host.emitNotice(
					"info",
					"已加入排队，将在当前回复生成完成后自动发送",
					"Queued — will send after current response settles",
				);
				return;
			}
			const steerCrossRoute =
				host.turn &&
				host.resolveDriverSlotKey(host.turn.cwd, host.turn.model) !==
					host.resolveDriverSlotKey(effectiveCwd, targetConv.lastModel || host.currentModel);
			if (host.turn && typeof host.driver.steerTurn === "function" && !steerCrossRoute) {
				host.sessionDrafts.delete(targetConv.id);
				const activeTurn = host.turn;
				const base = createQueuedEntry(text, { attachments });
				const delayMs = agySteer.delayMs;
				const item: SteeringQueueItem = {
					id: base.id,
					text: base.text,
					attachments: base.attachments,
					createdAt: base.createdAt ?? Date.now(),
					committed: false,
					timer: null,
				};
				activeTurn.steeringQueue.push(item);
				if (delayMs <= 0) {
					void host.commitSteerItem(activeTurn, item.id);
				} else {
					item.timer = setTimeout(() => {
						void host.commitSteerItem(activeTurn, item.id);
					}, delayMs);
					item.timer.unref?.();
					host.flushSnapshot(true);
				}
				return;
			}
			host.emitNotice(
				"info",
				"正在插队，中断当前生成并提交新问题...",
				"Steering: aborting current turn and submitting prompt...",
			);
			await host.abort();
		}
	}

	const slash = parseSlash(text);
	if (slash) {
		// Native CLI commands (e.g. Claude Code's /compact, /init, skills) go to the engine verbatim.
		if (!host.driver.handlesNativeSlashCommand?.(slash.name)) {
			const handled = await host.slash.exec(slash.name, slash.args);
			if (handled) return;
		}
	}

	if (host.disposed) return cancelTicket();
	if (!isBgStart) {
		if (host.switchingProject || host.abortPromise || generation !== host.projectGeneration) {
			requeueIfSkipped();
			return;
		}
		if (host.activeConv !== targetConv) {
			requeueIfSkipped();
			return;
		}
		if (host.pendingModelRestoreConvId === targetConv.id) {
			host.pendingModelRestoreConvId = null;
			await host.restoreConversationModel(targetConv);
			if (
				host.switchingProject ||
				host.disposed ||
				host.abortPromise ||
				generation !== host.projectGeneration ||
				host.activeConv !== targetConv
			) {
				requeueIfSkipped();
				return;
			}
		}
	}
	if (host.pendingResumeConvId === targetConv.id) {
		host.pendingResumeConvId = null;
	}
	if (isAgyCodingEngineId(host.driver.id) && targetConv.driverSessionId && !targetConv.isEphemeral) {
		host.syncAgyWakeupForConv(targetConv, effectiveCwd);
	}
	// 真的发消息才算「项目最近对话」：左栏项目排序只认这个，浏览/切换不刷新
	if (!isBgStart) {
		if (typeof host.stateStore?.remember === "function") host.stateStore.remember(host.clientId, host.cwd);
		void host.pushProjects().catch(() => {});
		host.isStreaming = true;
	}
	const conv = targetConv;
	// 启动新回合时强制重置 turnTiming，避免上一轮未正常收尾残留旧 startedAt 污染本轮耗时与 TTFT
	startTurnTiming(conv, Date.now(), true);
	const convModelId = host.normalizeModelForCurrentDriver(host.resolveConversationModelId(conv));
	const convModelAllowed =
		Boolean(convModelId) &&
		!(host.dynamicModelsLoaded && host.modelsMap && host.modelsMap.size > 0 && !host.modelsMap.has(convModelId));
	// 已有会话（或已手动设置 lastModel）优先以会话自身模型为准，防止跨会话/后台切回残留串台模型
	const turnModel = convModelAllowed ? convModelId : host.currentModel;
	if (!isBgStart && turnModel && host.currentModel !== turnModel) {
		host.currentModel = turnModel;
	}
	if (!isBgStart) {
		// 发消息前按 (cwd, routeKey) 切换或复用同标签页的常驻 driver 槽
		host.switchDriverSlot(effectiveCwd, turnModel, conv);
	}
	const turnDriver = isBgStart ? universalDelivery.guardDriver(host.driverFactory!(effectiveCwd)) : host.driver;
	// 本轮实际使用的思考强度：已有会话优先以 conv.lastThinking 为准并按本轮模型支持范围对齐，防止串台
	const rawTurnThinking = conv.lastThinking || host.thinkingLevel;
	const turnSupportedThinking = host.getAvailableThinkingLevels(turnModel);
	const turnThinking =
		turnSupportedThinking.length > 0
			? clampThinkingLevelToAvailable(rawTurnThinking, turnSupportedThinking)
			: rawTurnThinking;
	if (!isBgStart && turnThinking && host.thinkingLevel !== turnThinking) {
		host.thinkingLevel = turnThinking;
	}
	const hasNoUserMessagesAtStart = !conv.messages.some((m) => m.role === "user");
	const turn: UniversalTurn = {
		conv,
		cwd: effectiveCwd,
		model: turnModel,
		thinking: turnThinking,
		driver: turnDriver,
		driverSessionId: conv.driverSessionId ?? null,
		isFirstTurn: hasNoUserMessagesAtStart,
		contextWindow: host.resolveCurrentModelContextWindow(),
		firstTokenAt: null,
		segStartAt: null,
		segLastAt: null,
		activeGenMs: 0,
		driverTtftMs: undefined,
		driverGenDurationMs: undefined,
		liveCostUSD: undefined,
		streamChunkCount: 0,
		inToolWait: false,
		streamingMessage: null,
		streamingThinking: "",
		streamingText: "",
		pendingToolResults: [],
		steeringQueue: [],
		turnDiffCapture: null,
		userMessageId: undefined,
		turnDiffAnchorUserMessageId: undefined,
		userPreview: undefined,
		planTouched: false,
		planVersionAtStart: host.convStateStore.getPlanVersion(conv.id),
		invocationAnchors: [],
		awaitingInvocationAnchor: true,
		pendingThinkingBlock: null,
		activeThinkingBlock: null,
	};
	if (isBgStart) {
		host.bgTurns.set(conv.id, turn);
		// 后台续跑轮开始也要推列表：客户端切走后只能靠 conversations 帧判断运行态，
		// 缺了开始帧，结束帧就没有可配对的边沿（完成铃声 / 未读都不会触发）。
		void host.refreshSessions();
	} else {
		host.turn = turn;
		host.turnConvId = conv.id;
	}
	const isForeground = () => host.turn === turn && !host.disposed;
	const isAlive = () => !host.disposed && (host.turn === turn || host.bgTurns.get(conv.id) === turn);
	const isCurrent = isAlive;
	const now = Date.now();
	runnerLog.info("turn_start", {
		convId: conv.id,
		sid: conv.driverSessionId || undefined,
		engine: conv.engine || turn.driver.id,
		cwd: turn.cwd,
		model: turn.model,
		isFg: !isBgStart,
		isFirstTurn: Boolean(turn.isFirstTurn),
	});

	try {
		const availableSkills = await host.collectUniversalSkills();
		if (!isCurrent()) return cancelTicket();
		const scanResult = scanAtMentions(text, turn.cwd, availableSkills, attachments ?? []);
		const effectiveAttachments = materializeUploads([...(attachments ?? []), ...scanResult.detectedAttachments], {
			clientId: host.clientId,
			dataDir: host.dataDir,
			maxInlineImageBytes: turnDriver.maxInlineImageBytes,
		});
		const finalPrompt = formatPromptWithSkills(text, scanResult.detectedSkills);

		const hasNoUserMessages = !conv.messages.some((m) => m.role === "user");
		let becamePersisted = false;
		if (isDefaultTitle(conv.title) && hasNoUserMessages && text.trim()) {
			const trimmed = text.trim().replace(/\s+/g, " ");
			const cleanTitle = trimmed.length > 30 ? `${trimmed.slice(0, 30)}…` : trimmed;
			conv.title = cleanTitle;
			if (host.stateStore) {
				host.stateStore.saveSessionTitle(turn.cwd, conv.id, cleanTitle);
			}
			if (host.unpersistedConvIds.delete(conv.id)) {
				becamePersisted = true;
			}
			if (!conv.isEphemeral) {
				await host.store.saveConversation(turn.cwd, conv);
			}
			void host.refreshSessions();
		}

		// 双路目录隔离下跨路切换导致底层会话库缺失时，断开旧底层会话并转上下文重建
		resetAgyCrossRouteSession(host.driver.id, conv, turn.model, () => {
			const prevLastModel = conv.lastModel;
			host.setDriverSessionId(conv, undefined);
			if (prevLastModel) conv.lastModel = prevLastModel;
		});

		const effectiveRebuiltContext =
			rebuiltContext ||
			(!conv.driverSessionId && conv.pendingContextRebuild && conv.messages.length > 0
				? buildRebuiltContext(conv.messages)
				: "");
		if (conv.pendingContextRebuild) conv.pendingContextRebuild = false;

		const userMsg: UiMessage = {
			id: `u-${now}-${randomUUID().slice(0, 6)}`,
			role: "user",
			content: [{ type: "text", text }],
			...(clientTurnId ? { clientTurnId } : {}),
			timestamp: now,
		};
		conv.messages.push(userMsg);
		turn.turnDiffAnchorUserMessageId = userMsg.id;
		if (turn.turnDiffCapture && Array.isArray(conv.turnDiffs)) {
			const diffIdx = conv.turnDiffs.findIndex((d) => d.turnId === turn.turnDiffCapture!.turnId);
			if (diffIdx !== -1 && conv.turnDiffs[diffIdx].anchorUserMessageId !== userMsg.id) {
				const nextDiffs = conv.turnDiffs.slice();
				nextDiffs[diffIdx] = { ...nextDiffs[diffIdx], anchorUserMessageId: userMsg.id };
				conv.turnDiffs = nextDiffs;
			}
		}
		const turnDiffId = `td-${now}-${randomUUID().slice(0, 6)}`;
		const turnDiffBackupRoot = join(resolveDataDir(host.dataDir), "turn-backups");
		turn.turnDiffCapture = startTurnDiffCapture(turn.cwd, conv.id, turnDiffId, turnDiffBackupRoot);
		turn.userMessageId = userMsg.id;
		turn.turnDiffAnchorUserMessageId = userMsg.id;
		turn.userPreview = text.trim().replace(/\s+/g, " ").slice(0, 80);

		if (effectiveAttachments.length > 0) {
			const attCards = createAttachmentUiMessages(effectiveAttachments, now, turn.cwd);
			for (let i = 0; i < attCards.length; i++) {
				const card = attCards[i]!;
				conv.messages.push(clientTurnId ? { ...card, clientTurnId, clientAttachmentIndex: i } : card);
			}
		}

		// 仅当会话未记录 engine，或在同属编码模式 agy / agy-acp 之间时更新归属，避免覆盖 agy-quick 与原生 agy 的原始归属
		if (shouldAdoptAgyConversationEngine(host.engine, conv.engine)) {
			conv.engine = host.engine;
		}
		conv.updatedAt = now;
		const newlyStarted = host.unpersistedConvIds.delete(conv.id) || becamePersisted;
		if (!conv.isEphemeral) {
			await host.store.saveConversation(turn.cwd, conv);
		}
		if (newlyStarted) {
			host.rememberEngineSession(conv);
			void host.refreshSessions();
		}

		host.sessionDrafts.delete(conv.id);

		const assistantMsgId = `a-${now}-${randomUUID().slice(0, 6)}`;
		const initStreamMsg: UiMessage = {
			id: assistantMsgId,
			role: "assistant",
			content: [],
			timestamp: now,
			model: formatMessageModelForEngine(turn.model, host.engine),
		};
		turn.streamingThinking = "";
		turn.streamingText = "";
		turn.streamingMessage = initStreamMsg;
		turn.pendingToolResults = [];
		if (isForeground()) {
			host.streamingThinking = "";
			host.streamingText = "";
			host.streamingMessage = initStreamMsg;
			host.pendingToolResults = turn.pendingToolResults;
			host.flushSnapshot();
		}
		// 前台已有会话发消息时也要推 conversations 帧：本端左栏只能靠它判断运行态，
		// 此前只通知了对端（notifyPeerViewers），本端一直停留在旧的 isStreaming=false / rowKind=history，
		// 整个流式期间左栏都没有运行态（新建会话已在 newlyStarted 分支推过，后台轮次在启动处推过）。
		if (!isBgStart && !newlyStarted) {
			void host.refreshSessions();
		}
		host.notifyPeerViewers?.(turn.cwd, conv.id, { conv, refreshSessions: true });

		if (conv.driverSessionId) {
			await turnDriver.resumeSession(conv.driverSessionId);
			if (!isCurrent()) return cancelTicket();
			turn.driverSessionId = conv.driverSessionId;
		} else {
			const sid = await turnDriver.createSession();
			if (!isCurrent()) return cancelTicket();
			turn.driverSessionId = sid || null;
			host.setDriverSessionId(conv, sid);
			if (!conv.isEphemeral) {
				await host.store.saveConversation(turn.cwd, conv);
			}
		}
		updateLogContext({
			...(turn.driverSessionId ? { sid: turn.driverSessionId } : {}),
			driverId: turnDriver.id,
		});

		const sink = buildPromptEventSink(host, { turn, conv, turnDriver, isForeground });

		try {
			// 发请求前唯一强对齐门禁：无论前台复用还是 isBgStart 独立 driver，均确保底层模型与思考强度与本轮一致
			await host.applyTurnModel(turn, turnDriver, isForeground);
			if (turn.thinking && typeof turnDriver.setThinkingLevel === "function") {
				turnDriver.setThinkingLevel(turn.thinking);
			}
			if (isBgStart) {
				restoreConversationPermissionMode(host.permModeCtx(turnDriver), conv);
			}
			// Must return: async sink methods (onApprovalRequest wiring, future ones) rely on
			// the value/promise; the original form swallowed it, so callers waited forever.
			const guardedSink = host.guardSink(sink, isCurrent);
			await universalDelivery.sendTurnPrompt(
				turnDriver,
				effectiveRebuiltContext
					? `${effectiveRebuiltContext}\n\n[Current User Message (edited & resent — respond directly to this message)]\n${finalPrompt}`
					: finalPrompt,
				effectiveAttachments,
				guardedSink,
				conv,
			);
		} catch (err: unknown) {
			if (err instanceof SessionRetiredError && opts?.deliveryTicket) {
				opts.deliveryTicket.accepted = false;
				host.finalizeTurn(undefined, turn, { errorMessage: err.message, stopReason: "error" });
				return;
			}
			if (!isCurrent()) return cancelTicket();
			const msg = err instanceof Error ? err.message : String(err);
			if (isForeground()) {
				host.emitNotice("error", `驱动执行异常: ${msg}`, `Driver execution error: ${msg}`);
			}
			if (clientTurnId && !opts?.deliveryTicket) {
				universalDelivery.notifyPromptRejected(host, conv.id, clientTurnId, text);
			}
			host.finalizeTurn(undefined, turn, { errorMessage: `驱动执行异常: ${msg}`, stopReason: "error" });
		}
	} catch (err) {
		if (!isCurrent()) return cancelTicket();
		const msg = err instanceof Error ? err.message : String(err);
		if (clientTurnId && !opts?.deliveryTicket) {
			universalDelivery.notifyPromptRejected(host, conv.id, clientTurnId, text);
		}
		host.finalizeTurn(undefined, turn, { errorMessage: msg, stopReason: "error" });
		if (isForeground()) {
			host.emitNotice("error", msg, msg);
		}
	}
}
