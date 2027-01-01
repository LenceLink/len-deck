import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
		getStderrTail: vi.fn(() => ""),
		onNotification: vi.fn(),
		listPresets: vi.fn().mockResolvedValue({ presets: [], defaultPreset: "" }),
		listSkills: vi.fn().mockResolvedValue({ skills: [] }),
		setDisabledSkills: vi.fn().mockResolvedValue({}),
		inspectPrompt: vi.fn().mockResolvedValue({ prompt: "", sections: [], contexts: [], tools: [] }),
		syncTools: vi.fn().mockResolvedValue({ registered: [], count: 0 }),
		getPermission: vi.fn().mockResolvedValue({ options: [], currentValue: "" }),
		setPermission: vi.fn().mockResolvedValue({ ok: true }),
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
		runtimeReady: true,
		runtimeRestarting: false,
		runtimeRestart: { count: 0, windowStart: 0 },
		runtimeGen: 0,
		dshSettings: { parallelReminderEnabled: false },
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
		syncPluginTools: vi.fn().mockResolvedValue(undefined),
		pushDisabledSkillsToRuntime: vi.fn().mockResolvedValue(undefined),
		refreshSkillsFromRuntime: vi.fn().mockResolvedValue(undefined),
		refreshAgentPresetsImpl: vi.fn().mockResolvedValue(undefined),
		refreshPermissionOptionsImpl: vi.fn().mockResolvedValue(undefined),
		refreshPromptInfo: vi.fn().mockResolvedValue(undefined),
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

		await session.interaction.answerQuestion?.("q1", [], true);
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

