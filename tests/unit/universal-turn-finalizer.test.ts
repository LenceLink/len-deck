import { describe, expect, it, vi } from "vitest";
import { UniversalConversationStateStore } from "../../server/universal/universal-conv-state.js";
import {
	createDriverSessionHooks,
	type DriverHookHost,
	type DriverSessionHooks,
} from "../../server/universal/driver-session-hooks.js";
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

/** 单测用钩子宿主：在通用 DriverHookHost 之上补齐 AGY 适配层字段 */
type TestHookHost = DriverHookHost & {
	agyBgTasks: Map<string, unknown>;
	agyRollbackSyncSuppressed: Set<string>;
	pushLocalBgTasksChanged: ReturnType<typeof vi.fn>;
	syncAgyWakeupForConv: ReturnType<typeof vi.fn>;
	watchAgyTranscript: ReturnType<typeof vi.fn>;
};

/** 构造带完整同步能力的假宿主，供 hooks 与 finalize 测试共用 */
function makeSyncHost(activeConvId = "", driverId = "mock"): TestHookHost {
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
	const host: TestHookHost = {
		cwd: "/tmp/universal-finalizer",
		engine: "mock",
		driver: { id: driverId, hasActiveSessionStream: () => false },
		activeConvId,
		disposed: false,
		clientId: "client-1",
		conversations,
		agyBgTasks: new Map(),
		agyRollbackSyncSuppressed,
		pushLocalBgTasksChanged: vi.fn(),
		syncAgyWakeupForConv: vi.fn(() => true),
		watchAgyTranscript: vi.fn(),
		stateStore,
		store,
		isConvStreaming: () => false,
		flushSnapshot: vi.fn(),
		refreshSessions: vi.fn(async () => {}),
		notifyPeerViewers: vi.fn(),
		applyContextUsageUpdate: vi.fn(),
		emitNotice: vi.fn(),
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
): UniversalTurnFinalizerHost {
	const hookHost = makeSyncHost(conv.id, driver.id);
	hookHost.conversations.set(conv.id, conv);
	const convStateStore = new UniversalConversationStateStore();
	const driverHooks = createDriverSessionHooks("mock");
	const host: UniversalTurnFinalizerHost = {
		cwd: "/tmp/universal-finalizer",
		engine: "mock",
		disposed: false,
		activeConvId: conv.id,
		activeConv: conv,
		turn,
		turnConvId: conv.id,
		bgTurns: new Map(),
		conversations: hookHost.conversations,
		store: {
			queueWrite: vi.fn(),
		},
		convStateStore,
		deliveryGate: { onTurnFinalized: vi.fn() },
		markerOrigins: new Map(),
		markerSvc: { handleAssistantText: vi.fn(async () => {}) },
		deferredFollowUpTimers: new Map(),
		driver,
		driverHooks,
		hookHost,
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

	it("aborted 结束时未提交插话不写入 followUp 队列（避免与前端草稿重复及下轮自动续跑）", () => {
		const driver = new MockAgentDriver("/tmp/universal-finalizer");
		const conv = makeConv();
		const streamMsg: UiMessage = {
			id: "a-aborted-uncommitted",
			role: "assistant",
			content: [{ type: "text", text: "部分回复" }],
			timestamp: Date.now() - 400,
		};
		const turn = makeTurn(conv, driver, {
			streamingMessage: streamMsg,
			streamingText: "部分回复",
			steeringQueue: [
				{
					id: "steer-committed",
					text: "已提交插话",
					createdAt: Date.now() - 200,
					committed: true,
					timer: null,
				},
				{
					id: "steer-uncommitted",
					text: "未提交插话",
					createdAt: Date.now() - 50,
					committed: false,
					timer: null,
				},
			],
		});
		const host = makeFinalizerHost(conv, turn, driver);
		host.streamingMessage = streamMsg;

		finalizeUniversalTurn(host, undefined, undefined, { aborted: true, stopReason: "aborted" });

		// 已提交插话落为孤儿气泡
		expect(
			conv.messages.some(
				(m) => m.role === "user" && m.content?.[0]?.type === "text" && m.content[0].text === "已提交插话",
			),
		).toBe(true);
		// 未提交插话由前端 handleAbort 回填输入框草稿，不得塞入 followUp 队列，避免双份重复与下轮自动发送
		expect(host.unshiftFollowUpQueue).not.toHaveBeenCalled();
		expect(host.prompt).not.toHaveBeenCalled();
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
		expect(streamMsg.errorInfo).toEqual({ kind: "unknown", summary: "上游断连" });
		expect(conv.messages.some((m) => m.id === "a-error")).toBe(true);
		expect(conv.messages.some((m) => m.role === "user" && m.id !== "u-1")).toBe(true);
		expect(host.cancelPendingQuestions).toHaveBeenCalledWith("turn_finished", conv.id);
	});

	it("网关 HTML 错误页按单源分类写入 errorInfo（原文保留在 errorMessage）", () => {
		const driver = new MockAgentDriver("/tmp/universal-finalizer");
		const conv = makeConv();
		const raw =
			"408 <html><body><h1>408 Request Time-out</h1>\nYour browser didn't send a complete request in time.\n</body></html>";
		const streamMsg: UiMessage = {
			id: "a-gateway",
			role: "assistant",
			content: [],
			timestamp: Date.now() - 200,
		};
		const turn = makeTurn(conv, driver, { streamingMessage: streamMsg });
		const host = makeFinalizerHost(conv, turn, driver);
		host.streamingMessage = streamMsg;

		finalizeUniversalTurn(host, undefined, undefined, { errorMessage: raw, stopReason: "error" });

		expect(streamMsg.errorMessage).toBe(raw);
		expect(streamMsg.errorInfo).toMatchObject({ kind: "gateway", status: 408 });
		expect(streamMsg.errorInfo?.summary).not.toContain("<");
		expect(streamMsg.errorInfo?.summary).toContain("Request Time-out");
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
		expect(streamMsg.errorInfo?.kind).toBe("unknown");
		expect(streamMsg.errorInfo?.summary).toContain("未收到模型任何输出");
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

describe("finalizeUniversalTurn 后置副作用隔离", () => {
	it("标题同步/后置用量补刷/watchTurnEnd 同步抛错时主收口、落盘、followUp 与 deliveryGate 仍完成", () => {
		const driver = new MockAgentDriver("/tmp/universal-finalizer");
		driver.fetchSessionTitle = vi.fn(async () => null);
		const conv = makeConv();
		const streamMsg: UiMessage = {
			id: "a-post-sync",
			role: "assistant",
			content: [{ type: "text", text: "完成" }],
			timestamp: Date.now() - 200,
		};
		const turn = makeTurn(conv, driver, {
			streamingMessage: streamMsg,
			streamingText: "完成",
			isFirstTurn: true,
		});
		const nextEntry = { id: "q-1", text: "下一条", createdAt: Date.now() };
		const baseHooks = createDriverSessionHooks("mock");
		const driverHooks: DriverSessionHooks = {
			...baseHooks,
			scheduleSessionTitleSync: vi.fn(() => {
				throw new Error("title boom");
			}),
			schedulePostTurnUsageRefresh: vi.fn(() => {
				throw new Error("usage boom");
			}),
			watchTurnEnd: vi.fn(() => {
				throw new Error("watch boom");
			}),
		};
		const host = makeFinalizerHost(conv, turn, driver, {
			driverHooks,
			shiftFollowUpQueue: vi.fn(() => nextEntry),
		});
		host.streamingMessage = streamMsg;
		host.streamingText = "完成";
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			finalizeUniversalTurn(host);

			expect(conv.messages.some((m) => m.id === "a-post-sync")).toBe(true);
			expect(host.isStreaming).toBe(false);
			expect(host.turn).toBeNull();
			expect(host.store.queueWrite).toHaveBeenCalledWith("/tmp/universal-finalizer", conv);
			expect(host.prompt).toHaveBeenCalledTimes(1);
			expect(host.prompt).toHaveBeenCalledWith(
				"下一条",
				undefined,
				undefined,
				conv,
				"",
				expect.objectContaining({ cwd: "/tmp/universal-finalizer" }),
			);
			expect(host.deliveryGate.onTurnFinalized).toHaveBeenCalledWith(conv);
			expect(driverHooks.scheduleSessionTitleSync).toHaveBeenCalledTimes(1);
			expect(driverHooks.schedulePostTurnUsageRefresh).toHaveBeenCalledTimes(1);
			expect(driverHooks.watchTurnEnd).toHaveBeenCalledTimes(1);
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("markerSvc 与 listModels 异步 reject 时主收口与后置继续，不产生未处理拒绝", async () => {
		const driver = new MockAgentDriver("/tmp/universal-finalizer");
		const conv = makeConv();
		const finalText = "完成 [[action:suggest:继续]]";
		const streamMsg: UiMessage = {
			id: "a-post-async",
			role: "assistant",
			content: [{ type: "text", text: finalText }],
			timestamp: Date.now() - 200,
		};
		const turn = makeTurn(conv, driver, {
			streamingMessage: streamMsg,
			streamingText: finalText,
		});
		const nextEntry = { id: "q-2", text: "后续", createdAt: Date.now() };
		const host = makeFinalizerHost(conv, turn, driver, {
			dynamicModelsLoaded: false,
			refreshingModels: false,
			listModels: vi.fn(async () => {
				throw new Error("list boom");
			}),
			markerSvc: {
				handleAssistantText: vi.fn(async () => {
					throw new Error("marker boom");
				}),
			},
			shiftFollowUpQueue: vi.fn(() => nextEntry),
		});
		host.streamingMessage = streamMsg;
		host.streamingText = finalText;
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			finalizeUniversalTurn(host);

			expect(conv.messages.some((m) => m.id === "a-post-async")).toBe(true);
			expect(host.isStreaming).toBe(false);
			expect(host.store.queueWrite).toHaveBeenCalled();
			expect(host.prompt).toHaveBeenCalledTimes(1);
			expect(host.deliveryGate.onTurnFinalized).toHaveBeenCalledWith(conv);
			expect(host.markerOrigins.has(conv.id)).toBe(true);
			expect(host.markerSvc.handleAssistantText).toHaveBeenCalledWith(conv.id, finalText);
			expect(host.listModels).toHaveBeenCalledTimes(1);
			// 等待异步拒绝被 catch 处理，实测零未处理拒绝
			await new Promise((r) => setTimeout(r, 10));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			warnSpy.mockRestore();
		}
	});

	it("宿主已销毁时后置副作用全部安全跳过，但主路径同步统计结算仍执行并落盘", () => {
		const driver = new MockAgentDriver("/tmp/universal-finalizer");
		driver.fetchSessionTitle = vi.fn(async () => null);
		const conv = makeConv();
		const finalText = "完成 [[action:suggest:继续]]";
		const streamMsg: UiMessage = {
			id: "a-disposed",
			role: "assistant",
			content: [{ type: "text", text: finalText }],
			timestamp: Date.now() - 200,
		};
		const turn = makeTurn(conv, driver, {
			streamingMessage: streamMsg,
			streamingText: finalText,
			isFirstTurn: true,
		});
		const baseHooks = createDriverSessionHooks("mock");
		const reconcileTurnFinalizeStats = vi.fn();
		const driverHooks: DriverSessionHooks = {
			...baseHooks,
			reconcileTurnFinalizeStats,
			scheduleSessionTitleSync: vi.fn(),
			schedulePostTurnUsageRefresh: vi.fn(),
			watchTurnEnd: vi.fn(),
		};
		const host = makeFinalizerHost(conv, turn, driver, {
			driverHooks,
			disposed: true,
			dynamicModelsLoaded: false,
			listModels: vi.fn(async () => {}),
			markerSvc: { handleAssistantText: vi.fn(async () => {}) },
		});
		host.streamingMessage = streamMsg;
		host.streamingText = finalText;

		finalizeUniversalTurn(host);

		// 即使 disposed=true，主路径同步统计结算与 queueWrite 落盘仍必须执行
		expect(reconcileTurnFinalizeStats).toHaveBeenCalledTimes(1);
		expect(host.store.queueWrite).toHaveBeenCalledTimes(1);
		expect(driverHooks.scheduleSessionTitleSync).not.toHaveBeenCalled();
		expect(driverHooks.schedulePostTurnUsageRefresh).not.toHaveBeenCalled();
		expect(driverHooks.watchTurnEnd).not.toHaveBeenCalled();
		expect(host.listModels).not.toHaveBeenCalled();
		expect(host.markerSvc.handleAssistantText).not.toHaveBeenCalled();
	});

	it("主路径同步统计结算（reconcileTurnFinalizeStats）严格发生在 queueWrite 与 flushSnapshot 之前", () => {
		const driver = new MockAgentDriver("/tmp/universal-finalizer");
		const conv = makeConv();
		const streamMsg: UiMessage = {
			id: "a-order",
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			timestamp: Date.now() - 200,
		};
		const turn = makeTurn(conv, driver, {
			streamingMessage: streamMsg,
			streamingText: "ok",
		});
		const order: string[] = [];
		const baseHooks = createDriverSessionHooks("mock");
		const driverHooks: DriverSessionHooks = {
			...baseHooks,
			reconcileTurnFinalizeStats: vi.fn(() => order.push("reconcileStats")),
			schedulePostTurnUsageRefresh: vi.fn((_h, p) => {
				order.push(`postRefresh:skip=${String(p.skipSyncReconcile)}`);
			}),
		};
		const host = makeFinalizerHost(conv, turn, driver, {
			driverHooks,
			store: { queueWrite: vi.fn(() => order.push("queueWrite")) },
			flushSnapshot: vi.fn(() => order.push("flushSnapshot")),
		});
		host.streamingMessage = streamMsg;
		host.streamingText = "ok";

		finalizeUniversalTurn(host);

		expect(order.indexOf("reconcileStats")).toBeGreaterThanOrEqual(0);
		expect(order.indexOf("reconcileStats")).toBeLessThan(order.indexOf("queueWrite"));
		expect(order.indexOf("reconcileStats")).toBeLessThan(order.indexOf("flushSnapshot"));
		expect(order.indexOf("flushSnapshot")).toBeLessThan(order.indexOf("postRefresh:skip=true"));
	});

	it("默认引擎标题同步直接操作类实例原型方法与动态 getter（不展开丢失 this/disposed）", () => {
		const conv = makeConv({ id: "uconv-proto", title: "" });
		const calls: string[] = [];
		class ProtoHookHost implements DriverHookHost {
			readonly cwd = "/tmp/universal-finalizer";
			readonly engine = "claude";
			readonly clientId = "client-proto";
			readonly driver = { id: "claude" };
			readonly conversations = new Map<string, UniversalConversation>([[conv.id, conv]]);
			readonly store = {
				queueWrite: vi.fn(() => calls.push("queueWrite")),
				saveConversation: vi.fn(),
			};
			private _disposed = false;
			private _activeConvId = conv.id;
			private readonly scheduler = { flush: () => calls.push("proto:flushSnapshot") };
			get disposed(): boolean {
				return this._disposed;
			}
			setDisposed(v: boolean): void {
				this._disposed = v;
			}
			get activeConvId(): string {
				return this._activeConvId;
			}
			isConvStreaming(): boolean {
				return false;
			}
			flushSnapshot(): void {
				this.scheduler.flush();
			}
			refreshSessions(): void {
				calls.push("proto:refreshSessions");
			}
			emitNotice(): void {}
		}

		const host = new ProtoHookHost();
		const hooks = createDriverSessionHooks("claude");
		let onTitle: ((title: string) => void) | undefined;
		hooks.scheduleSessionTitleSync(host, {
			conv,
			turnCwd: host.cwd,
			sessionId: "sid-proto",
			watchTitle: (_sid, cb) => {
				onTitle = cb;
				return () => {};
			},
		});
		onTitle?.("原型标题");
		expect(conv.title).toBe("原型标题");
		expect(calls).toEqual(["queueWrite", "proto:flushSnapshot", "proto:refreshSessions"]);

		// 动态感知 disposed 变更：销毁后晚到回调不写盘也不发帧
		calls.length = 0;
		const conv2 = makeConv({ id: "uconv-proto-2", title: "" });
		let onTitle2: ((title: string) => void) | undefined;
		hooks.scheduleSessionTitleSync(host, {
			conv: conv2,
			turnCwd: host.cwd,
			sessionId: "sid-proto-2",
			watchTitle: (_sid, cb) => {
				onTitle2 = cb;
				return () => {};
			},
		});
		host.setDisposed(true);
		onTitle2?.("晚到标题");
		expect(conv2.title).toBe("");
		expect(calls).toEqual([]);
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
		expect(hooks.supportsTranscriptSync).toBe(false);
		expect(hooks.supportsCodingTranscriptSync).toBe(false);
		expect(hooks.supportsEngineTranscriptSync("agy")).toBe(false);
		expect(hooks.supportsCodingTranscriptSyncFor("agy-acp")).toBe(false);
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
		expect(hooks.supportsTranscriptSync).toBe(true);
		expect(hooks.supportsCodingTranscriptSync).toBe(true);
		expect(hooks.supportsEngineTranscriptSync("agy")).toBe(true);
		expect(hooks.supportsEngineTranscriptSync("agy-q")).toBe(true);
		expect(hooks.supportsEngineTranscriptSync("mock")).toBe(false);
		expect(hooks.supportsCodingTranscriptSyncFor("agy-acp")).toBe(true);
		expect(hooks.supportsCodingTranscriptSyncFor("agy-quick")).toBe(false);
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

		expect(hooks.supportsTranscriptSync).toBe(true);
		expect(hooks.supportsCodingTranscriptSync).toBe(false);
		expect(hooks.shouldAdoptConversationEngine("claude")).toBe(false);

		hooks.syncConversationTranscript(host, conv, host.cwd, { codingOnly: true });
		expect(host.syncAgyWakeupForConv).not.toHaveBeenCalled();
		expect(host.watchAgyTranscript).not.toHaveBeenCalled();

		hooks.syncConversationTranscript(host, conv, host.cwd);
		expect(host.syncAgyWakeupForConv).toHaveBeenCalledWith(conv, host.cwd);
		expect(host.watchAgyTranscript).toHaveBeenCalledWith(conv, host.cwd);
	});

	it("默认与 AGY 实现均保留首轮标题同步能力（scheduleSessionTitleSync）", () => {
		for (const engine of ["claude", "agy"]) {
			const hooks = createDriverSessionHooks(engine);
			const host = makeSyncHost("uconv-title");
			const conv = makeConv({ id: "uconv-title", title: "" });
			let onTitle: ((title: string) => void) | undefined;
			const unsub = vi.fn();
			const watchTitle = vi.fn((_sid: string, cb: (title: string) => void) => {
				onTitle = cb;
				return unsub;
			});
			hooks.scheduleSessionTitleSync(host, {
				conv,
				turnCwd: host.cwd,
				sessionId: "sid-title",
				watchTitle,
			});
			expect(watchTitle).toHaveBeenCalledWith("sid-title", expect.any(Function));
			onTitle?.("自动标题");
			expect(conv.title).toBe("自动标题");
			expect(host.store.queueWrite).toHaveBeenCalledWith(host.cwd, conv);
			expect(unsub).toHaveBeenCalledTimes(1);
		}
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
