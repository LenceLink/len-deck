import { describe, expect, it, vi } from "vitest";
import { UniversalConversationStateStore } from "../../server/universal/universal-conv-state.js";
import { createDriverSessionHooks, type TurnFinalizeSyncHost } from "../../server/universal/driver-session-hooks.js";
import {
	clearTurnSteeringTimers,
	finalizeUniversalTurn,
	type UniversalTurnFinalizerHost,
} from "../../server/universal/universal-turn-finalizer.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";
import type { UniversalTurn } from "../../server/universal/universal-prompt-types.js";
import { MockAgentDriver } from "../../server/universal/drivers/mock-driver.js";
import type { AgentTurnMeta } from "../../server/universal/driver-base.js";
import type { UiMessage } from "../../server/protocol.js";

/** 构造带完整同步能力的假宿主，供 hooks 与 finalize 测试共用 */
function makeSyncHost(): TurnFinalizeSyncHost {
	const conversations = new Map<string, UniversalConversation>();
	const agyRollbackSyncSuppressed = new Set<string>();
	const stateStore = {
		getSettingsSnapshot: vi.fn(() => ({ agySteerOnSend: false, agySteerDelaySec: 1.2 })),
		saveSessionTitle: vi.fn(),
	};
	const store = {
		loadConversation: vi.fn(() => undefined),
		queueWrite: vi.fn(),
		saveConversation: vi.fn(),
		deleteConversation: vi.fn(),
	};
	const host: TurnFinalizeSyncHost = {
		cwd: "/tmp/universal-finalizer",
		engine: "mock",
		driver: { id: "mock", hasActiveSessionStream: () => false },
		activeConvId: "",
		disposed: false,
		isStreaming: false,
		turnConvId: null,
		currentModel: "mock-model-v1",
		thinkingLevel: "medium",
		clientId: "client-1",
		conversations,
		agyBgTasks: new Map(),
		agyOneShotTimers: new Set(),
		agyRollbackSyncSuppressed,
		stateStore,
		store,
		approvalCoordinator: { resolve: () => true },
		pendingQuestions: new Map(),
		isConvStreaming: () => false,
		isConvStreamingLocal: () => false,
		pushLocalBgTasksChanged: vi.fn(),
		ensureAgyBgPoll: vi.fn(),
		applyPlanStepsToBoard: vi.fn(),
		convCwdFor: () => "/tmp/universal-finalizer",
		emitConvEvent: vi.fn(),
		emitQuestionQueue: vi.fn(),
		pushSessionsForCwd: vi.fn(),
		findConversationByDriverSessionId: () => undefined,
		requestApproval: vi.fn(),
		requestQuestion: vi.fn(),
		applyAgyNativeExternalSnapshot: vi.fn(),
		watchAgyTranscript: vi.fn(),
		syncAgyWakeupForConv: vi.fn(() => true),
		scheduleThrottledSnapshot: vi.fn(),
		applyContextUsageUpdate: vi.fn(),
		restoreConversationModel: vi.fn(async () => {}),
		reconcileAgyStatsFromMessages: vi.fn(() => false),
		flushSnapshot: vi.fn(),
		refreshSessions: vi.fn(async () => {}),
		emitNotice: vi.fn(),
		extractLastAssistantText: () => "",
		extractLastStreamingAssistantStepUsage: () => undefined,
		hasAgyMessagesChanged: () => false,
	};
	return host;
}

function makeConv(overrides?: Partial<UniversalConversation>): UniversalConversation {
	const now = Date.now() - 1000;
	return {
		id: "conv-1",
		title: "测试会话",
		createdAt: now,
		updatedAt: now,
		engine: "mock",
		messages: [
			{
				id: "u-1",
				role: "user",
				content: [{ type: "text", text: "你好" }],
				timestamp: now,
			},
		],
		turnTiming: { startedAt: now, firstTokenAt: now + 100 },
		...overrides,
	};
}

