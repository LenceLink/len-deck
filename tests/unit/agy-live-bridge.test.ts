import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgyConnectClient, AgyStateUpdateEnvelope } from "../../server/universal/agy-connect-client.js";
import {
	canUseAgyLiveBridge,
	claimAgyDriverStream,
	hasActiveAgyLiveBridge,
	isAgyDriverStreamClaimed,
	releaseAgyDriverStream,
	startAgyLiveBridge,
	stopAgyLiveBridge,
} from "../../server/universal/agy-live-bridge.js";
import type { AgyWakeupHost } from "../../server/universal/agy-wakeup-sync.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

/** 构造最小可用的 UniversalConversation */
function makeConv(id: string, driverSessionId: string): UniversalConversation {
	return {
		id,
		title: "外部会话",
		cwd: "/w",
		engine: "agy",
		driverSessionId,
		createdAt: 1,
		updatedAt: 1,
		messages: [],
		agySyncedStep: -1,
	} as unknown as UniversalConversation;
}

/** 构造 mock 宿主：conversations 直接持有会话对象，flushSnapshot / queueWrite 可断言 */
function makeHost(conv: UniversalConversation) {
	const host: AgyWakeupHost = {
		disposed: false,
		conversations: new Map([[conv.id, conv]]),
		agyRollbackSyncSuppressed: new Set<string>(),
		activeConvId: conv.id,
		currentModel: "model-x",
		engine: "agy",
		store: { loadConversation: () => conv, queueWrite: vi.fn() },
		isConvStreaming: vi.fn(() => false),
		flushSnapshot: vi.fn(),
		refreshSessions: vi.fn(async () => {}),
		hasAgyMessagesChanged: (prev, next) => JSON.stringify(prev) !== JSON.stringify(next),
		reconcileAgyStatsFromMessages: vi.fn(() => false),
	};
	return host;
}

/** 构造 mock 客户端：流订阅挂起直到 abort，onUpdate 由测试手动驱动 */
function makeClient(hasLiveServer = true) {
	const calls: Array<{ conversationId: string; onUpdate: (e: AgyStateUpdateEnvelope) => void; signal?: AbortSignal }> =
		[];
	const streamAgentState = vi.fn(
		(conversationId: string, onUpdate: (e: AgyStateUpdateEnvelope) => void, options?: { signal?: AbortSignal }) => {
			calls.push({ conversationId, onUpdate, signal: options?.signal });
			return new Promise<void>((resolve) => {
				const signal = options?.signal;
				if (signal?.aborted) {
					resolve();
					return;
				}
				signal?.addEventListener("abort", () => resolve(), { once: true });
			});
		},
	);
	const hasLiveServerFn = vi.fn(async (_options?: { allowIdeFallback?: boolean }) => hasLiveServer);
	const client = {
		routeKey: "official",
		hasLiveServer: hasLiveServerFn,
		streamAgentState,
	} as unknown as AgyConnectClient;
	return { client, calls, streamAgentState, hasLiveServer: hasLiveServerFn };
}

/** 推进节流定时器，让排队的 flushSnapshot 落地 */
async function flushTimers() {
	await vi.advanceTimersByTimeAsync(60);
}

const runningFrame: AgyStateUpdateEnvelope = {
	update: {
		status: "CASCADE_RUN_STATUS_RUNNING",
		mainTrajectoryUpdate: {
			stepsUpdate: {
				indices: [0, 1],
				steps: [
					{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { userResponse: "你好" } },
					{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "你好，有什么可以帮你？" } },
				],
				totalLength: 2,
			},
		},
	},
};

const idleFrame: AgyStateUpdateEnvelope = {
	update: { status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true },
};

