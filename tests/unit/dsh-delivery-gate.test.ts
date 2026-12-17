import { describe, expect, it, vi } from "vitest";
import { DshClientSession } from "../../server/dsh/dsh-agent-service.js";
import { guardDisposable, isRetiredTarget, retireTarget, SessionRetiredError } from "../../server/session-turns.js";

interface HarnessOptions {
	conv?: Record<string, unknown>;
	runtime?: Record<string, unknown>;
}

function makeHarness(opts: HarnessOptions = {}) {
	const emitted: Array<Record<string, unknown>> = [];
	const conv: any = {
		id: "c1",
		sessionId: "sess-1",
		cwd: "/tmp/dsh-gate-workspace",
		title: "测试对话",
		agentPreset: "standard",
		presetLocked: false,
		assignedGen: 0,
		permissionPreset: null,
		fromDisk: false,
		dsGoal: null,
		goal: { conversationId: null, goal: null },
		messages: [],
		messageIds: new Set<string>(),
		streaming: null,
		isStreaming: false,
		queue: { steering: [] as string[], followUp: [] as string[] },
		deltaSeq: 0,
		lastEventAt: Date.now(),
		listed: false,
		promptedSinceActive: false,
		terminals: { list: () => [], killAll: vi.fn(), countBlockingLive: () => 0 },
		metrics: { onLifecycleEvent: vi.fn() },
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		usageSeen: false,
		liveChunks: false,
		streamAnchor: 0,
		streamTurn: 0,
		...opts.conv,
	};
	const runtime: any = {
		alive: true,
		start: vi.fn().mockResolvedValue(undefined),
		_request: vi.fn().mockResolvedValue({}),
		prompt: vi.fn().mockResolvedValue("msg-1"),
		answerQuestion: vi.fn().mockResolvedValue(undefined),
		close: vi.fn().mockResolvedValue(undefined),
		...opts.runtime,
	};
	const session: any = Object.assign(Object.create(DshClientSession.prototype), {
		clientId: "test-client",
		cwd: conv.cwd,
		dataDir: "/tmp/dsh-gate-data",
		agentDir: "/tmp/dsh-gate-agent",
		sessionRoot: "/tmp/dsh-gate-sessions",
		stateStore: { remember: vi.fn(), getSettingsSnapshot: () => ({}) },
		roots: [],
		convs: new Map([[conv.id, conv]]),
		activeId: conv.id,
		pendingQuestion: null,
		switchingWorkspace: false,
		workspaceGeneration: 0,
		diskResumes: new WeakSet<object>(),
		disposed: false,
		runtime,
		runtimeGen: 0,
		settings: { parallelReminderEnabled: false },
		skillsCache: [],
		sandboxes: { assertAvailable: vi.fn(), getExecutionIdentity: () => null },
		markerSvc: { clearActions: vi.fn() },
		turnDiffCaptures: new Map(),
		turnDiffsBySession: new Map(),
		bridgeCancellation: new AbortController(),
		emit: (msg: Record<string, unknown>) => emitted.push(msg),
		flushSnapshot: vi.fn(),
		emitConversations: vi.fn(),
		emitGoalStatus: vi.fn(),
		pushProjects: vi.fn().mockResolvedValue(undefined),
		pushTerminals: vi.fn(),
		pushSettings: vi.fn(),
		getLang: () => "zh",
		isQuiesced: () => false,
		ensurePermissionDefault: vi.fn().mockResolvedValue(undefined),
		startDshTurnDiff: vi.fn(),
		finalizeDshTurnDiff: vi.fn(),
		refreshActivePermission: vi.fn().mockResolvedValue(undefined),
		bg: { stop: vi.fn() },
		modelAdmin: { dispose: vi.fn() },
		userTerminals: { killAll: vi.fn() },
	});
	Object.defineProperty(session, "snapshotScheduler", {
		configurable: true,
		value: { dispose: vi.fn() },
	});
	return { session, conv, runtime, emitted };
}

function wrapOnDropped(session: any) {
	const dropped: Array<{ intent: any; reason: string }> = [];
	const originalHost = session.deliveryHost.bind(session);
	session.deliveryHost = (conv: any) => {
		const host = originalHost(conv);
		return {
			...host,
			onDropped: (intent: any, reason: any, error?: unknown) => {
				dropped.push({ intent, reason });
				host.onDropped(intent, reason, error);
			},
		};
	};
	return dropped;
}