function makeTurn(
	conv: UniversalConversation,
	driver: MockAgentDriver,
	overrides?: Partial<UniversalTurn>,
): UniversalTurn {
	return {
		conv,
		cwd: "/tmp/universal-finalizer",
		model: "mock-model-v1",
		thinking: "medium",
		driver,
		driverSessionId: "sess-1",
		contextWindow: 200000,
		firstTokenAt: Date.now() - 800,
		segStartAt: null,
		segLastAt: null,
		activeGenMs: 0,
		streamChunkCount: 0,
		inToolWait: false,
		streamingMessage: null,
		streamingThinking: "",
		streamingText: "",
		pendingToolResults: [],
		steeringQueue: [],
		invocationAnchors: [],
		awaitingInvocationAnchor: false,
		pendingThinkingBlock: null,
		activeThinkingBlock: null,
		userMessageId: "u-1",
		...overrides,
	};
}

function makeFinalizerHost(
	conv: UniversalConversation,
	turn: UniversalTurn,
	driver: MockAgentDriver,
	overrides?: Partial<UniversalTurnFinalizerHost>,
): UniversalTurnFinalizerHost & { agyHost: ReturnType<typeof makeSyncHost> } {
	const agyHost = makeSyncHost();
	agyHost.conversations.set(conv.id, conv);
	const convStateStore = new UniversalConversationStateStore();
	const driverHooks = createDriverSessionHooks("mock");
	const host: UniversalTurnFinalizerHost & { agyHost: ReturnType<typeof makeSyncHost> } = {
		cwd: "/tmp/universal-finalizer",
		engine: "mock",
		disposed: false,
		activeConvId: conv.id,
		activeConv: conv,
		turn,
		turnConvId: conv.id,
		bgTurns: new Map(),
		conversations: agyHost.conversations,
		store: {
			queueWrite: vi.fn(),
			saveConversation: vi.fn(async () => {}),
		},
		convStateStore,
		deliveryGate: { onTurnFinalized: vi.fn() },
		markerOrigins: new Map(),
		markerSvc: { handleAssistantText: vi.fn(async () => {}) },
		deferredFollowUpTimers: new Map(),
		driver,
		driverHooks,
		agyHost,
		currentModel: "mock-model-v1",
		dynamicModelsLoaded: true,
		refreshingModels: false,
		switchingProject: false,
		abortPromise: null,
		pendingResumeConvId: null,
		pendingModelRestoreConvId: null,
		isStreaming: true,
		streamingMessage: turn.streamingMessage,
		streamingThinking: turn.streamingThinking,
		streamingText: turn.streamingText,
		pendingToolResults: turn.pendingToolResults,
		notifyPeerViewers: vi.fn(),
		finishActiveThinking: vi.fn(),
		clearSnapshotTimer: vi.fn(),
		cancelPendingQuestions: vi.fn(),
		denyPendingApprovals: vi.fn(),
		resolveCurrentModelContextWindow: () => 200000,
		refreshLiveRequestUsage: vi.fn(() => false),
		setDriverSessionId: vi.fn((c: UniversalConversation | null | undefined, sid: string | undefined) => {
			if (c) c.driverSessionId = sid;
		}),
		pushSlashCommands: vi.fn(async () => {}),
		hasRunningBgTaskForConv: vi.fn(() => false),
		clearPlanClearTimer: vi.fn(),
		emitPlanUpdated: vi.fn(),
		refreshBgTasks: vi.fn(),
		extractLastStreamingAssistantStepUsage: vi.fn(() => undefined),
		applyContextUsageUpdate: vi.fn(),
		emitNotice: vi.fn(),
		isConvStreaming: vi.fn(() => false),
		flushSnapshot: vi.fn(),
		refreshSessions: vi.fn(async () => {}),
		unshiftFollowUpQueue: vi.fn(),
		shiftFollowUpQueue: vi.fn(() => undefined),
		clearDeferredFollowUpTimer: vi.fn(),
		restoreConversationModel: vi.fn(async () => {}),
		attachBgTurnToForeground: vi.fn(() => null),
		listModels: vi.fn(async () => {}),
		prompt: vi.fn(async () => {}),
		...overrides,
	};
	return host;
}