describe("DSH 投递门回归（阶段三 P0/P1 修复）", () => {
	it("pendingQuestion 超期后 deliveryModeOf 自动清理并放行，同时广播 question_retracted", async () => {
		const { session, conv, runtime, emitted } = makeHarness({
			conv: { isStreaming: false },
		});
		session.pendingQuestion = {
			id: "q-expired",
			conversationId: conv.id,
			questions: [],
			deadline: Date.now() - 1000,
		};
		await session.prompt("超期后发送");

		expect(session.pendingQuestion).toBeNull();
		expect(emitted.some((m) => m.type === "question_retracted" && m.id === "q-expired")).toBe(true);
		expect(runtime.prompt).toHaveBeenCalledTimes(1);
	});

	it("abort 清理属于该会话的 pendingQuestion 并广播 question_retracted", async () => {
		const { session, conv, emitted } = makeHarness({ runtime: { alive: false } });
		session.pendingQuestion = { id: "q-abort", conversationId: conv.id, questions: [] };
		await session.abort();

		expect(session.pendingQuestion).toBeNull();
		expect(emitted.some((m) => m.type === "question_retracted" && m.id === "q-abort")).toBe(true);
	});

	it("handleRuntimeExit 崩溃超上限：清理问答/重排队项，投递队列按 failed 丢弃并回发 prompt_rejected", async () => {
		const { session, conv, emitted } = makeHarness();
		const dropped = wrapOnDropped(session);
		session.switchingWorkspace = true;
		await session.prompt("崩溃前待发", undefined, false, "turn-crash");
		session.switchingWorkspace = false;
		session.pendingQuestion = { id: "q-crash", conversationId: conv.id, questions: [] };
		conv.isStreaming = true;
		conv.promptInFlight = true;
		conv.queue.steering.push("残留插队");
		conv.queue.followUp.push("残留跟进");
		session.runtimeRestart = { count: 2, windowStart: Date.now() };

		session.handleRuntimeExit(1, null);

		expect(session.pendingQuestion).toBeNull();
		expect(emitted.some((m) => m.type === "question_retracted" && m.id === "q-crash")).toBe(true);
		expect(conv.queue.steering).toEqual([]);
		expect(conv.queue.followUp).toEqual([]);
		expect(conv.promptInFlight).toBe(false);
		expect(conv.delivery.size).toBe(0);
		expect(dropped).toHaveLength(1);
		expect(dropped[0].reason).toBe("failed");
		expect(
			emitted.some((m) => m.type === "prompt_rejected" && m.clientTurnId === "turn-crash" && m.text === "崩溃前待发"),
		).toBe(true);
	});

	it("runtime 未就绪进入 gated 拦截投递，onStarted 就绪后自动排空停泊消息", async () => {
		const { session, conv, runtime } = makeHarness();
		session.switchingWorkspace = true;
		await session.prompt("等待 runtime 就绪");
		session.switchingWorkspace = false;
		expect(conv.delivery.size).toBe(1);

		session.runtimeReady = false;
		expect(session.deliveryModeOf(conv)).toBe("gated");
		await session.drainDelivery(conv);
		expect(runtime.prompt).not.toHaveBeenCalled();
		expect(conv.delivery.size).toBe(1);

		session.runtimeRestarting = true;
		expect(session.deliveryModeOf(conv)).toBe("gated");

		session.wireRuntime();
		runtime.onStarted();
		expect(session.runtimeReady).toBe(true);
		expect(session.runtimeRestarting).toBe(false);
		await vi.waitFor(() => expect(runtime.prompt).toHaveBeenCalledTimes(1));
		expect(conv.delivery.size).toBe(0);
	});

	it("drain 中 switchingWorkspace 重停泊：利用票据保留队首、不重复入队也不丢消息", async () => {
		const { session, conv, runtime, emitted } = makeHarness();
		session.switchingWorkspace = true;
		await session.prompt("重停泊消息", undefined, false, "turn-repark");
		expect(conv.delivery.size).toBe(1);
		session.switchingWorkspace = false;
		// 让 promptConv 在 ensurePermissionDefault 期间再次撞上工作区切换门。
		session.ensurePermissionDefault = vi.fn(async () => {
			session.switchingWorkspace = true;
		});

		await session.drainDelivery(conv);
		expect(runtime.prompt).not.toHaveBeenCalled();
		expect(conv.delivery.size).toBe(1);
		expect(emitted.filter((m) => m.type === "prompt_queued" && m.text === "重停泊消息")).toHaveLength(1);

		session.switchingWorkspace = false;
		session.ensurePermissionDefault = vi.fn().mockResolvedValue(undefined);
		await session.drainDelivery(conv);
		expect(runtime.prompt).toHaveBeenCalledTimes(1);
		expect(conv.delivery.size).toBe(0);
	});

	it("setCwd 同目录早退不递增 workspaceGeneration，不丢失在飞消息", async () => {
		const dir = mkdtempSync(join(tmpdir(), "dsh-setcwd-"));
		try {
			const { session, runtime } = makeHarness({ conv: { cwd: dir } });
			let release!: () => void;
			session.ensurePermissionDefault = vi.fn(
				() =>
					new Promise<void>((resolve) => {
						release = resolve;
					}),
			);
			const inFlight = session.prompt("同目录切换期间在飞");
			await vi.waitFor(() => expect(release).toBeDefined());
			await session.setCwd(dir);
			expect(session.workspaceGeneration).toBe(0);

			release();
			await inFlight;
			expect(runtime.prompt).toHaveBeenCalledTimes(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("removeConversation 关闭投递队列并回发 prompt_rejected", async () => {
		const { session, conv, emitted } = makeHarness();
		const killAll = vi.fn();
		const other = {
			...conv,
			id: "c2",
			sessionId: "sess-2",
			messages: [],
			messageIds: new Set<string>(),
			queue: { steering: [] as string[], followUp: [] as string[] },
			delivery: undefined,
			terminals: { list: () => [], killAll, countBlockingLive: () => 0 },
		};
		session.convs.set("c2", other);
		session.switchingWorkspace = true;
		session.parkPrompt(other, "待删会话消息", undefined, false, "", "turn-remove");
		expect(other.delivery.size).toBe(1);

		session.removeConversation("c2");

		expect(session.convs.has("c2")).toBe(false);
		expect(other.delivery.size).toBe(0);
		expect(killAll).toHaveBeenCalledTimes(1);
		expect(
			emitted.some(
				(m) => m.type === "prompt_rejected" && m.clientTurnId === "turn-remove" && m.text === "待删会话消息",
			),
		).toBe(true);
	});

	it("editMessage 遇门关：回滚 isStreaming、清除旧乐观消息，排空后重建新乐观气泡", async () => {
		const { session, conv, runtime, emitted } = makeHarness({ conv: { isStreaming: true } });
		session.switchingWorkspace = true;
		conv.messages.push({ id: "u-pending-old", role: "user", content: [{ type: "text", text: "旧" }] });
		conv.messageIds.add("u-pending-old");
		conv.turnTiming = { startedAt: Date.now() };

		await session.promptConv(conv, "edited", undefined, false, "", "u-pending-old", "turn-edit");

		expect(conv.messages).toHaveLength(0);
		expect(conv.messageIds.has("u-pending-old")).toBe(false);
		expect(conv.isStreaming).toBe(false);
		expect(conv.turnTiming?.finishedAt).toBeDefined();
		expect(conv.delivery.size).toBe(1);
		const payload = conv.delivery.pending[0].items[0];
		expect(payload.existingOptimisticId).toBeUndefined();
		expect(payload.clientTurnId).toBe("turn-edit");

		session.switchingWorkspace = false;
		await session.drainDelivery(conv);
		expect(runtime.prompt).toHaveBeenCalledTimes(1);
		expect(conv.messages).toHaveLength(1);
		expect(conv.messages[0].id).not.toBe("u-pending-old");
		expect(conv.messages[0].id.startsWith("u-pending-")).toBe(true);
		expect(emitted.some((m) => m.type === "prompt_rejected")).toBe(false);
	});

	it("sendRuntimePrompt 失败（非退役错误）回发 prompt_rejected(clientTurnId)", async () => {
		const { session, emitted } = makeHarness({
			runtime: { prompt: vi.fn().mockRejectedValue(new Error("RPC down")) },
		});
		await session.prompt("失败消息", undefined, false, "turn-fail");

		expect(
			emitted.some((m) => m.type === "prompt_rejected" && m.clientTurnId === "turn-fail" && m.text === "失败消息"),
		).toBe(true);
		expect(emitted.some((m) => m.type === "notice" && m.level === "error")).toBe(true);
	});

	it("排空投递遇非退役错误走 onDropped('failed') 并清空队首；SessionRetiredError 保留队列", async () => {
		{
			const { session, conv, emitted } = makeHarness({
				runtime: { prompt: vi.fn().mockRejectedValue(new Error("drain boom")) },
			});
			const dropped = wrapOnDropped(session);
			session.switchingWorkspace = true;
			await session.prompt("排空失败消息", undefined, false, "turn-drainfail");
			session.switchingWorkspace = false;

			await session.drainDelivery(conv);
			expect(dropped).toHaveLength(1);
			expect(dropped[0].reason).toBe("failed");
			expect(conv.delivery.size).toBe(0);
			expect(
				emitted.some(
					(m) => m.type === "prompt_rejected" && m.clientTurnId === "turn-drainfail" && m.text === "排空失败消息",
				),
			).toBe(true);
		}
		{
			const { session, conv, runtime } = makeHarness({
				runtime: { prompt: vi.fn().mockRejectedValue(new SessionRetiredError("retired")) },
			});
			const dropped = wrapOnDropped(session);
			session.switchingWorkspace = true;
			await session.prompt("退役重试消息", undefined, false, "turn-retry");
			session.switchingWorkspace = false;

			await session.drainDelivery(conv);
			expect(dropped).toHaveLength(0);
			expect(conv.delivery.size).toBe(1);
			expect(conv.promptInFlight).toBe(false);
			expect(runtime.prompt).toHaveBeenCalledTimes(1);
		}
	});
});