describe("agy-live-bridge", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		releaseAgyDriverStream("sess-1");
		vi.useRealTimers();
	});

	it("流式帧驱动 conv.messages 与 externalWorking 刷新，并经 host.flushSnapshot 推送", async () => {
		const conv = makeConv("agy-1", "sess-1");
		const host = makeHost(conv);
		const { client, calls, hasLiveServer } = makeClient();
		const onFallback = vi.fn();

		await expect(startAgyLiveBridge(host, conv, "/w", { client, onFallback, flushIntervalMs: 10 })).resolves.toBe(true);
		expect(hasLiveServer).toHaveBeenCalledWith({ allowIdeFallback: true });
		expect(calls).toHaveLength(1);
		expect(calls[0].conversationId).toBe("sess-1");
		expect(hasActiveAgyLiveBridge(host, "agy-1")).toBe(true);
		expect(hasLiveServer).toHaveBeenCalledTimes(1);

		calls[0].onUpdate(runningFrame);
		// 流首帧即视为活跃，抑制 transcript 轮询争写；RUNNING 状态同步到 externalWorking
		expect(hasActiveAgyLiveBridge(host, "agy-1")).toBe(true);
		expect(conv.externalWorking).toBe(true);
		expect(conv.messages.map((m) => m.id)).toEqual(["agy-live-u-0", "agy-live-a-1"]);
		expect(conv.agySyncedStep).toBe(1);
		await flushTimers();
		// 消息与 RUNNING 状态同帧到达：合并为一次强制全量刷新（首次 attached 无需落盘）
		expect(host.flushSnapshot).toHaveBeenCalledTimes(1);
		expect(host.flushSnapshot).toHaveBeenCalledWith(true);
		expect(host.store.queueWrite).not.toHaveBeenCalled();

		// 回合结束：RUNNING -> IDLE，externalWorking 清除、落盘并刷新侧栏
		calls[0].onUpdate(idleFrame);
		expect(conv.externalWorking).toBeUndefined();
		await flushTimers();
		expect(host.flushSnapshot).toHaveBeenCalledTimes(2);
		expect(host.store.queueWrite).toHaveBeenCalledWith("/w", conv);
		expect(host.refreshSessions).toHaveBeenCalledTimes(1);
		expect(onFallback).not.toHaveBeenCalled();
		expect(host.isConvStreaming).toHaveBeenCalledWith("agy-1");
	});

	it("空步骤帧不清空已有历史消息", async () => {
		const conv = makeConv("agy-1", "sess-1");
		conv.messages = [
			{ id: "u-old", role: "user", content: [{ type: "text", text: "历史" }], timestamp: 1 },
		] as UniversalConversation["messages"];
		const host = makeHost(conv);
		const { client, calls } = makeClient();
		await startAgyLiveBridge(host, conv, "/w", { client, flushIntervalMs: 10 });
		calls[0].onUpdate(idleFrame);
		expect(conv.messages.map((m) => m.id)).toEqual(["u-old"]);
	});

	it("driver 接管互斥：claimAgyDriverStream 期间跳过旁观写回，释放后恢复", async () => {
		const conv = makeConv("agy-1", "sess-1");
		const host = makeHost(conv);
		const { client, calls } = makeClient();
		await startAgyLiveBridge(host, conv, "/w", { client, flushIntervalMs: 10 });

		claimAgyDriverStream("sess-1");
		expect(isAgyDriverStreamClaimed("sess-1")).toBe(true);
		calls[0].onUpdate(runningFrame);
		expect(conv.messages).toHaveLength(0);
		expect(conv.externalWorking).toBeUndefined();

		releaseAgyDriverStream("sess-1");
		calls[0].onUpdate(runningFrame);
		expect(conv.messages).toHaveLength(2);
		// 释放后重放同一帧：消息与 RUNNING 状态一并写回（接管期间积压的状态不丢失）
		expect(conv.externalWorking).toBe(true);
		calls[0].onUpdate(idleFrame);
		expect(conv.messages).toHaveLength(2);
		expect(conv.externalWorking).toBeUndefined();
	});

	it("本端流式执行或回滚抑制期间不写回", async () => {
		const conv = makeConv("agy-1", "sess-1");
		const host = makeHost(conv);
		(host.isConvStreaming as ReturnType<typeof vi.fn>).mockReturnValue(true);
		const { client, calls } = makeClient();
		await startAgyLiveBridge(host, conv, "/w", { client, flushIntervalMs: 10 });
		calls[0].onUpdate(runningFrame);
		expect(conv.messages).toHaveLength(0);

		(host.isConvStreaming as ReturnType<typeof vi.fn>).mockReturnValue(false);
		host.agyRollbackSyncSuppressed.add("agy-1");
		calls[0].onUpdate(runningFrame);
		expect(conv.messages).toHaveLength(0);
	});

	it("无存活 server 时直接降级：调用 onFallback、不订阅流", async () => {
		const conv = makeConv("agy-1", "sess-1");
		const host = makeHost(conv);
		const { client, streamAgentState } = makeClient(false);
		const onFallback = vi.fn();
		await expect(startAgyLiveBridge(host, conv, "/w", { client, onFallback })).resolves.toBe(false);
		expect(onFallback).toHaveBeenCalledTimes(1);
		expect(streamAgentState).not.toHaveBeenCalled();
	});

	it("流报错重连超限后降级 onFallback 并清理桥接；stopAgyLiveBridge 取消订阅且不再降级", async () => {
		const conv = makeConv("agy-1", "sess-1");
		const host = makeHost(conv);
		const { client, streamAgentState } = makeClient();
		streamAgentState.mockImplementation(async () => {
			throw new Error("boom");
		});
		const onFallback = vi.fn();
		await startAgyLiveBridge(host, conv, "/w", { client, onFallback, flushIntervalMs: 10 });
		// 退避序列 500/1000/2000/5000ms：推进完 4 次重试后应触发降级
		await vi.advanceTimersByTimeAsync(10_000);
		expect(streamAgentState).toHaveBeenCalledTimes(5);
		expect(onFallback).toHaveBeenCalledTimes(1);
		expect(hasActiveAgyLiveBridge(host, "agy-1")).toBe(false);

		// 第二轮：正常挂起的流被 stopAgyLiveBridge 取消，不得再触发降级
		const { client: client2, calls: calls2 } = makeClient();
		await startAgyLiveBridge(host, conv, "/w", { client: client2, onFallback, flushIntervalMs: 10 });
		calls2[0].onUpdate(runningFrame);
		expect(hasActiveAgyLiveBridge(host, "agy-1")).toBe(true);
		stopAgyLiveBridge(host, "agy-1");
		expect(hasActiveAgyLiveBridge(host, "agy-1")).toBe(false);
		expect(calls2[0].signal?.aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(onFallback).toHaveBeenCalledTimes(1);
		expect(host.flushSnapshot).not.toHaveBeenCalledWith(true);
	});

	it("同一 driverSessionId 重复 start 复用现有桥接；会话不可桥接（无 driverSessionId / 临时会话）时降级", async () => {
		const conv = makeConv("agy-1", "sess-1");
		const host = makeHost(conv);
		const { client, calls } = makeClient();
		const onFallback = vi.fn();
		await startAgyLiveBridge(host, conv, "/w", { client, flushIntervalMs: 10 });
		await expect(startAgyLiveBridge(host, conv, "/w", { client, onFallback })).resolves.toBe(true);
		expect(calls).toHaveLength(1);
		stopAgyLiveBridge(host, "agy-1");

		const ephemeral = makeConv("agy-2", "sess-2");
		ephemeral.isEphemeral = true;
		await expect(startAgyLiveBridge(host, ephemeral, "/w", { client, onFallback })).resolves.toBe(false);
		const noSession = makeConv("agy-3", "");
		await expect(startAgyLiveBridge(host, noSession, "/w", { client, onFallback })).resolves.toBe(false);
		expect(onFallback).toHaveBeenCalledTimes(2);
	});

	it("稀疏局部帧不会清空已有历史，完整基线覆写时保留既有 assistant 的 usage", async () => {
		const conv = makeConv("agy-sparse", "sess-sparse");
		conv.messages = [
			{ id: "agy-live-u-0", role: "user", content: [{ type: "text", text: "旧问题" }], timestamp: 1000 },
			{
				id: "agy-live-a-1",
				role: "assistant",
				content: [{ type: "text", text: "旧回答" }],
				timestamp: 1001,
				usage: { inputTokens: 120, outputTokens: 30 },
			} as unknown as UniversalConversation["messages"][number],
		];
		const host = makeHost(conv);
		const { client, calls } = makeClient();
		await startAgyLiveBridge(host, conv, "/w", { client, flushIntervalMs: 5 });

		// 仅推送 step 5（缺少 step 0，非完整基线）：绝不能覆写清空已有历史
		calls[0].onUpdate({
			update: {
				status: "CASCADE_RUN_STATUS_RUNNING",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [5],
						totalLength: 6,
						steps: [{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "局部" } }],
					},
				},
			},
		});
		expect(conv.messages).toHaveLength(2);
		expect(conv.messages[0].id).toBe("agy-live-u-0");

		// 推送完整基线（0..1，totalLength=2）：允许更新内容，同时保留既有 usage
		calls[0].onUpdate({
			update: {
				status: "CASCADE_RUN_STATUS_IDLE",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [0, 1],
						totalLength: 2,
						steps: [
							{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "旧问题" }] } },
							{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "更新后回答" } },
						],
					},
				},
			},
		});
		expect(conv.messages).toHaveLength(2);
		expect((conv.messages[1] as unknown as { usage?: unknown }).usage).toEqual({
			inputTokens: 120,
			outputTokens: 30,
		});
		stopAgyLiveBridge(host, "agy-sparse");
	});

	it("在 hasLiveServer 异步探活期间调用 stopAgyLiveBridge 不会幽灵启动后台流", async () => {
		const conv = makeConv("agy-race", "sess-race");
		const host = makeHost(conv);
		let resolveProbe!: (ok: boolean) => void;
		const streamSpy = vi.fn(async () => {});
		const client = {
			hasLiveServer: vi.fn(
				() =>
					new Promise<boolean>((resolve) => {
						resolveProbe = resolve;
					}),
			),
			streamAgentState: streamSpy,
		} as unknown as AgyConnectClient;

		const startPromise = startAgyLiveBridge(host, conv, "/w", { client });
		stopAgyLiveBridge(host, "agy-race");
		resolveProbe(true);
		await expect(startPromise).resolves.toBe(false);
		expect(streamSpy).not.toHaveBeenCalled();
	});

	it("拒绝 uconv-*、agy-quick 与 agy-acp 会话启动 live bridge，防止跨进程覆盖消息", async () => {
		const { client, hasLiveServer, streamAgentState } = makeClient(true);
		const onFallback = vi.fn();

		const uconv = makeConv("uconv-1797572705009-1a08f567", "sess-uconv");
		const uconvHost = makeHost(uconv);
		expect(canUseAgyLiveBridge(uconvHost, uconv)).toBe(false);
		await expect(startAgyLiveBridge(uconvHost, uconv, "/w", { client, onFallback })).resolves.toBe(false);

		const quickConv = makeConv("agy-quick-mirror", "sess-quick");
		quickConv.engine = "agy-quick";
		const quickHost = makeHost(quickConv);
		quickHost.engine = "agy-quick";
		expect(canUseAgyLiveBridge(quickHost, quickConv)).toBe(false);
		await expect(startAgyLiveBridge(quickHost, quickConv, "/w", { client, onFallback })).resolves.toBe(false);

		const acpConv = makeConv("agy-acp-mirror", "sess-acp");
		const acpHost = makeHost(acpConv);
		acpHost.driver = { id: "agy-acp" };
		expect(canUseAgyLiveBridge(acpHost, acpConv)).toBe(false);
		await expect(startAgyLiveBridge(acpHost, acpConv, "/w", { client, onFallback })).resolves.toBe(false);

		expect(hasLiveServer).not.toHaveBeenCalled();
		expect(streamAgentState).not.toHaveBeenCalled();
		expect(onFallback).toHaveBeenCalledTimes(3);
	});

	it("滞后投影（maxStepIndex < agySyncedStep）不得覆写已有历史消息", async () => {
		const conv = makeConv("agy-stale", "sess-stale");
		conv.agySyncedStep = 10;
		conv.messages = [
			{ id: "agy-u-0", role: "user", content: [{ type: "text", text: "第一轮" }], timestamp: 1000 },
			{ id: "agy-a-1", role: "assistant", content: [{ type: "text", text: "回复一" }], timestamp: 1001 },
			{ id: "agy-u-9", role: "user", content: [{ type: "text", text: "后续问题" }], timestamp: 2000 },
			{ id: "agy-a-10", role: "assistant", content: [{ type: "text", text: "后续回复" }], timestamp: 2001 },
		] as UniversalConversation["messages"];
		const host = makeHost(conv);
		const { client, calls } = makeClient();
		await startAgyLiveBridge(host, conv, "/w", { client, flushIntervalMs: 5 });

		// 推送仅含 step 0..1 的完整基线（maxStepIndex=1 < agySyncedStep=10）：必须拒绝覆写
		calls[0].onUpdate(runningFrame);
		expect(conv.messages.map((m) => m.id)).toEqual(["agy-u-0", "agy-a-1", "agy-u-9", "agy-a-10"]);
		expect(conv.agySyncedStep).toBe(10);
		stopAgyLiveBridge(host, "agy-stale");
	});

	it("外部原生 agy 开始执行或推送新消息时清理上一轮遗留的 turnTiming 防止 Working 计时跳动", async () => {
		const conv = makeConv("agy-timing", "sess-timing");
		conv.turnTiming = { startedAt: 1000, finishedAt: 2000 };
		const host = makeHost(conv);
		const { client, calls } = makeClient();
		await startAgyLiveBridge(host, conv, "/w", { client, flushIntervalMs: 5 });

		calls[0].onUpdate(runningFrame);
		expect(conv.externalWorking).toBe(true);
		expect(conv.turnTiming).toBeUndefined();
		stopAgyLiveBridge(host, "agy-timing");
	});

	it("外部旁观同步 backgroundTasksUpdate 并转发 requestedInteraction 审批/提问及消框", async () => {
		const conv = makeConv("agy-ext-ui", "sess-ext-ui");
		const syncedTasks: unknown[] = [];
		const approvals: Array<{
			requestId: string;
			toolName: string;
			respond: (d: "approve" | "edit" | "deny") => Promise<boolean>;
		}> = [];
		const questions: Array<{
			requestId: string;
			respond: (a: Array<{ id: string; selected: string[] }>) => Promise<boolean>;
		}> = [];
		const resolved: Array<{ requestId: string; kind: string }> = [];
		const host = {
			...makeHost(conv),
			syncAgyBackgroundTasks: (_cid: string, tasks: unknown[]) => syncedTasks.push(tasks),
			onAgyExternalApprovalRequest: (
				_c: UniversalConversation,
				requestId: string,
				toolName: string,
				_params: Record<string, unknown>,
				respond: (d: "approve" | "edit" | "deny") => Promise<boolean>,
			) => approvals.push({ requestId, toolName, respond }),
			onAgyExternalQuestionRequest: (
				_c: UniversalConversation,
				requestId: string,
				_q: unknown[],
				respond: (a: Array<{ id: string; selected: string[] }>) => Promise<boolean>,
			) => questions.push({ requestId, respond }),
			onAgyExternalInteractionResolved: (_cid: string, requestId: string, kind: string) =>
				resolved.push({ requestId, kind }),
		} as unknown as AgyWakeupHost;

		const handleUserInteraction = vi.fn(async () => ({}));
		const { client, calls } = makeClient();
		(client as unknown as Record<string, unknown>).handleUserInteraction = handleUserInteraction;
		await startAgyLiveBridge(host, conv, "/w", { client, flushIntervalMs: 5 });

		calls[0].onUpdate({
			update: {
				trajectoryId: "traj-ext",
				status: "CASCADE_RUN_STATUS_WAITING_FOR_USER",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [0, 1],
						steps: [
							{
								type: "CORTEX_STEP_TYPE_RUN_COMMAND",
								status: "CORTEX_STEP_STATUS_WAITING",
								metadata: { toolCall: { id: "tc-run", name: "run_command" } },
								requestedInteraction: { runCommand: { proposedCommandLine: "ls -la" } },
							},
							{
								type: "CORTEX_STEP_TYPE_ASK_QUESTION",
								status: "CORTEX_STEP_STATUS_WAITING",
								metadata: { toolCall: { id: "tc-ask", name: "ask_user_question" } },
								requestedInteraction: {
									askQuestion: {
										questions: [{ id: "q1", question: "选哪个？", options: [{ id: "opt1", text: "方案一" }] }],
									},
								},
							},
						],
						totalLength: 2,
					},
				},
				backgroundTasksUpdate: {
					indices: [0],
					backgroundTasks: [{ taskSnapshot: { taskId: "sess-ext-ui/task-2", description: "bg build" } }],
					totalLength: 1,
				},
			},
		});

		expect(syncedTasks).toHaveLength(1);
		expect(approvals).toHaveLength(1);
		expect(approvals[0].toolName).toBe("run_command");
		expect(questions).toHaveLength(1);

		expect(await approvals[0].respond("approve")).toBe(true);
		expect(handleUserInteraction).toHaveBeenCalledWith(
			"sess-ext-ui",
			expect.objectContaining({
				trajectoryId: "traj-ext",
				stepIndex: 0,
				runCommand: expect.objectContaining({ confirm: true, proposedCommandLine: "ls -la" }),
			}),
		);

		// 终端侧完成提问后从 waiting 中消失：自动通知消框
		calls[0].onUpdate({
			update: {
				trajectoryId: "traj-ext",
				status: "CASCADE_RUN_STATUS_IDLE",
				fullyIdle: true,
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [1],
						steps: [{ type: "CORTEX_STEP_TYPE_ASK_QUESTION", status: "CORTEX_STEP_STATUS_DONE" }],
						totalLength: 2,
					},
				},
			},
		});
		expect(resolved).toEqual([{ requestId: questions[0].requestId, kind: "question" }]);
		stopAgyLiveBridge(host, "agy-ext-ui");
	});

	it("外部旁观/后台唤醒流收到 update_steps 时同步任务面板", async () => {
		const conv = makeConv("agy-plan", "sess-plan");
		const syncedPlans: unknown[] = [];
		const host = {
			...makeHost(conv),
			syncAgyPlanSteps: (_cid: string, rawSteps: unknown) => syncedPlans.push(rawSteps),
		} as unknown as AgyWakeupHost;
		const { client, calls } = makeClient();
		await startAgyLiveBridge(host, conv, "/w", { client, flushIntervalMs: 5 });

		calls[0].onUpdate({
			update: {
				status: "CASCADE_RUN_STATUS_RUNNING",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [0],
						steps: [
							{
								type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
								status: "CORTEX_STEP_STATUS_DONE",
								plannerResponse: {
									toolCalls: [
										{
											id: "tc-plan-1",
											name: "update_steps",
											argumentsJson: JSON.stringify({
												steps: [
													{ title: "Step 1", status: "done" },
													{ title: "Step 2", status: "in_progress" },
												],
											}),
										},
									],
								},
							},
						],
						totalLength: 1,
					},
				},
			},
		});

		expect(syncedPlans).toHaveLength(1);
		expect(syncedPlans[0]).toEqual([
			{ title: "Step 1", status: "done" },
			{ title: "Step 2", status: "in_progress" },
		]);
		stopAgyLiveBridge(host, "agy-plan");
	});

	it("stopAgyLiveBridge 消框时若宿主触发 respond('deny')，绝不向服务端误发拒绝", async () => {
		const conv = makeConv("agy-stop-deny", "sess-stop-deny");
		let savedRespond: ((decision: "approve" | "edit" | "deny") => Promise<boolean>) | null = null;
		const resolved: string[] = [];
		const host = {
			...makeHost(conv),
			onAgyExternalApprovalRequest: (
				_c: UniversalConversation,
				_reqId: string,
				_tool: string,
				_params: Record<string, unknown>,
				respond: (decision: "approve" | "edit" | "deny") => Promise<boolean>,
			) => {
				savedRespond = respond;
			},
			onAgyExternalInteractionResolved: (_cid: string, reqId: string) => {
				resolved.push(reqId);
				// 模拟 approvalCoordinator.resolve(..., "deny") 在消框瞬间同步回调 bridgeDriver.respondApproval
				void savedRespond?.("deny");
			},
		} as unknown as AgyWakeupHost;
		const handleUserInteraction = vi.fn().mockResolvedValue({});
		const { client, calls } = makeClient();
		(client as unknown as Record<string, unknown>).handleUserInteraction = handleUserInteraction;
		await startAgyLiveBridge(host, conv, "/w", { client, flushIntervalMs: 5 });

		calls[0].onUpdate({
			update: {
				trajectoryId: "traj-stop",
				status: "CASCADE_RUN_STATUS_WAITING_FOR_USER",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [0],
						steps: [
							{
								type: "CORTEX_STEP_TYPE_RUN_COMMAND",
								status: "CORTEX_STEP_STATUS_WAITING",
								metadata: { toolCall: { id: "tc-stop-1", name: "run_command" } },
								requestedInteraction: { runCommand: { proposedCommandLine: "rm -rf /tmp/x" } },
							},
						],
						totalLength: 1,
					},
				},
			},
		});

		expect(savedRespond).toBeTruthy();
		stopAgyLiveBridge(host, "agy-stop-deny");
		await Promise.resolve();
		expect(resolved).toHaveLength(1);
		expect(handleUserInteraction).not.toHaveBeenCalled();
	});
});