describe("finalizeUniversalTurn 回合收尾", () => {
	it("正常回合结算：流式消息落盘、统计与 timing 结算并触发队列/快照", () => {
		const driver = new MockAgentDriver("/tmp/universal-finalizer");
		const conv = makeConv();
		const streamMsg: UiMessage = {
			id: "a-1",
			role: "assistant",
			content: [{ type: "text", text: "你好，这是回复" }],
			timestamp: Date.now() - 900,
		};
		const turn = makeTurn(conv, driver, {
			streamingMessage: streamMsg,
			streamingText: "你好，这是回复",
		});
		const host = makeFinalizerHost(conv, turn, driver);
		host.streamingMessage = streamMsg;
		host.streamingText = "你好，这是回复";
		const meta: AgentTurnMeta = {
			model: "mock-model-v1",
			sessionId: "sess-1",
			usage: {
				inputTokens: 10,
				outputTokens: 20,
				cacheReadTokens: 5,
				cacheWriteTokens: 2,
				costUSD: 0.01,
			},
			costUSD: 0.01,
		};

		finalizeUniversalTurn(host, meta);

		// 消息已从流式占位转入持久消息列表
		expect(conv.messages.some((m) => m.id === "a-1")).toBe(true);
		expect(streamMsg.usage).toMatchObject({
			inputTokens: 10,
			outputTokens: 20,
			cacheReadTokens: 5,
			cacheWriteTokens: 2,
		});
		expect(streamMsg.stopReason).toBeUndefined();
		// 统计与 timing 结算
		expect(conv.stats?.tokens).toEqual({ input: 10, output: 20, cacheRead: 5, cacheWrite: 2, total: 37 });
		expect(conv.turnTiming?.finishedAt).toBeTypeOf("number");
		// 宿主状态清理与收尾回调
		expect(host.turn).toBeNull();
		expect(host.turnConvId).toBeNull();
		expect(host.isStreaming).toBe(false);
		expect(host.streamingMessage).toBeNull();
		expect(host.streamingText).toBe("");
		expect(host.setDriverSessionId).toHaveBeenCalledWith(conv, "sess-1");
		expect(host.refreshBgTasks).toHaveBeenCalledTimes(1);
		expect(host.store.queueWrite).toHaveBeenCalledWith("/tmp/universal-finalizer", conv);
		expect(host.flushSnapshot).toHaveBeenCalled();
		expect(host.refreshSessions).toHaveBeenCalled();
		expect(host.deliveryGate.onTurnFinalized).toHaveBeenCalledWith(conv);
		expect(host.emitNotice).not.toHaveBeenCalled();
	});

	it("中断/异常回退：保留已提交插话为孤儿 user 消息并写入中止或错误标记", () => {
		const driver = new MockAgentDriver("/tmp/universal-finalizer");
		const conv = makeConv();
		const streamMsg: UiMessage = {
			id: "a-abort",
			role: "assistant",
			content: [{ type: "text", text: "生成到一半" }],
			timestamp: Date.now() - 500,
		};
		const committedTimer = setTimeout(() => {}, 10000);
		const turn = makeTurn(conv, driver, {
			streamingMessage: streamMsg,
			streamingText: "生成到一半",
			steeringQueue: [
				{
					id: "steer-committed",
					text: "已提交的插话",
					createdAt: Date.now() - 100,
					committed: true,
					timer: committedTimer,
				},
			],
		});
		const host = makeFinalizerHost(conv, turn, driver);
		host.streamingMessage = streamMsg;
		const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");

		finalizeUniversalTurn(host, undefined, undefined, { aborted: true, stopReason: "aborted" });

		expect(streamMsg.stopReason).toBe("aborted");
		expect(streamMsg.errorMessage).toBeUndefined();
		// 已提交插话转为孤儿 user 气泡，避免静默丢失；不会转入 followUp 队列
		const orphan = conv.messages.find((m) => m.role === "user" && m.id !== "u-1");
		expect(orphan).toBeDefined();
		expect(orphan?.content).toEqual([{ type: "text", text: "已提交的插话" }]);
		expect(host.unshiftFollowUpQueue).not.toHaveBeenCalled();
		expect(turn.steeringQueue).toEqual([]);
		expect(host.cancelPendingQuestions).toHaveBeenCalledWith("aborted", conv.id);
		expect(host.denyPendingApprovals).toHaveBeenCalledWith("aborted", conv.id);
		// 定时器应被清理且句柄置空
		expect(clearTimeoutSpy).toHaveBeenCalledWith(committedTimer);
		expect(turn.steeringQueue).toEqual([]);
		clearTimeoutSpy.mockRestore();
	});

	it("异常结束：写入 errorMessage 并保留已提交插话", () => {
		const driver = new MockAgentDriver("/tmp/universal-finalizer");
		const conv = makeConv();
		const streamMsg: UiMessage = {
			id: "a-error",
			role: "assistant",
			content: [{ type: "text", text: "出错前内容" }],
			timestamp: Date.now() - 500,
		};
		const turn = makeTurn(conv, driver, {
			streamingMessage: streamMsg,
			streamingText: "出错前内容",
			steeringQueue: [
				{
					id: "steer-committed-2",
					text: "异常时的插话",
					createdAt: Date.now() - 50,
					committed: true,
					timer: null,
				},
			],
		});
		const host = makeFinalizerHost(conv, turn, driver);
		host.streamingMessage = streamMsg;

		finalizeUniversalTurn(host, undefined, undefined, { errorMessage: "上游断连", stopReason: "error" });

		expect(streamMsg.stopReason).toBe("error");
		expect(streamMsg.errorMessage).toBe("上游断连");
		expect(conv.messages.some((m) => m.id === "a-error")).toBe(true);
		expect(conv.messages.some((m) => m.role === "user" && m.id !== "u-1")).toBe(true);
		expect(host.cancelPendingQuestions).toHaveBeenCalledWith("turn_finished", conv.id);
	});

	it("空输出边界：无实质内容正常结束生成可见错误并推送通知", () => {
		const driver = new MockAgentDriver("/tmp/universal-finalizer");
		const conv = makeConv();
		const streamMsg: UiMessage = {
			id: "a-empty",
			role: "assistant",
			content: [{ type: "text", text: "   \n" }],
			timestamp: Date.now() - 100,
			durationMs: 3200,
		};
		const turn = makeTurn(conv, driver, {
			streamingMessage: streamMsg,
			streamingText: "",
		});
		const host = makeFinalizerHost(conv, turn, driver);
		host.streamingMessage = streamMsg;

		finalizeUniversalTurn(host);

		expect(streamMsg.stopReason).toBe("error");
		expect(streamMsg.errorMessage).toContain("未收到模型任何输出");
		expect(conv.messages.some((m) => m.id === "a-empty")).toBe(true);
		expect(host.emitNotice).toHaveBeenCalledWith(
			"error",
			expect.stringContaining("未收到模型任何输出"),
			expect.stringContaining("No model output received"),
		);
	});

	it("空输出边界：前段已有实质输出时跳过空占位不误报", () => {
		const driver = new MockAgentDriver("/tmp/universal-finalizer");
		const conv = makeConv();
		const streamMsg: UiMessage = {
			id: "a-empty-prior",
			role: "assistant",
			content: [],
			timestamp: Date.now() - 100,
			durationMs: 2000,
		};
		const turn = makeTurn(conv, driver, {
			streamingMessage: streamMsg,
			streamingText: "",
			hadPriorSegmentOutput: true,
		});
		const host = makeFinalizerHost(conv, turn, driver);
		host.streamingMessage = streamMsg;

		finalizeUniversalTurn(host);

		expect(streamMsg.stopReason).toBeUndefined();
		expect(streamMsg.errorMessage).toBeUndefined();
		// 空占位不落盘，但已有消息仍保留
		expect(conv.messages.some((m) => m.id === "a-empty-prior")).toBe(false);
		expect(conv.messages.some((m) => m.id === "u-1")).toBe(true);
		expect(host.emitNotice).not.toHaveBeenCalled();
	});
});