describe("DSH 统一投递门（阶段三）", () => {
	it("switchingWorkspace 窗口 park 并回发 prompt_queued，门开后自动排空投递", async () => {
		const { session, conv, runtime, emitted } = makeHarness();
		session.switchingWorkspace = true;
		await session.prompt("工作区切换中发送");

		expect(runtime.prompt).not.toHaveBeenCalled();
		expect(conv.delivery?.size).toBe(1);
		expect(emitted.some((m) => m.type === "prompt_queued" && m.text === "工作区切换中发送")).toBe(true);

		session.switchingWorkspace = false;
		await session.drainDelivery(conv);
		expect(runtime.prompt).toHaveBeenCalledTimes(1);
		expect(runtime.prompt.mock.calls[0][0]).toBe("sess-1");
		expect(conv.delivery.size).toBe(0);
	});

	it("pendingQuestion 窗口 park，answerQuestion 关闸后自动排空", async () => {
		const { session, conv, runtime, emitted } = makeHarness();
		session.pendingQuestion = { id: "q1", conversationId: conv.id, questions: [] };
		await session.prompt("等回话时发送");

		expect(runtime.prompt).not.toHaveBeenCalled();
		expect(conv.delivery).toBeTruthy();
		expect(conv.delivery.size).toBe(1);
		expect(emitted.some((m) => m.type === "prompt_queued" && m.text === "等回话时发送")).toBe(true);

		await session.answerQuestion("q1", [], true);
		expect(runtime.answerQuestion).toHaveBeenCalledWith("q1", [], true);
		expect(session.pendingQuestion).toBeNull();
		expect(runtime.prompt).toHaveBeenCalledTimes(1);
		expect(conv.delivery.size).toBe(0);
	});

	it("fromDisk 窗口 park，恢复完成后清 fromDisk 并自动排空", async () => {
		const { session, conv, runtime, emitted } = makeHarness({ conv: { fromDisk: true } });
		await session.prompt("恢复磁盘会话后发送");

		expect(emitted.some((m) => m.type === "prompt_queued" && m.text === "恢复磁盘会话后发送")).toBe(true);
		await vi.waitFor(() => expect(runtime.prompt).toHaveBeenCalledTimes(1));
		expect(runtime.start).toHaveBeenCalled();
		expect(runtime._request).toHaveBeenCalledWith("session/resume", { sessionId: conv.sessionId });
		expect(conv.fromDisk).toBe(false);
		expect(conv.delivery.size).toBe(0);
	});

	it("退役 runtime 调用 sendRuntimePrompt 抛 SessionRetiredError 且不触达底层", async () => {
		const runtime = { prompt: vi.fn(), dispose: vi.fn() };
		guardDisposable(runtime);
		expect(isRetiredTarget(runtime)).toBe(false);
		runtime.dispose();
		expect(isRetiredTarget(runtime)).toBe(true);

		await expect(
			DshClientSession.prototype.sendRuntimePrompt.call({} as DshClientSession, runtime as unknown as any, "sess-1", [
				{ type: "text", text: "hi" },
			]),
		).rejects.toBeInstanceOf(SessionRetiredError);
		expect(runtime.prompt).not.toHaveBeenCalled();

		const retired = { prompt: vi.fn() };
		guardDisposable(retired as any);
		retireTarget(retired);
		await expect(
			DshClientSession.prototype.sendRuntimePrompt.call(
				{} as DshClientSession,
				retired as unknown as any,
				"sess-2",
				[],
			),
		).rejects.toBeInstanceOf(SessionRetiredError);
		expect(retired.prompt).not.toHaveBeenCalled();
	});

	it("abort 清空停泊消息并触发 onDropped 与前端回执", async () => {
		const { session, conv, runtime, emitted } = makeHarness({ runtime: { alive: false } });
		const dropped = wrapOnDropped(session);
		session.switchingWorkspace = true;
		await session.prompt("待发消息", undefined, false, "turn-abort");
		expect(conv.delivery.size).toBe(1);

		await session.abort();
		expect(dropped).toHaveLength(1);
		expect(dropped[0].reason).toBe("closed");
		expect(dropped[0].intent.text).toBe("待发消息");
		expect(conv.delivery.size).toBe(0);
		expect(conv.queue.followUp).toEqual([]);
		expect(conv.queue.steering).toEqual([]);
		expect(
			emitted.some((m) => m.type === "prompt_rejected" && m.clientTurnId === "turn-abort" && m.text === "待发消息"),
		).toBe(true);
		expect(emitted.some((m) => m.type === "notice" && m.level === "warning")).toBe(true);
		expect(runtime.restart).toBeUndefined();
	});

	it("dispose 关闭投递队列并触发 onDropped（不静默吞掉）", async () => {
		const { session, conv, runtime, emitted } = makeHarness();
		const dropped = wrapOnDropped(session);
		session.switchingWorkspace = true;
		await session.prompt("关闭前待发", undefined, false, "turn-dispose");
		expect(conv.delivery.size).toBe(1);

		await session.dispose();
		expect(dropped).toHaveLength(1);
		expect(dropped[0].reason).toBe("closed");
		expect(conv.delivery.size).toBe(0);
		expect(runtime.close).toHaveBeenCalledTimes(1);
		expect(
			emitted.some((m) => m.type === "prompt_rejected" && m.clientTurnId === "turn-dispose" && m.text === "关闭前待发"),
		).toBe(true);
	});

	it("followUp RPC 失败时回滚排队项与乐观消息", async () => {
		const { session, conv, runtime, emitted } = makeHarness({
			conv: { isStreaming: true, queue: { steering: [], followUp: ["已有排队"] } },
			runtime: { prompt: vi.fn().mockRejectedValue(new Error("RPC down")) },
		});
		await session.promptConv(conv, "新跟进");
		expect(runtime.prompt).toHaveBeenCalledTimes(1);
		expect(conv.queue.followUp).toEqual(["已有排队"]);
		expect(conv.messages).toHaveLength(0);
		expect(conv.messageIds.size).toBe(0);
		expect(
			emitted.some((m) => m.type === "notice" && m.level === "error" && String(m.textEn).includes("RPC down")),
		).toBe(true);
	});

	it("followUp RPC 成功不在返回时出队，仅在 agent/inbox/spliced 事件到达时出队", async () => {
		const { session, conv } = makeHarness({
			conv: { isStreaming: true, queue: { steering: [], followUp: ["已有排队"] } },
		});
		await session.promptConv(conv, "事件出队");
		expect(conv.queue.followUp).toEqual(["已有排队", "事件出队"]);

		session.handleSessionEvent({
			sessionId: conv.sessionId,
			event: {
				type: "agent/inbox/spliced",
				seq: 1,
				time: Date.now(),
				data: { inserted: [{ content: [{ type: "text", text: "事件出队" }] }] },
			},
		});
		expect(conv.queue.followUp).toEqual(["已有排队"]);
	});
});