describe("clearTurnSteeringTimers", () => {
	it("清理 steeringQueue 中未触发的缓冲定时器并置空句柄", () => {
		const driver = new MockAgentDriver("/tmp/universal-finalizer");
		const conv = makeConv();
		const timer = setTimeout(() => {}, 10000);
		const turn = makeTurn(conv, driver, {
			steeringQueue: [
				{ id: "s-1", text: "插话", createdAt: Date.now(), committed: false, timer },
				{ id: "s-2", text: "无定时器", createdAt: Date.now(), committed: false, timer: null },
			],
		});

		clearTurnSteeringTimers(turn);

		expect(turn.steeringQueue[0]?.timer).toBeNull();
		expect(turn.steeringQueue[1]?.timer).toBeNull();
	});
});

describe("createDriverSessionHooks 引擎行为差异", () => {
	it("默认引擎：不触发任何 AGY 专属同步，保留通用延迟读取与队列判定", () => {
		const hooks = createDriverSessionHooks("mock");
		const host = makeSyncHost();
		const conv = makeConv({ driverSessionId: "sess-1" });

		expect(hooks.engine).toBe("mock");
		expect(hooks.isAgyFamily).toBe(false);
		expect(hooks.isAgyCoding).toBe(false);
		expect(hooks.isAgyEngine("agy")).toBe(false);
		expect(hooks.isAgyCodingEngine("agy-acp")).toBe(false);
		expect(hooks.isMirrorConversationId("agy-123")).toBe(false);
		expect(hooks.resolveSteerSettings(host)).toEqual({ steerOnSend: true, delayMs: 1200 });
		expect(hooks.shouldForceFollowUp({ queue: false, steerOnSend: false, capabilityQueue: false })).toBe(false);
		expect(hooks.shouldForceFollowUp({ queue: false, steerOnSend: true, capabilityQueue: true })).toBe(true);
		expect(hooks.shouldAdoptConversationEngine("claude")).toBe(false);
		expect(hooks.shouldAdoptConversationEngine(undefined)).toBe(true);
		expect(hooks.shouldWatchTranscript("agy", conv, false)).toBe(false);
		expect(hooks.resolveRouteKey("mock", "mock-model-v1")).toBe("");

		hooks.syncConversationTranscript(host, conv, host.cwd);
		hooks.clearRollbackSyncSuppression(host, conv.id);
		host.agyRollbackSyncSuppressed.add(conv.id);
		hooks.clearRollbackSyncSuppression(host, conv.id);
		expect(host.syncAgyWakeupForConv).not.toHaveBeenCalled();
		expect(host.watchAgyTranscript).not.toHaveBeenCalled();
		// 默认实现的 clearRollbackSyncSuppression 为空操作
		expect(host.agyRollbackSyncSuppressed.has(conv.id)).toBe(true);
	});

	it("AGY 编码引擎（agy）：启用专属判断、同步调用与延迟抑制清理", () => {
		const hooks = createDriverSessionHooks("agy");
		const host = makeSyncHost();
		host.driver.id = "agy";
		const conv = makeConv({ driverSessionId: "sess-agy" });

		expect(hooks.engine).toBe("agy");
		expect(hooks.isAgyFamily).toBe(true);
		expect(hooks.isAgyCoding).toBe(true);
		expect(hooks.isAgyEngine("agy")).toBe(true);
		expect(hooks.isAgyEngine("agy-q")).toBe(true);
		expect(hooks.isAgyEngine("mock")).toBe(false);
		expect(hooks.isAgyCodingEngine("agy-acp")).toBe(true);
		expect(hooks.isAgyCodingEngine("agy-quick")).toBe(false);
		expect(hooks.isMirrorConversationId("agy-123")).toBe(true);
		expect(hooks.isMirrorConversationId("u-1")).toBe(false);
		// AGY 尊重用户关闭插话的开关；steer 关闭时强制走 followUp
		expect(hooks.resolveSteerSettings(host)).toEqual({ steerOnSend: false, delayMs: 1200 });
		expect(hooks.shouldForceFollowUp({ queue: false, steerOnSend: false, capabilityQueue: false })).toBe(true);
		expect(hooks.shouldForceFollowUp({ queue: false, steerOnSend: true, capabilityQueue: false })).toBe(false);
		expect(hooks.shouldForceFollowUp({ queue: true, steerOnSend: true, capabilityQueue: false })).toBe(true);
		expect(hooks.shouldAdoptConversationEngine(undefined)).toBe(true);
		expect(hooks.shouldAdoptConversationEngine("claude")).toBe(false);
		expect(hooks.shouldWatchTranscript("agy", conv, false)).toBe(true);
		expect(hooks.shouldWatchTranscript("agy", conv, true)).toBe(false);

		hooks.syncConversationTranscript(host, conv, host.cwd);
		expect(host.syncAgyWakeupForConv).toHaveBeenCalledWith(conv, host.cwd);
		expect(host.watchAgyTranscript).toHaveBeenCalledWith(conv, host.cwd);

		host.agyRollbackSyncSuppressed.add(conv.id);
		hooks.clearRollbackSyncSuppression(host, conv.id);
		expect(host.agyRollbackSyncSuppressed.has(conv.id)).toBe(false);
	});

	it("AGY 非编码族（agy-quick）：codingOnly 同步被跳过，普通同步仍执行", () => {
		const hooks = createDriverSessionHooks("agy-quick");
		const host = makeSyncHost();
		host.driver.id = "agy-quick";
		const conv = makeConv({ driverSessionId: "sess-quick" });

		expect(hooks.isAgyFamily).toBe(true);
		expect(hooks.isAgyCoding).toBe(false);
		expect(hooks.shouldAdoptConversationEngine("claude")).toBe(false);

		hooks.syncConversationTranscript(host, conv, host.cwd, { codingOnly: true });
		expect(host.syncAgyWakeupForConv).not.toHaveBeenCalled();
		expect(host.watchAgyTranscript).not.toHaveBeenCalled();

		hooks.syncConversationTranscript(host, conv, host.cwd);
		expect(host.syncAgyWakeupForConv).toHaveBeenCalledWith(conv, host.cwd);
		expect(host.watchAgyTranscript).toHaveBeenCalledWith(conv, host.cwd);
	});

	it("finalizeUniversalTurn：单层 provider 前缀等价不误报 model_drift，真实不同模型正常告警", () => {
		const conv = makeConv();
		const driver = new MockAgentDriver("/tmp/universal-finalizer");
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			// 正向单层前缀：agy/gemini-neon-medium vs gemini-neon-medium → 不误报
			const turn1 = makeTurn(conv, driver, { model: "agy/gemini-neon-medium" });
			const host1 = makeFinalizerHost(conv, turn1, driver);
			finalizeUniversalTurn(host1, { model: "gemini-neon-medium" });

			// 反向单层前缀 + 大小写差异：gemini-neon-medium vs AGY/Gemini-Neon-Medium → 不误报
			const turn2 = makeTurn(conv, driver, { model: "gemini-neon-medium" });
			const host2 = makeFinalizerHost(conv, turn2, driver);
			finalizeUniversalTurn(host2, { model: "AGY/Gemini-Neon-Medium" });

			const noDriftLogs = warnSpy.mock.calls.filter((args) => args.some((a) => String(a).includes("model_drift")));
			expect(noDriftLogs).toHaveLength(0);

			// 真实模型漂移：agy/gemini-neon-medium vs claude-sonnet-4 → 必须告警
			const turn3 = makeTurn(conv, driver, { model: "agy/gemini-neon-medium" });
			const host3 = makeFinalizerHost(conv, turn3, driver);
			finalizeUniversalTurn(host3, { model: "claude-sonnet-4" });

			const driftLogs = warnSpy.mock.calls.filter((args) => args.some((a) => String(a).includes("model_drift")));
			expect(driftLogs.length).toBeGreaterThanOrEqual(1);
		} finally {
			warnSpy.mockRestore();
		}
	});
});
