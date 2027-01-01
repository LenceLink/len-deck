import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { PromptAttachment } from "../../server/protocol.js";
import {
	AgyConnectError,
	type AgyConnectClient,
	type AgyStateUpdateEnvelope,
} from "../../server/universal/agy/agy-connect-client.js";
import type { AgentEventSink, DriverModelInfo } from "../../server/universal/driver-base.js";
import { AgyNativeDriver } from "../../server/universal/drivers/agy-native.js";
import { AgyCascadeProjection } from "../../server/universal/agy/agy-state-mapper.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";
import {
	applyAgyNativeExternalSnapshot,
	hasAgyMessagesChanged,
	setDriverSessionId,
	stopAgyWatcher,
	type AgyWakeupHost,
} from "../../server/universal/agy/agy-wakeup-sync.js";
import { AGY_DEFAULT_MODELS } from "../../server/universal/drivers/agy.js";
import { getAgyMagpieDualRoute, setAgyMagpieDualRoute } from "../../server/domains/agy-magpie-route.js";

interface StreamCall {
	conversationId: string;
	onUpdate: (envelope: AgyStateUpdateEnvelope) => void;
	options?: { signal?: AbortSignal; autoStart?: boolean };
	close: () => void;
}

/** 构造 mock AgyConnectClient：所有 RPC 均为可断言 vi.fn，流订阅默认挂起直到 abort */
function createMockClient() {
	const streams: StreamCall[] = [];
	const startCascade = vi.fn(async (_workspaceUris: string[], _opts?: Record<string, unknown>) => "cascade-new");
	const sendCascadeUserMessage = vi.fn(async (_req: Record<string, unknown>) => ({}));
	const cancelInvocation = vi.fn(async (_cascadeId: string, _killBg?: boolean) => {});
	const cancelSteps = vi.fn(async (_cascadeId: string, _stepIndices: number[]) => {});
	const handleUserInteraction = vi.fn(async (_cascadeId: string, _interaction: Record<string, unknown>) => ({}));
	const loadTrajectory = vi.fn(async (_cascadeId: string) => ({}));
	const revertToStep = vi.fn(async (_cascadeId: string, _stepIndex: number) => ({}));
	const deleteTrajectory = vi.fn(async (_cascadeId: string) => {});
	const getModelConfigData = vi.fn(async (_options?: { forceRefresh?: boolean; autoStart?: boolean }) => ({}));
	const getSlashCommands = vi.fn(async (_params?: Record<string, unknown>) => [] as Array<Record<string, unknown>>);
	const getAgentScripts = vi.fn(async (_workspaceUris: string[]) => ({
		agentScripts: [] as Array<Record<string, unknown>>,
		agentCustomizations: [] as Array<Record<string, unknown>>,
	}));
	const forkConversation = vi.fn(async (_params?: Record<string, unknown>): Promise<Record<string, unknown>> => ({
		newCascadeId: "cascade-fork",
	}));
	const getModelResponse = vi.fn(async (_params?: Record<string, unknown>): Promise<Record<string, unknown>> => ({
		text: "ok",
		model: "MODEL_OK",
	}));
	const requestAgentQuota = vi.fn(async (): Promise<Record<string, unknown>> => ({ groups: [] }));
	const getPermissionSettings = vi.fn(async () => ({ globalPreset: 1 }));
	const updatePermissionSettings = vi.fn(async (_preset: number) => ({}));
	const streamAgentState = vi.fn(
		(
			conversationId: string,
			onUpdate: (envelope: AgyStateUpdateEnvelope) => void,
			options?: { signal?: AbortSignal; autoStart?: boolean },
		): Promise<void> => {
			let resolveStream!: () => void;
			const p = new Promise<void>((resolve) => {
				resolveStream = resolve;
				const signal = options?.signal;
				if (signal?.aborted) {
					resolve();
					return;
				}
				signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			streams.push({ conversationId, onUpdate, options, close: () => resolveStream() });
			return p;
		},
	);

	const client = {
		startCascade,
		sendCascadeUserMessage,
		cancelInvocation,
		cancelSteps,
		handleUserInteraction,
		loadTrajectory,
		revertToStep,
		deleteTrajectory,
		getModelConfigData,
		streamAgentState,
		getSlashCommands,
		getAgentScripts,
		forkConversation,
		getModelResponse,
		requestAgentQuota,
		getPermissionSettings,
		updatePermissionSettings,
	} as unknown as AgyConnectClient;

	return {
		client,
		streams,
		startCascade,
		sendCascadeUserMessage,
		cancelInvocation,
		cancelSteps,
		handleUserInteraction,
		loadTrajectory,
		revertToStep,
		deleteTrajectory,
		getModelConfigData,
		streamAgentState,
		getSlashCommands,
		getAgentScripts,
		forkConversation,
		getModelResponse,
		requestAgentQuota,
		getPermissionSettings,
		updatePermissionSettings,
	};
}

function envelope(update: Record<string, unknown>): AgyStateUpdateEnvelope {
	return { update: update as AgyStateUpdateEnvelope["update"] };
}

/** 记录所有 sink 回调顺序的事件采集器 */
function createRecordingSink(extra: Partial<AgentEventSink> = {}) {
	const events: Array<{ name: string; args: unknown[] }> = [];
	const record =
		(name: string) =>
		(...args: unknown[]) => {
			events.push({ name, args });
		};
	const sink: AgentEventSink = {
		onSessionStarted: record("onSessionStarted"),
		onTextDelta: record("onTextDelta"),
		onThinkingDelta: record("onThinkingDelta"),
		onToolStart: record("onToolStart"),
		onToolEnd: record("onToolEnd"),
		onTurnComplete: record("onTurnComplete"),
		onError: record("onError"),
		...extra,
	};
	return { sink, events };
}

/** 让 mock sendCascadeUserMessage 立即推送 RUNNING → IDLE 终态帧完成本轮 */
function autoCompleteTurn(mock: ReturnType<typeof createMockClient>, conversationId = "cascade-new"): void {
	mock.sendCascadeUserMessage.mockImplementation(async () => {
		const stream = mock.streams[mock.streams.length - 1];
		stream.onUpdate(envelope({ conversationId, status: "CASCADE_RUN_STATUS_RUNNING", fullyIdle: false }));
		stream.onUpdate(envelope({ conversationId, status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
		return {};
	});
}

/** 从 sendCascadeUserMessage 请求体读取 cascadeConfig 关键字段 */
function getCascadeConfig(req: unknown): {
	toolConfig?: { permissionConfig?: { effectivePermissionPreset?: number } };
	plannerConfig?: {
		requestedModel?: { model?: string; alias?: string };
		completionConfigOverride?: { thinkingLevel?: number };
	};
} {
	const cascadeConfig = (req as { cascadeConfig?: unknown } | undefined)?.cascadeConfig;
	return (cascadeConfig && typeof cascadeConfig === "object" ? cascadeConfig : {}) as {
		toolConfig?: { permissionConfig?: { effectivePermissionPreset?: number } };
		plannerConfig?: {
			requestedModel?: { model?: string; alias?: string };
			completionConfigOverride?: { thinkingLevel?: number };
		};
	};
}

/** 构造一个“任意 key 都返回函数”的 Proxy sink（复刻 driver-base 中警示的宿主 Proxy 陷阱） */
function createAllFunctionProxySink(target: AgentEventSink) {
	return new Proxy(target, {
		get(obj, key) {
			const value = Reflect.get(obj, key);
			if (typeof value === "function") return value;
			// 刻意让数据字段与缺失字段都表现为函数，验证驱动只信 supportsApproval/supportsQuestion 布尔位
			return () => {
				(obj as unknown as Record<string, unknown>)[`__proxy_called_${String(key)}`] = true;
			};
		},
	});
}

describe("AgyNativeDriver", () => {
	it("createSession 透传 workspaceUris 与预留的 agentPath / customAgentSpec", async () => {
		const mock = createMockClient();
		const cwd = "/tmp/agy-native-project";
		const driver = new AgyNativeDriver(cwd, {
			client: mock.client,
			agentPath: "/tmp/agents/quick-ask/agent.md",
			customAgentSpec: { name: "quick-ask", tools: ["read"] },
		});

		const cascadeId = await driver.createSession();

		expect(cascadeId).toBe("cascade-new");
		expect(mock.startCascade).toHaveBeenCalledTimes(1);
		expect(mock.startCascade).toHaveBeenCalledWith([pathToFileURL(cwd).href], {
			agentPath: "/tmp/agents/quick-ask/agent.md",
			customAgentSpec: { name: "quick-ask", tools: ["read"] },
		});
		expect(driver.getSessionId()).toBe("cascade-new");
		expect(driver.getActiveSessionId()).toBe("cascade-new");
		expect(driver.hasLiveProcess()).toBe(true);
	});

	it("sendPrompt 完整流式周期：onSessionStarted → thinking → text → tool → toolEnd → onTurnComplete", async () => {
		const mock = createMockClient();
		const ownership: Array<{ sessionId: string; owned: boolean }> = [];
		const driver = new AgyNativeDriver("/tmp/agy-native-project", {
			client: mock.client,
			onDriverOwnershipChange: (sessionId, owned) => ownership.push({ sessionId, owned }),
		});
		const { sink, events } = createRecordingSink();

		// 发送消息时按真实协议时序推帧（此时流订阅已建立）
		mock.sendCascadeUserMessage.mockImplementation(async (req: Record<string, unknown>) => {
			const stream = mock.streams[0];
			expect(stream).toBeTruthy();
			stream.onUpdate(envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
			stream.onUpdate(
				envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_RUNNING", fullyIdle: false }),
			);
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [0],
							totalLength: 1,
							steps: [
								{
									type: "CORTEX_STEP_TYPE_USER_INPUT",
									status: "CORTEX_STEP_STATUS_DONE",
									userInput: {
										items: [{ text: "你好" }],
										clientMessageId: req.clientMessageId,
									},
								},
							],
						},
					},
				}),
			);
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [1],
							totalLength: 2,
							steps: [
								{
									type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
									status: "CORTEX_STEP_STATUS_GENERATING",
									metadata: { createdAt: "2026-12-18T06:09:08.000Z", generatorModel: "MODEL_PLACEHOLDER_M532" },
									plannerResponse: {
										thinking: "先看看目录",
										response: "好的，我来执行",
										toolCalls: [
											{ id: "tc-1", name: "run_command", argumentsJson: JSON.stringify({ CommandLine: "ls" }) },
										],
									},
								},
							],
						},
					},
				}),
			);
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [2],
							totalLength: 3,
							steps: [
								{
									type: "CORTEX_STEP_TYPE_RUN_COMMAND",
									status: "CORTEX_STEP_STATUS_DONE",
									metadata: { toolCall: { id: "tc-1", name: "run_command" } },
									runCommand: {
										output: "Created At: 2026-12-18T06:09:08.000Z\nCompleted At: 2026-12-18T06:09:09.000Z\nfile-a.txt",
									},
								},
							],
						},
					},
				}),
			);
			stream.onUpdate(envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
			return {};
		});

		await driver.sendPrompt("你好", undefined, sink);

		// 新会话自动创建并回调 onSessionStarted
		expect(mock.startCascade).toHaveBeenCalledTimes(1);
		expect(events.map((e) => e.name)).toEqual([
			"onSessionStarted",
			"onThinkingDelta",
			"onTextDelta",
			"onToolStart",
			"onToolEnd",
			"onTurnComplete",
		]);
		expect(events[0].args).toEqual(["cascade-new"]);
		expect(events[1].args).toEqual(["先看看目录"]);
		expect(events[2].args).toEqual(["好的，我来执行"]);
		expect(events[3].args).toEqual(["tc-1", "run_command", { CommandLine: "ls" }]);
		expect(events[4].args).toEqual(["tc-1", { output: "file-a.txt" }]);
		expect(events[5].args[0]).toMatchObject({ model: "default", sessionId: "cascade-new" });

		// 消息发送参数与订阅参数核对
		const sendReq = mock.sendCascadeUserMessage.mock.calls[0][0] as Record<string, unknown>;
		expect(sendReq.cascadeId).toBe("cascade-new");
		expect(String(sendReq.clientMessageId)).toMatch(/^lendeck-/);
		expect(sendReq.items).toEqual([{ text: "你好" }]);
		expect(mock.streamAgentState).toHaveBeenCalledTimes(1);
		const streamCall = mock.streams[0];
		expect(streamCall.conversationId).toBe("cascade-new");
		expect(streamCall.options?.autoStart).toBe(true);
		expect(streamCall.options?.signal).toBeInstanceOf(AbortSignal);
		// 单会话长驻流架构：回合结束后流保持活跃供续聊与外部旁观复用，直到 dispose 才中止
		expect(streamCall.options?.signal?.aborted).toBe(false);
		driver.dispose();
		expect(streamCall.options?.signal?.aborted).toBe(true);
		// 驱动接管回调先 true 后 false
		expect(ownership).toEqual([
			{ sessionId: "cascade-new", owned: true },
			{ sessionId: "cascade-new", owned: false },
		]);
	});

	it("sendPrompt 拼接附件说明并在回调中触发会话标题监听", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		await driver.resumeSession("cascade-title");
		const titles: Array<{ sessionId: string; title: string }> = [];
		driver.onSessionTitleUpdate((sessionId, title) => titles.push({ sessionId, title }));

		mock.sendCascadeUserMessage.mockImplementation(async () => {
			const stream = mock.streams[0];
			stream.onUpdate(
				envelope({
					conversationId: "cascade-title",
					status: "CASCADE_RUN_STATUS_RUNNING",
					title: "目录巡检",
				}),
			);
			stream.onUpdate(
				envelope({ conversationId: "cascade-title", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }),
			);
			return {};
		});

		const { sink, events } = createRecordingSink();
		const attachments: PromptAttachment[] = [
			{ path: "", mode: "quote", quote: { text: "被引用的话", messageId: "m1", role: "assistant" } },
		];
		await driver.sendPrompt("继续", attachments, sink);

		const sendReq = mock.sendCascadeUserMessage.mock.calls[0][0] as { items: Array<{ text: string }> };
		expect(sendReq.items[0].text).toContain("继续");
		expect(sendReq.items[0].text).toContain("[Attachments]");
		expect(sendReq.items[0].text).toContain("<quote>\n被引用的话\n</quote>");
		expect(titles).toEqual([{ sessionId: "cascade-title", title: "目录巡检" }]);
		expect(events.some((e) => e.name === "onError")).toBe(false);
	});

	it("steerTurn 仅在活跃轮次期间允许插队，成功后合成 onUserMessageChunk，失败返回 { ok: false, reason }", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });

		// 无 sessionId 且无活跃会话：直接拒绝
		const emptyRes = await driver.steerTurn("", "插队消息");
		expect(emptyRes.ok).toBe(false);
		expect(emptyRes.reason).toBeTruthy();
		expect(mock.sendCascadeUserMessage).not.toHaveBeenCalled();

		// 有 sessionId 但当前没有运行中的轮次：拒绝插队（由上层降级排队）
		const idleRes = await driver.steerTurn("cascade-steer", "插队消息");
		expect(idleRes.ok).toBe(false);
		expect(idleRes.reason).toContain("没有运行中的轮次");
		expect(mock.sendCascadeUserMessage).not.toHaveBeenCalled();

		// 启动一个运行中的轮次后再插队
		await driver.resumeSession("cascade-steer");
		const userChunks: string[] = [];
		const { sink } = createRecordingSink({
			onUserMessageChunk: (text: string) => userChunks.push(text),
		});
		const turnPromise = driver.sendPrompt("主任务", undefined, sink);
		// 主消息尚未发出（仍在等待首帧基线快进）时，steerTurn 应拒绝抢跑
		const earlySteer = await driver.steerTurn("cascade-steer", "过早插队");
		expect(earlySteer.ok).toBe(false);
		mock.streams[0].onUpdate(
			envelope({
				conversationId: "cascade-steer",
				status: "CASCADE_RUN_STATUS_IDLE",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [0],
						totalLength: 1,
						steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "主任务" }] } }],
					},
				},
			}),
		);
		// 等待首帧基线解锁并让 sendPrompt 发出主消息
		await new Promise((r) => setTimeout(r, 10));

		const okRes = await driver.steerTurn("cascade-steer", "插队消息");
		expect(okRes).toEqual({ ok: true });
		const steerCall = mock.sendCascadeUserMessage.mock.calls.find(
			(c) =>
				typeof (c[0] as Record<string, unknown>)?.clientMessageId === "string" &&
				String((c[0] as Record<string, unknown>).clientMessageId).startsWith("lendeck-steer-"),
		);
		expect(steerCall).toBeTruthy();
		const steerReq = steerCall![0] as Record<string, unknown>;
		expect(steerReq.cascadeId).toBe("cascade-steer");
		expect(steerReq.items).toEqual([{ text: "插队消息" }]);
		// RPC 返回仅表示已受理，不抢先合成气泡；须等服务端 USER_INPUT step 按真实 stepIndex 回流才落位
		expect(userChunks).toEqual([]);

		mock.streams[0].onUpdate(
			envelope({
				conversationId: "cascade-steer",
				status: "CASCADE_RUN_STATUS_RUNNING",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [1],
						totalLength: 2,
						steps: [
							{
								type: "CORTEX_STEP_TYPE_USER_INPUT",
								userInput: {
									clientMessageId: String(steerReq.clientMessageId),
									items: [{ text: "插队消息" }],
								},
							},
						],
					},
				},
			}),
		);
		expect(userChunks).toEqual(["插队消息"]);

		mock.sendCascadeUserMessage.mockRejectedValueOnce(new Error("server unreachable"));
		const failRes = await driver.steerTurn("cascade-steer", "再插一条");
		expect(failRes.ok).toBe(false);
		expect(failRes.reason).toContain("server unreachable");

		await driver.abort();
		await turnPromise;
	});

	it("steerTurn 已成功发出但回合正常结束前仍未收到 USER_INPUT 回执时，收尾兜底 flush 一次防误重发", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		await driver.resumeSession("cascade-steer-flush");
		const userChunks: string[] = [];
		const { sink } = createRecordingSink({
			onUserMessageChunk: (text: string) => userChunks.push(text),
		});
		const turnPromise = driver.sendPrompt("主任务", undefined, sink);
		mock.streams[0].onUpdate(
			envelope({
				conversationId: "cascade-steer-flush",
				status: "CASCADE_RUN_STATUS_IDLE",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [0],
						totalLength: 1,
						steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "主任务" }] } }],
					},
				},
			}),
		);
		await new Promise((r) => setTimeout(r, 10));

		const okRes = await driver.steerTurn("cascade-steer-flush", "尾端插话");
		expect(okRes).toEqual({ ok: true });
		expect(userChunks).toEqual([]);

		// 直接进入 RUNNING -> IDLE 结束回合，全程不推送 USER_INPUT 帧
		mock.streams[0].onUpdate(
			envelope({
				conversationId: "cascade-steer-flush",
				status: "CASCADE_RUN_STATUS_RUNNING",
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [1],
						totalLength: 2,
						steps: [{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "完成" } }],
					},
				},
			}),
		);
		mock.streams[0].onUpdate(
			envelope({
				conversationId: "cascade-steer-flush",
				status: "CASCADE_RUN_STATUS_IDLE",
				fullyIdle: true,
			}),
		);
		await turnPromise;
		expect(userChunks).toEqual(["尾端插话"]);
	});

	it("abort 调用 cancelInvocation 并中止当前等待流，不补发 onTurnComplete / onError", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		await driver.resumeSession("cascade-abort");
		const { sink, events } = createRecordingSink();

		const pending = driver.sendPrompt("长任务", undefined, sink);
		// sendPrompt 同步阶段已建立流订阅
		expect(mock.streams).toHaveLength(1);
		await driver.abort();
		await pending;

		expect(mock.cancelInvocation).toHaveBeenCalledTimes(1);
		expect(mock.cancelInvocation).toHaveBeenCalledWith("cascade-abort");
		expect(mock.streams[0].options?.signal?.aborted).toBe(true);
		expect(events.some((e) => e.name === "onTurnComplete")).toBe(false);
		expect(events.some((e) => e.name === "onError")).toBe(false);
	});

	it("revertToTurn 原地回滚返回 { ok: true } 且无 newSessionId，异常返回 { ok: false, reason }", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		await driver.resumeSession("cascade-revert");

		// 先用一轮流建立包含两个用户轮次的本地投影（step 0 与 step 3）
		mock.sendCascadeUserMessage.mockImplementation(async () => {
			const stream = mock.streams[0];
			stream.onUpdate(
				envelope({ conversationId: "cascade-revert", status: "CASCADE_RUN_STATUS_RUNNING", fullyIdle: false }),
			);
			stream.onUpdate(
				envelope({
					conversationId: "cascade-revert",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [0],
							totalLength: 5,
							steps: [
								{
									type: "CORTEX_STEP_TYPE_USER_INPUT",
									status: "CORTEX_STEP_STATUS_DONE",
									metadata: { createdAt: "2026-12-18T06:00:00.000Z" },
									userInput: { items: [{ text: "第一问" }] },
								},
							],
						},
					},
				}),
			);
			stream.onUpdate(
				envelope({
					conversationId: "cascade-revert",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [1],
							totalLength: 5,
							steps: [
								{
									type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
									status: "CORTEX_STEP_STATUS_DONE",
									metadata: { createdAt: "2026-12-18T06:00:01.000Z" },
									plannerResponse: { response: "答一" },
								},
							],
						},
					},
				}),
			);
			stream.onUpdate(
				envelope({
					conversationId: "cascade-revert",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [3],
							totalLength: 5,
							steps: [
								{
									type: "CORTEX_STEP_TYPE_USER_INPUT",
									status: "CORTEX_STEP_STATUS_DONE",
									metadata: { createdAt: "2026-12-18T06:00:05.000Z" },
									userInput: { items: [{ text: "第二问" }] },
								},
							],
						},
					},
				}),
			);
			stream.onUpdate(
				envelope({ conversationId: "cascade-revert", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }),
			);
			return {};
		});
		const { sink } = createRecordingSink();
		await driver.sendPrompt("第一问", undefined, sink);
		mock.streams.length = 0;

		// inclusive=true：截到目标用户轮次本身（step 3）
		const inclusiveRes = await driver.revertToTurn("cascade-revert", {
			messageId: "agy-u-3",
			userTurnIndex: 1,
			inclusive: true,
		});
		expect(inclusiveRes).toEqual({ ok: true });
		expect("newSessionId" in inclusiveRes).toBe(false);
		expect(mock.revertToStep).toHaveBeenLastCalledWith("cascade-revert", 3);

		// 回滚后本地投影已重置：仅凭文本无法再定位（fail-closed）
		const afterResetRes = await driver.revertToTurn("cascade-revert", {
			messageId: "u-1734500000000-abc",
			userTurnIndex: 0,
			messageText: "第一问",
			inclusive: true,
		});
		expect(afterResetRes.ok).toBe(false);
		expect(afterResetRes.reason).toContain("无法定位可回滚步骤");
		expect("newSessionId" in afterResetRes).toBe(false);

		// 重新建立投影后验证非 inclusive 回退到上一 step 与异常分支
		mock.sendCascadeUserMessage.mockImplementationOnce(async () => {
			const stream = mock.streams[mock.streams.length - 1];
			stream.onUpdate(
				envelope({ conversationId: "cascade-revert", status: "CASCADE_RUN_STATUS_RUNNING", fullyIdle: false }),
			);
			stream.onUpdate(
				envelope({
					conversationId: "cascade-revert",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [0, 3],
							totalLength: 5,
							steps: [
								{
									type: "CORTEX_STEP_TYPE_USER_INPUT",
									status: "CORTEX_STEP_STATUS_DONE",
									metadata: { createdAt: "2026-12-18T06:00:00.000Z" },
									userInput: { items: [{ text: "第一问" }] },
								},
								{
									type: "CORTEX_STEP_TYPE_USER_INPUT",
									status: "CORTEX_STEP_STATUS_DONE",
									metadata: { createdAt: "2026-12-18T06:00:05.000Z" },
									userInput: { items: [{ text: "第二问" }] },
								},
							],
						},
					},
				}),
			);
			stream.onUpdate(
				envelope({ conversationId: "cascade-revert", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }),
			);
			return {};
		});
		await driver.sendPrompt("第二问", undefined, sink);
		const nonInclusiveRes = await driver.revertToTurn("cascade-revert", {
			messageId: "u-1734500005000-xyz",
			userTurnIndex: 1,
			messageText: "第二问",
			inclusive: false,
		});
		expect(nonInclusiveRes).toEqual({ ok: true });
		expect(mock.revertToStep).toHaveBeenLastCalledWith("cascade-revert", 2);

		mock.revertToStep.mockRejectedValueOnce(new Error("step_index out of bounds"));
		const failedRes = await driver.revertToTurn("cascade-revert", {
			messageId: "agy-u-3",
			userTurnIndex: 1,
			inclusive: true,
		});
		expect(failedRes.ok).toBe(false);
		expect(failedRes.reason).toContain("step_index out of bounds");
		expect(failedRes.mutated).toBeUndefined();
		expect(mock.loadTrajectory).not.toHaveBeenCalled();
	});

	it("revertToTurn 遇到 run state not found 时先 LoadTrajectory 再重试回滚", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		await driver.resumeSession("cascade-cold-revert");

		const callOrder: string[] = [];
		mock.revertToStep
			.mockImplementationOnce(async () => {
				callOrder.push("revert:1");
				throw new AgyConnectError("RevertToCascadeStep", "run state not found (error ID: test-err)", {
					status: 500,
					code: "unknown",
				});
			})
			.mockImplementationOnce(async () => {
				callOrder.push("revert:2");
				return {};
			});
		mock.loadTrajectory.mockImplementationOnce(async (cid: string) => {
			callOrder.push(`load:${cid}`);
			return {};
		});

		const res = await driver.revertToTurn("cascade-cold-revert", {
			messageId: "agy-u-12",
			userTurnIndex: 2,
			inclusive: false,
		});
		expect(res).toEqual({ ok: true });
		expect(callOrder).toEqual(["revert:1", "load:cascade-cold-revert", "revert:2"]);
		expect(mock.loadTrajectory).toHaveBeenCalledTimes(1);
		expect(mock.loadTrajectory).toHaveBeenCalledWith("cascade-cold-revert");
		expect(mock.revertToStep).toHaveBeenCalledTimes(2);
		expect(mock.revertToStep).toHaveBeenNthCalledWith(1, "cascade-cold-revert", 11);
		expect(mock.revertToStep).toHaveBeenNthCalledWith(2, "cascade-cold-revert", 11);
	});

	it("revertToTurn 在 LoadTrajectory 失败或重试仍报 run state not found 时保持 fail-closed", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		await driver.resumeSession("cascade-cold-fail");

		// 1) LoadTrajectory 失败：直接报错且不再二次回滚
		mock.revertToStep.mockRejectedValueOnce(
			new AgyConnectError("RevertToCascadeStep", "run state not found", { status: 500, code: "unknown" }),
		);
		mock.loadTrajectory.mockRejectedValueOnce(
			new AgyConnectError("LoadTrajectory", "trajectory not found on disk", { status: 404, code: "not_found" }),
		);
		const loadFailed = await driver.revertToTurn("cascade-cold-fail", {
			messageId: "agy-u-5",
			userTurnIndex: 1,
			inclusive: true,
		});
		expect(loadFailed.ok).toBe(false);
		expect(loadFailed.reason).toContain("trajectory not found on disk");
		expect(loadFailed.mutated).toBeUndefined();
		expect(mock.revertToStep).toHaveBeenCalledTimes(1);

		// 2) LoadTrajectory 成功但二次回滚仍失败：报错退出不无限循环
		mock.revertToStep
			.mockRejectedValueOnce(
				new AgyConnectError("RevertToCascadeStep", "run state not found", { status: 500, code: "unknown" }),
			)
			.mockRejectedValueOnce(
				new AgyConnectError("RevertToCascadeStep", "run state not found", { status: 500, code: "unknown" }),
			);
		mock.loadTrajectory.mockResolvedValueOnce({});
		const retryFailed = await driver.revertToTurn("cascade-cold-fail", {
			messageId: "agy-u-5",
			userTurnIndex: 1,
			inclusive: true,
		});
		expect(retryFailed.ok).toBe(false);
		expect(retryFailed.reason).toContain("run state not found");
		expect(retryFailed.mutated).toBeUndefined();
		expect(mock.loadTrajectory).toHaveBeenCalledTimes(2);
		expect(mock.revertToStep).toHaveBeenCalledTimes(3);
	});

	it("forkSession 遇到 run state not found 时先 LoadTrajectory 再重试分叉", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		await driver.resumeSession("cascade-cold-fork");

		const callOrder: string[] = [];
		mock.forkConversation
			.mockImplementationOnce(async () => {
				callOrder.push("fork:1");
				throw new AgyConnectError(
					"ForkConversation",
					'run state not found for source conversation "cascade-cold-fork"',
					{
						status: 500,
						code: "unknown",
					},
				);
			})
			.mockImplementationOnce(async () => {
				callOrder.push("fork:2");
				return { newCascadeId: "cascade-forked-after-load" };
			});
		mock.loadTrajectory.mockImplementationOnce(async (cid: string) => {
			callOrder.push(`load:${cid}`);
			return {};
		});

		const newId = await driver.forkSession("cascade-cold-fork", 5);
		expect(newId).toBe("cascade-forked-after-load");
		expect(callOrder).toEqual(["fork:1", "load:cascade-cold-fork", "fork:2"]);
		expect(mock.loadTrajectory).toHaveBeenCalledWith("cascade-cold-fork");
	});

	it("Proxy sink 安全判定：supportsApproval/supportsQuestion 非 true 时即便回调是函数也不触发", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		await driver.resumeSession("cascade-proxy");

		const approvalCalls: unknown[] = [];
		const questionCalls: unknown[] = [];
		const baseSink = createRecordingSink({
			onApprovalRequest: (...args: unknown[]) => approvalCalls.push(args),
			onQuestionRequest: (...args: unknown[]) => questionCalls.push(args),
		});
		// 任意 key 都返回函数的 Proxy，且布尔位不是 true
		const proxySink = createAllFunctionProxySink(baseSink.sink) as unknown as AgentEventSink;

		const waitingSteps = [
			{
				type: "CORTEX_STEP_TYPE_TOOL_APPROVAL",
				metadata: {
					toolCall: { id: "tc-wait-1", name: "run_command", argumentsJson: JSON.stringify({ CommandLine: "ls" }) },
				},
			},
			{
				type: "CORTEX_STEP_TYPE_USER_QUESTION",
				userQuestion: {
					question: "选哪一项？",
					options: [{ label: "A" }, { label: "B" }],
				},
			},
		];

		mock.sendCascadeUserMessage.mockImplementation(async () => {
			const stream = mock.streams[0];
			stream.onUpdate(
				envelope({ conversationId: "cascade-proxy", status: "CASCADE_RUN_STATUS_RUNNING", fullyIdle: false }),
			);
			stream.onUpdate(
				envelope({
					conversationId: "cascade-proxy",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: { waitingSteps },
				}),
			);
			stream.onUpdate(
				envelope({
					conversationId: "cascade-proxy",
					status: "CASCADE_RUN_STATUS_IDLE",
					fullyIdle: true,
					mainTrajectoryUpdate: { waitingSteps },
				}),
			);
			return {};
		});

		await driver.sendPrompt("跑一下", undefined, proxySink);
		expect(approvalCalls).toHaveLength(0);
		expect(questionCalls).toHaveLength(0);
	});

	it("审批/提问派发与 respondApproval / respondQuestion 映射到 handleUserInteraction", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		await driver.resumeSession("cascade-interact");

		const approvalRequests: Array<{ requestId: string; toolName: string; params: Record<string, unknown> }> = [];
		const questionRequests: Array<{ requestId: string; questions: unknown }> = [];
		const { sink } = createRecordingSink({
			supportsApproval: true,
			supportsQuestion: true,
			onApprovalRequest: (requestId, toolName, params) => approvalRequests.push({ requestId, toolName, params }),
			onQuestionRequest: (requestId, questions) => questionRequests.push({ requestId, questions }),
		});

		const waitingSteps = [
			{
				type: "CORTEX_STEP_TYPE_TOOL_APPROVAL",
				metadata: {
					toolCall: {
						id: "tc-wait-2",
						name: "run_command",
						argumentsJson: JSON.stringify({ CommandLine: "rm -rf tmp" }),
					},
				},
			},
			{
				type: "CORTEX_STEP_TYPE_USER_QUESTION",
				userQuestion: {
					question: "选哪一项？",
					options: [{ label: "A", description: "选项 A" }, { label: "B" }],
				},
			},
		];

		mock.sendCascadeUserMessage.mockImplementation(async () => {
			const stream = mock.streams[0];
			stream.onUpdate(
				envelope({ conversationId: "cascade-interact", status: "CASCADE_RUN_STATUS_RUNNING", fullyIdle: false }),
			);
			stream.onUpdate(
				envelope({
					conversationId: "cascade-interact",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: { waitingSteps },
				}),
			);
			return {};
		});

		const turnPromise = driver.sendPrompt("跑一下", undefined, sink);
		// 先推送基线帧解除 resumeSession 首帧快进等待，再等 waitingSteps 到达
		mock.streams[0].onUpdate(
			envelope({
				conversationId: "cascade-interact",
				status: "CASCADE_RUN_STATUS_IDLE",
				fullyIdle: true,
				mainTrajectoryUpdate: { stepsUpdate: { indices: [], totalLength: 0, steps: [] } },
			}),
		);
		await new Promise((r) => setTimeout(r, 20));

		expect(approvalRequests).toHaveLength(1);
		expect(approvalRequests[0].toolName).toBe("run_command");
		expect(approvalRequests[0].params).toEqual({ CommandLine: "rm -rf tmp" });
		expect(questionRequests).toHaveLength(1);
		expect(questionRequests[0].questions).toEqual([
			{
				id: "q1",
				question: "选哪一项？",
				options: [{ label: "A", description: "选项 A" }, { label: "B" }],
			},
		]);

		// 回合进行中应答映射到真实 CascadeUserInteraction 结构
		const okApproval = await driver.respondApproval(approvalRequests[0].requestId, "approve");
		expect(okApproval).toBe(true);
		expect(mock.handleUserInteraction).toHaveBeenCalledWith(
			"cascade-interact",
			expect.objectContaining({
				trajectoryId: "cascade-interact",
				stepIndex: 0,
				approvalInteraction: { confirm: true },
			}),
		);
		// 已应答或未知 requestId 返回 false
		expect(await driver.respondApproval(approvalRequests[0].requestId, "approve")).toBe(false);
		expect(await driver.respondApproval("not-exist", "deny")).toBe(false);

		const okQuestion = await driver.respondQuestion(questionRequests[0].requestId, [{ id: "q1", selected: ["A"] }]);
		expect(okQuestion).toBe(true);
		expect(mock.handleUserInteraction).toHaveBeenLastCalledWith(
			"cascade-interact",
			expect.objectContaining({
				trajectoryId: "cascade-interact",
				stepIndex: 1,
				askQuestion: {
					cancelled: false,
					responses: [
						{
							selectedOptionIds: ["A"],
							skipped: false,
						},
					],
				},
			}),
		);
		expect(await driver.respondQuestion(questionRequests[0].requestId, [])).toBe(false);

		// 交互完成后推送终态帧结束回合
		mock.streams[0].onUpdate(
			envelope({
				conversationId: "cascade-interact",
				status: "CASCADE_RUN_STATUS_IDLE",
				fullyIdle: true,
				mainTrajectoryUpdate: { waitingSteps: [] },
			}),
		);
		await turnPromise;
	});

	it("提问步骤与 planner 步骤共享 toolCallId 时，应答/取消回传等待步骤自身的 stepIndex", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		await driver.resumeSession("cascade-question-step");

		const questionRequests: Array<{ requestId: string }> = [];
		const { sink } = createRecordingSink({
			supportsQuestion: true,
			onQuestionRequest: (requestId) => questionRequests.push({ requestId }),
		});

		const waitingStep = {
			type: "CORTEX_STEP_TYPE_ASK_USER_QUESTION",
			status: "CORTEX_STEP_STATUS_WAITING",
			metadata: { toolCall: { id: "tc-ask-1", name: "ask_question" } },
			requestedInteraction: {
				askQuestion: {
					questions: [{ id: "q1", question: "继续执行？", options: [{ id: "opt-yes", label: "继续" }] }],
				},
			},
		};

		mock.sendCascadeUserMessage.mockImplementation(async () => {
			const stream = mock.streams[0];
			stream.onUpdate(
				envelope({ conversationId: "cascade-question-step", status: "CASCADE_RUN_STATUS_RUNNING", fullyIdle: false }),
			);
			stream.onUpdate(
				envelope({
					conversationId: "cascade-question-step",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 2,
							indices: [0, 1],
							steps: [
								{
									type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
									plannerResponse: {
										toolCalls: [{ id: "tc-ask-1", name: "ask_question" }],
									},
								},
								waitingStep,
							],
						},
						// 服务端 waitingSteps 对象不带显式 stepIndex，本地下标 0 不等于轨迹真实步骤索引 1
						waitingSteps: [waitingStep],
					},
				}),
			);
			return {};
		});

		const turnPromise = driver.sendPrompt("跑一下", undefined, sink);
		mock.streams[0].onUpdate(
			envelope({
				conversationId: "cascade-question-step",
				status: "CASCADE_RUN_STATUS_IDLE",
				fullyIdle: true,
				mainTrajectoryUpdate: { stepsUpdate: { indices: [], totalLength: 0, steps: [] } },
			}),
		);
		await new Promise((r) => setTimeout(r, 20));

		expect(questionRequests).toHaveLength(1);
		const cancelled = await driver.respondQuestion(questionRequests[0].requestId, [], true);
		expect(cancelled).toBe(true);
		expect(mock.handleUserInteraction).toHaveBeenLastCalledWith(
			"cascade-question-step",
			expect.objectContaining({
				trajectoryId: "cascade-question-step",
				stepIndex: 1,
				askQuestion: { cancelled: true },
			}),
		);

		mock.streams[0].onUpdate(
			envelope({
				conversationId: "cascade-question-step",
				status: "CASCADE_RUN_STATUS_IDLE",
				fullyIdle: true,
				mainTrajectoryUpdate: { waitingSteps: [] },
			}),
		);
		await turnPromise;
	});

	it("续聊首帧若仅为纯状态心跳帧，不会提前消耗快进标记，后续基线历史不会被重放给 sink", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		await driver.resumeSession("cascade-ff");
		const { sink, events } = createRecordingSink();

		mock.sendCascadeUserMessage.mockImplementation(async () => {
			const stream = mock.streams[0];
			stream.onUpdate(
				envelope({
					conversationId: "cascade-ff",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [2],
							totalLength: 3,
							steps: [
								{
									type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
									status: "CORTEX_STEP_STATUS_DONE",
									plannerResponse: { response: "新回复" },
								},
							],
						},
					},
				}),
			);
			stream.onUpdate(envelope({ conversationId: "cascade-ff", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
			return {};
		});

		const turnPromise = driver.sendPrompt("第二问", undefined, sink);
		// 第 1 帧：纯状态心跳帧（无 stepsUpdate）
		mock.streams[0].onUpdate(
			envelope({ conversationId: "cascade-ff", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }),
		);
		await Promise.resolve();
		// 纯状态帧不应解除等待，sendCascadeUserMessage 此时尚未触发
		expect(mock.sendCascadeUserMessage).not.toHaveBeenCalled();

		// 第 2 帧：携带历史步骤的基线帧（应被静默快进，不发射旧文本）
		mock.streams[0].onUpdate(
			envelope({
				conversationId: "cascade-ff",
				status: "CASCADE_RUN_STATUS_IDLE",
				fullyIdle: true,
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [0, 1],
						totalLength: 2,
						steps: [
							{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "旧问题" }] } },
							{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "旧回复" } },
						],
					},
				},
			}),
		);
		await turnPromise;

		const texts = events.filter((e) => e.name === "onTextDelta").map((e) => e.args[0]);
		expect(texts).toEqual(["新回复"]);
	});

	it("listModels 在线映射模型与解析表，离线回退 AGY_DEFAULT_MODELS", async () => {
		const mock = createMockClient();
		mock.getModelConfigData.mockResolvedValueOnce({
			clientModelConfigs: [
				{
					label: "Gemini 4 Neon (High)",
					modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" },
					supportsImages: true,
				},
				{ label: "Gateway Pro", modelOrAlias: { model: "gemini-web/gemini-3.1-pro:high" } },
			],
			defaultOverrideModelConfig: { modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" } },
		});
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });

		const online = await driver.listModels(true);
		expect(mock.getModelConfigData).toHaveBeenCalledWith({ forceRefresh: true, autoStart: false });
		expect(online.map((m) => m.id)).toEqual(["default", "gemini-4-neon-high", "agy/gemini-web/gemini-3.1-pro:high"]);
		expect(online[1]).toMatchObject({ name: "Gemini 4 Neon (High)", vision: true, discoverySource: "discovered" });
		expect(online[2]).toMatchObject({ name: "Gateway Pro", discoverySource: "discovered" });

		// setModel 支持 default / 动态 slug / agy/<id> / label / MODEL_PLACEHOLDER_*
		await driver.setModel("gemini-4-neon-high");
		expect(driver.getSelectedModelOrAlias()).toEqual({ model: "MODEL_PLACEHOLDER_M532" });
		await driver.setModel("agy/gemini-web/gemini-3.1-pro:high");
		expect(driver.getSelectedModelOrAlias()).toEqual({ model: "gemini-web/gemini-3.1-pro:high" });
		await driver.setModel("Gemini 4 Neon (High)");
		expect(driver.getSelectedModelOrAlias()).toEqual({ model: "MODEL_PLACEHOLDER_M532" });
		await driver.setModel("MODEL_PLACEHOLDER_M999");
		expect(driver.getSelectedModelOrAlias()).toEqual({ model: "MODEL_PLACEHOLDER_M999" });
		await driver.setModel("default");
		expect(driver.getSelectedModelOrAlias()).toEqual({ model: "MODEL_PLACEHOLDER_M532" });

		// 离线：getModelConfigData 抛错时回退内置模型列表
		mock.getModelConfigData.mockRejectedValueOnce(new Error("shared agy server is not running"));
		const offline: DriverModelInfo[] = await driver.listModels(true);
		expect(offline).toHaveLength(AGY_DEFAULT_MODELS.length);
		expect(offline[0].id).toBe("default");
		expect(offline.every((m) => m.discoverySource === "builtin")).toBe(true);
		expect(driver.hasLiveProcess()).toBe(false);
	});

	it("dispose 仅取消订阅与清理本地缓存，不调用 deleteTrajectory 也不杀共享 server", async () => {
		const mock = createMockClient();
		const ownership: Array<{ sessionId: string; owned: boolean }> = [];
		const driver = new AgyNativeDriver("/tmp/agy-native-project", {
			client: mock.client,
			onDriverOwnershipChange: (sessionId, owned) => ownership.push({ sessionId, owned }),
		});
		await driver.resumeSession("cascade-dispose");
		const { sink, events } = createRecordingSink();

		const pending = driver.sendPrompt("挂起任务", undefined, sink);
		expect(mock.streams).toHaveLength(1);
		driver.dispose();
		await pending;

		expect(mock.streams[0].options?.signal?.aborted).toBe(true);
		expect(mock.deleteTrajectory).not.toHaveBeenCalled();
		expect(mock.cancelInvocation).not.toHaveBeenCalled();
		expect(mock.cancelSteps).not.toHaveBeenCalled();
		expect(driver.hasLiveProcess()).toBe(false);
		expect(events.some((e) => e.name === "onTurnComplete")).toBe(false);
		expect(events.some((e) => e.name === "onError")).toBe(false);
		// 接管回调仍正常收尾
		expect(ownership[ownership.length - 1]).toEqual({ sessionId: "cascade-dispose", owned: false });
	});

	it("setModel 动态将 slug 别名映射到真实枚举且回传可读展示名，未知旧别名安全回退默认模型", async () => {
		const mock = createMockClient();
		// 首次 setModel 时服务端尚未就绪（offline）
		mock.getModelConfigData.mockRejectedValueOnce(new Error("shared agy server is not running"));
		// 发消息前 autoStart 刷新拿到真实在线模型配置（含 Claude Sonnet 5.5 (Low) 与默认 Gemini 4 Neon (Medium)）
		mock.getModelConfigData.mockResolvedValueOnce({
			clientModelConfigs: [
				{ label: "Gemini 4 Neon (Medium)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M533" } },
				{ label: "Claude Sonnet 5.5 (Low)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M403" } },
			],
			defaultOverrideModelConfig: { modelOrAlias: { model: "MODEL_PLACEHOLDER_M533" } },
		});
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		await driver.createSession();

		await driver.setModel("agy/claude-sonnet-5-5-low");
		// 离线时绝不把非枚举字符串直接写入 selectedModelOrAlias
		expect(driver.getSelectedModelOrAlias()).toBeNull();

		const { sink, events } = createRecordingSink();
		const turn = driver.sendPrompt("你好", undefined, sink);
		await vi.waitFor(() => expect(mock.sendCascadeUserMessage).toHaveBeenCalledTimes(1));
		mock.streams[0].onUpdate({
			update: {
				status: "CASCADE_RUN_STATUS_IDLE",
				fullyIdle: true,
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [0, 1],
						steps: [
							{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { userResponse: "你好" } },
							{
								type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
								status: "CORTEX_STEP_STATUS_DONE",
								plannerResponse: { modifiedResponse: "你好！" },
							},
						],
						totalLength: 2,
					},
				},
			},
		});
		await turn;

		// 1) 精确命中 Claude Sonnet 5.5 (Low) -> MODEL_PLACEHOLDER_M403
		expect(mock.sendCascadeUserMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				cascadeConfig: expect.objectContaining({
					plannerConfig: expect.objectContaining({
						requestedModel: { model: "MODEL_PLACEHOLDER_M403" },
					}),
				}),
			}),
		);
		// 2) onTurnComplete 回传可读 slug 而非 MODEL_PLACEHOLDER_M403
		const doneEvent = events.find((e) => e.name === "onTurnComplete");
		expect(doneEvent?.args?.[0]).toMatchObject({ model: "claude-sonnet-5-5-low" });

		// 3) 未知旧别名仍安全回退服务端默认模型 MODEL_PLACEHOLDER_M533
		await driver.setModel("agy/unknown-legacy-model");
		expect(driver.getSelectedModelOrAlias()).toEqual({ model: "MODEL_PLACEHOLDER_M533" });
	});

	it("跨协议模型别名全家族兼容（Neon/Carbon/Hydrogen/Helium/Orchestrator/Claude）且多版本冲突绝不误配", async () => {
		const mock = createMockClient();
		mock.getModelConfigData.mockResolvedValueOnce({
			clientModelConfigs: [
				{ label: "Gemini Neon (High)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" } },
				{ label: "Gemini Neon (Medium)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M533" } },
				{ label: "Gemini Carbon (High)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M427" } },
				{ label: "Gemini Hydrogen (XHigh)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M528" } },
				{ label: "Gemini Helium (Medium)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M557" } },
				{ label: "Orchestrator (Neon)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M537" } },
				{ label: "Orchestrator (Carbon)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M667" } },
				{ label: "Claude Sonnet 5.5 (Low)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M403" } },
			],
			defaultOverrideModelConfig: { modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" } },
		});
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		await driver.listModels(true);

		// CLI 旧别名（带 -4-、agy-q/ 前缀、gemini-pro-orchestrator、点号版本号）全部精准映射，不得静默跌落到默认 M532
		const cases: Array<[string, string]> = [
			["agy/gemini-4-neon-medium", "MODEL_PLACEHOLDER_M533"],
			["agy-q/gemini-4-neon-medium", "MODEL_PLACEHOLDER_M533"],
			["agy-acp/gemini-4-carbon-high", "MODEL_PLACEHOLDER_M427"],
			["agy/gemini-4-hydrogen-xhigh", "MODEL_PLACEHOLDER_M528"],
			["agy/gemini-4-helium-medium", "MODEL_PLACEHOLDER_M557"],
			["agy/gemini-pro-orchestrator-neon", "MODEL_PLACEHOLDER_M537"],
			["agy/gemini-pro-orchestrator", "MODEL_PLACEHOLDER_M667"],
			["agy/claude-sonnet-5.5-low", "MODEL_PLACEHOLDER_M403"],
		];
		for (const [input, expectedEnum] of cases) {
			await driver.setModel(input);
			expect(driver.getSelectedModelOrAlias(), `model=${input}`).toEqual({ model: expectedEnum });
		}

		// 反向兼容与歧义保护：服务端带版本号且唯一时兼容无版本号输入；多版本并存时绝不写入歧义别名
		mock.getModelConfigData.mockResolvedValueOnce({
			clientModelConfigs: [
				{ label: "Gemini 4 Neon (Medium)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M533" } },
				{ label: "Gemini 3 Flash (Medium)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M301" } },
				{ label: "Gemini 4 Flash (Medium)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M401" } },
			],
			defaultOverrideModelConfig: { modelOrAlias: { model: "MODEL_PLACEHOLDER_M533" } },
		});
		await driver.listModels(true);

		await driver.setModel("agy/gemini-neon-medium");
		expect(driver.getSelectedModelOrAlias()).toEqual({ model: "MODEL_PLACEHOLDER_M533" });

		// 精确指定 3/4 Flash 各自命中
		await driver.setModel("agy/gemini-3-flash-medium");
		expect(driver.getSelectedModelOrAlias()).toEqual({ model: "MODEL_PLACEHOLDER_M301" });
		await driver.setModel("agy/gemini-4-flash-medium");
		expect(driver.getSelectedModelOrAlias()).toEqual({ model: "MODEL_PLACEHOLDER_M401" });

		// 歧义无版本号名 gemini-flash-medium 不得误指到 M301 或 M401，安全回退默认模型
		await driver.setModel("agy/gemini-flash-medium");
		expect(driver.getSelectedModelOrAlias()).toEqual({ model: "MODEL_PLACEHOLDER_M533" });
	});

	it("maxInlineImageBytes 为 10 MiB、中途断流报 onError、hook_event 转发 onHookEvent", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		expect(driver.maxInlineImageBytes).toBe(10 * 1024 * 1024);

		const hookEvents: unknown[] = [];
		const { sink, events } = createRecordingSink({
			onHookEvent: (ev: unknown) => hookEvents.push(ev),
		});

		mock.sendCascadeUserMessage.mockImplementationOnce(async () => {
			const stream = mock.streams[0];
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [0, 1],
							steps: [
								{
									type: "CORTEX_STEP_TYPE_SYSTEM_MESSAGE",
									systemMessage: {
										message: "The following system message was injected by a PreInvocation hook: check ok",
									},
								},
								{
									type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
									plannerResponse: { response: "半截回复" },
								},
							],
						},
					},
				}),
			);
			// 未到达 IDLE/fullyIdle 即正常关闭流：必须报 onError，不得静默 onTurnComplete
			stream.close();
			return {};
		});

		await driver.sendPrompt("测试断流", undefined, sink);
		expect(events.some((e) => e.name === "onTurnComplete")).toBe(false);
		const errEv = events.find((e) => e.name === "onError");
		expect(errEv?.args?.[0]).toContain("意外中断");
		expect(hookEvents).toHaveLength(1);
	});

	it("权限模式 6 档映射（含 auto）并通过单会话 effectivePermissionPreset 透传，不调用全局 UpdatePermissionSettings", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		expect(driver.permissionModeOptions()).toEqual([
			"default",
			"acceptEdits",
			"plan",
			"auto",
			"bypassPermissions",
			"autoPick",
		]);
		expect(driver.currentPermissionMode()).toBe("bypassPermissions");
		await driver.createSession();
		autoCompleteTurn(mock);
		const { sink } = createRecordingSink();
		const expected: Record<string, number> = {
			bypassPermissions: 3,
			auto: 6,
			autoPick: 6,
			acceptEdits: 4,
			plan: 2,
			default: 1,
		};
		for (const [mode, preset] of Object.entries(expected)) {
			driver.setPermissionMode(mode);
			expect(driver.currentPermissionMode()).toBe(mode);
			await driver.sendPrompt(`hi-${mode}`, undefined, sink);
			const req = mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0];
			expect(getCascadeConfig(req).toolConfig?.permissionConfig?.effectivePermissionPreset).toBe(preset);
		}
		driver.setPermissionMode("not-a-mode");
		expect(driver.currentPermissionMode()).toBe("default");
		expect(mock.updatePermissionSettings).not.toHaveBeenCalled();
	});

	it("autoPick 下收到原生审批自动单次放行不弹窗，auto 下正常弹出审批卡", async () => {
		const runCase = async (mode: "autoPick" | "auto") => {
			const mock = createMockClient();
			const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
			driver.setPermissionMode(mode);
			await driver.createSession();

			const approvalRequests: string[] = [];
			const { sink } = createRecordingSink({
				supportsApproval: true,
				onApprovalRequest: (requestId) => approvalRequests.push(requestId),
			});
			const waitingSteps = [
				{
					type: "CORTEX_STEP_TYPE_TOOL_APPROVAL",
					metadata: {
						toolCall: {
							id: `tc-${mode}`,
							name: "run_command",
							argumentsJson: JSON.stringify({ CommandLine: "echo hi" }),
						},
					},
				},
			];
			mock.sendCascadeUserMessage.mockImplementation(async () => {
				const stream = mock.streams[0];
				stream.onUpdate(
					envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_RUNNING", fullyIdle: false }),
				);
				stream.onUpdate(
					envelope({
						conversationId: "cascade-new",
						status: "CASCADE_RUN_STATUS_RUNNING",
						mainTrajectoryUpdate: { waitingSteps },
					}),
				);
				return {};
			});

			const turnPromise = driver.sendPrompt("test", undefined, sink);
			await new Promise((r) => setTimeout(r, 30));
			mock.streams[0].onUpdate(
				envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }),
			);
			await turnPromise;
			return { approvalRequests, interactionCalls: mock.handleUserInteraction.mock.calls.length };
		};

		const autoPickRes = await runCase("autoPick");
		expect(autoPickRes.approvalRequests).toHaveLength(0);
		expect(autoPickRes.interactionCalls).toBe(1);

		const autoRes = await runCase("auto");
		expect(autoRes.approvalRequests).toHaveLength(1);
		expect(autoRes.interactionCalls).toBe(0);
	});

	it("带档位后缀的模型锁定对应唯一思考档位且不篡改模型；无后缀模型开放全档位并透传 completionConfigOverride.thinkingLevel", async () => {
		const mock = createMockClient();
		mock.getModelConfigData.mockResolvedValue({
			clientModelConfigs: [
				{ label: "Gemini 4 Hydrogen (Low)", modelOrAlias: { model: "MODEL_LOW" } },
				{ label: "Gemini 4 Hydrogen (XHigh)", modelOrAlias: { model: "MODEL_XHIGH" } },
				{ label: "Gemini 4 Flash", modelOrAlias: { model: "MODEL_FLASH" } },
			],
			defaultOverrideModelConfig: { modelOrAlias: { model: "MODEL_LOW" } },
		});
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		expect(driver.capabilities.supportsThinkingLevels).toBe(true);
		expect(driver.getSupportedThinkingLevels()).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
		await driver.listModels(true);
		await driver.createSession();
		autoCompleteTurn(mock);
		const { sink } = createRecordingSink();

		// 带档位后缀的模型：getSupportedThinkingLevels 锁定唯一对应档位（供底栏自动对齐），且不偷换模型/不强塞 override
		expect(driver.getSupportedThinkingLevels("agy/gemini-4-hydrogen-low")).toEqual(["low"]);
		expect(driver.getSupportedThinkingLevels("MODEL_XHIGH")).toEqual(["xhigh"]);
		expect(driver.getSupportedThinkingLevels("Gemini 4 Flash")).toEqual([
			"off",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);

		await driver.setModel("Gemini 4 Hydrogen (Low)");
		expect(driver.getSupportedThinkingLevels()).toEqual(["low"]);
		driver.setThinkingLevel("xhigh");
		await driver.sendPrompt("hi", undefined, sink);
		let cfg = getCascadeConfig(mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0]);
		expect(cfg.plannerConfig?.requestedModel).toEqual({ model: "MODEL_LOW" });
		expect(cfg.plannerConfig?.completionConfigOverride).toBeUndefined();

		// 无内置档位后缀的模型开放完整档位并正常透传 completionConfigOverride.thinkingLevel（high → 3）
		await driver.setModel("Gemini 4 Flash");
		expect(driver.getSupportedThinkingLevels()).toEqual(["off", "low", "medium", "high", "xhigh", "max"]);
		driver.setThinkingLevel("high");
		await driver.sendPrompt("hi", undefined, sink);
		cfg = getCascadeConfig(mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0]);
		expect(cfg.plannerConfig?.requestedModel).toEqual({ model: "MODEL_FLASH" });
		expect(cfg.plannerConfig?.completionConfigOverride?.thinkingLevel).toBe(3);

		// off 不透传 completionConfigOverride
		driver.setThinkingLevel("off");
		await driver.sendPrompt("hi", undefined, sink);
		cfg = getCascadeConfig(mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0]);
		expect(cfg.plannerConfig?.completionConfigOverride).toBeUndefined();
	});

	it("setSystemPromptAppendix 与内部/项目级 MCP 通过 customAgentSpec 透传", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", {
			client: mock.client,
			agentDir: "/tmp/agent",
			dataDir: "/tmp/data",
		});
		driver.setSystemPromptAppendix("  请始终使用中文回答  ");
		driver.setInternalMcp({ url: "http://127.0.0.1:4567/mcp", token: "test-token" });
		await driver.createSession();
		const startOpts = mock.startCascade.mock.calls[0]?.[1] as {
			customAgentSpec?: {
				mcpServers?: Array<Record<string, unknown>>;
				promptSectionCustomization?: { appendPromptSections?: Array<{ title?: string; content?: string }> };
			};
		};
		const spec = startOpts?.customAgentSpec;
		expect(spec?.mcpServers).toEqual([
			{
				serverName: "pi_host",
				serverUrl: "http://127.0.0.1:4567/mcp",
				headers: { Authorization: "Bearer test-token" },
			},
		]);
		expect(spec?.promptSectionCustomization?.appendPromptSections).toEqual([
			{ title: "LenDeck Custom Instructions", content: "请始终使用中文回答" },
		]);

		autoCompleteTurn(mock);
		const { sink } = createRecordingSink();
		await driver.sendPrompt("hi", undefined, sink);
		const sendReq = mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0] as {
			customAgentSpec?: unknown;
			cascadeConfig?: {
				plannerConfig?: {
					promptSectionCustomizationConfig?: { appendPromptSections?: Array<{ title?: string; content?: string }> };
					customizationConfig?: { mcpServers?: Array<{ serverName?: string }> };
				};
			};
		};
		// 非 SDK 模式的 agy server 在 SendUserCascadeMessage 中仅允许顶层 customAgentSpec 指定 builtinAgent，
		// 严禁携带 promptSectionCustomization / mcpServers（后两者走 cascadeConfig.plannerConfig）
		expect(sendReq.customAgentSpec).toEqual({
			builtinAgent: { defaultAgent: { surface: "AGENT_SURFACE_CLI" } },
		});
		expect(sendReq.cascadeConfig?.plannerConfig?.customizationConfig?.mcpServers?.[0]?.serverName).toBe("pi_host");
		expect(sendReq.cascadeConfig?.plannerConfig?.promptSectionCustomizationConfig?.appendPromptSections).toEqual([
			{ title: "LenDeck Custom Instructions", content: "请始终使用中文回答" },
		]);
	});

	it("普通会话在 StartCascade / SendUserCascadeMessage 携带 AGENT_SURFACE_CLI，quickAskMode 不注入 builtinAgent", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-cli-surface", { client: mock.client });
		await driver.createSession();
		const startOpts = mock.startCascade.mock.calls[0]?.[1] as {
			customAgentSpec?: Record<string, unknown>;
		};
		expect(startOpts?.customAgentSpec).toEqual({
			builtinAgent: { defaultAgent: { surface: "AGENT_SURFACE_CLI" } },
		});

		autoCompleteTurn(mock);
		const { sink } = createRecordingSink();
		await driver.sendPrompt("hello", undefined, sink);
		const sendReq = mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0] as {
			customAgentSpec?: Record<string, unknown>;
		};
		expect(sendReq.customAgentSpec).toEqual({
			builtinAgent: { defaultAgent: { surface: "AGENT_SURFACE_CLI" } },
		});

		// quickAskMode 走自定义 agentConfig / agentPath，不得注入互斥的 builtinAgent
		const quickMock = createMockClient();
		const quickDriver = new AgyNativeDriver("/tmp/agy-native-quick-surface", {
			client: quickMock.client,
			quickAskMode: true,
		});
		await quickDriver.createSession();
		const quickStartOpts = quickMock.startCascade.mock.calls[0]?.[1] as {
			customAgentSpec?: { builtinAgent?: unknown };
		};
		expect(quickStartOpts?.customAgentSpec?.builtinAgent).toBeUndefined();

		autoCompleteTurn(quickMock);
		const { sink: quickSink } = createRecordingSink();
		await quickDriver.sendPrompt("quick hello", undefined, quickSink);
		const quickSendReq = quickMock.sendCascadeUserMessage.mock.calls.at(-1)?.[0] as {
			customAgentSpec?: unknown;
		};
		expect(quickSendReq.customAgentSpec).toBeUndefined();
	});

	it("多模态两层分流：图片 inlineData，视频/音频/PDF/Office/SVG/代码/超限/不支持或读盘失败统一走文本路径引用", async () => {
		const dir = await mkdtemp(join(tmpdir(), "agy-native-media-"));
		try {
			const pngPath = join(dir, "shot.png");
			const pngBytes = Buffer.from("fake-png-bytes");
			await writeFile(pngPath, pngBytes);
			const svgPath = join(dir, "icon.svg");
			await writeFile(svgPath, "<svg></svg>");
			const pdfPath = join(dir, "doc.pdf");
			await writeFile(pdfPath, Buffer.from("%PDF-1.4 fake"));
			const videoPath = join(dir, "clip.mp4");
			await writeFile(videoPath, Buffer.from("fake-mp4"));
			const audioPath = join(dir, "voice.mp3");
			await writeFile(audioPath, Buffer.from("fake-mp3"));
			const xlsxPath = join(dir, "sheet.xlsx");
			await writeFile(xlsxPath, Buffer.from("fake-xlsx"));
			const heicPath = join(dir, "photo.heic");
			await writeFile(heicPath, Buffer.from("fake-heic"));
			const bigPngPath = join(dir, "big.png");
			await writeFile(bigPngPath, Buffer.from("x"));
			await truncate(bigPngPath, 10 * 1024 * 1024 + 1);
			const codePath = join(dir, "main.ts");
			await writeFile(codePath, "export const a = 1;");

			const mock = createMockClient();
			mock.getModelConfigData.mockResolvedValue({
				clientModelConfigs: [
					{
						label: "Gemini 4 Neon (High)",
						modelOrAlias: { model: "MODEL_MULTIMODAL" },
						supportsImages: true,
						supportedMimeTypes: {
							"image/png": true,
							"image/heic": false,
							"application/pdf": true,
							"video/mp4": true,
							"audio/mpeg": true,
							"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": true,
						},
					},
				],
				defaultOverrideModelConfig: { modelOrAlias: { model: "MODEL_MULTIMODAL" } },
			});
			const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
			await driver.listModels(true);
			await driver.createSession();
			autoCompleteTurn(mock);
			const { sink } = createRecordingSink();

			// 位图图片走 inlineData
			await driver.sendPrompt(
				"看图",
				[{ path: pngPath, uploadPath: pngPath, name: "shot.png", mimeType: "image/png" }],
				sink,
			);
			let req = mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0] as {
				items: Array<{ text: string }>;
				media?: Array<Record<string, unknown>>;
			};
			expect(req.media).toEqual([{ mimeType: "image/png", inlineData: pngBytes.toString("base64") }]);
			expect(req.items[0].text).toBe("看图");

			// 缺少 mimeType 时按图片扩展名推断并走 inlineData
			await driver.sendPrompt("看无mime图", [{ path: pngPath, uploadPath: pngPath, name: "shot.png" }], sink);
			req = mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0] as typeof req;
			expect(req.media).toEqual([{ mimeType: "image/png", inlineData: pngBytes.toString("base64") }]);
			expect(req.items[0].text).toBe("看无mime图");

			// 非图片富媒体（PDF/视频/音频/Office）即使模型声明支持也不走 media.uri，保留原文件并走文本路径引用
			for (const [label, filePath, name, mimeType] of [
				["读文档", pdfPath, "doc.pdf", "application/pdf"],
				["看视频", videoPath, "clip.mp4", "video/mp4"],
				["听音频", audioPath, "voice.mp3", "audio/mpeg"],
				["看表格", xlsxPath, "sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
			] as const) {
				await driver.sendPrompt(label, [{ path: filePath, uploadPath: filePath, name, mimeType }], sink);
				req = mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0] as typeof req;
				expect(req.media).toBeUndefined();
				expect(req.items[0].text).toContain("[Attachments]");
				expect(req.items[0].text).toContain(filePath);
				expect(existsSync(filePath)).toBe(true);
			}

			// SVG 走文本路径引用，不塞 media
			await driver.sendPrompt(
				"看矢量图",
				[{ path: svgPath, uploadPath: svgPath, name: "icon.svg", mimeType: "image/svg+xml" }],
				sink,
			);
			req = mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0] as typeof req;
			expect(req.media).toBeUndefined();
			expect(req.items[0].text).toContain(svgPath);

			// 代码/纯文本走文本路径引用，不塞 media
			await driver.sendPrompt(
				"读代码",
				[{ path: codePath, uploadPath: codePath, name: "main.ts", mimeType: "text/plain" }],
				sink,
			);
			req = mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0] as typeof req;
			expect(req.media).toBeUndefined();
			expect(req.items[0].text).toContain("[Attachments]");
			expect(req.items[0].text).toContain(codePath);

			// 超限图片降级文本引用
			await driver.sendPrompt(
				"大图",
				[{ path: bigPngPath, uploadPath: bigPngPath, name: "big.png", mimeType: "image/png" }],
				sink,
			);
			req = mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0] as typeof req;
			expect(req.media).toBeUndefined();
			expect(req.items[0].text).toContain(bigPngPath);

			// 模型不支持的图片 MIME 降级文本引用
			await driver.sendPrompt(
				"不支持图片",
				[{ path: heicPath, uploadPath: heicPath, name: "photo.heic", mimeType: "image/heic" }],
				sink,
			);
			req = mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0] as typeof req;
			expect(req.media).toBeUndefined();
			expect(req.items[0].text).toContain(heicPath);

			// 图片读盘失败降级文本引用
			const missingPng = join(dir, "missing.png");
			await driver.sendPrompt(
				"丢失图片",
				[{ path: missingPng, uploadPath: missingPng, name: "missing.png", mimeType: "image/png" }],
				sink,
			);
			req = mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0] as typeof req;
			expect(req.media).toBeUndefined();
			expect(req.items[0].text).toContain(missingPng);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("compactSession：未初始化/生成中失败路径与 /compact 提取 CHECKPOINT 摘要成功路径", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });

		const uninit = await driver.compactSession();
		expect(uninit.ok).toBe(false);
		expect(uninit.error).toContain("尚未初始化");

		await driver.createSession();
		const { sink } = createRecordingSink();
		const pending = driver.sendPrompt("长任务", undefined, sink);
		const busy = await driver.compactSession();
		expect(busy.ok).toBe(false);
		expect(busy.error).toContain("正在生成中");
		await driver.abort();
		await pending;
		mock.streams.length = 0;

		mock.sendCascadeUserMessage.mockImplementationOnce(async () => {
			const stream = mock.streams[mock.streams.length - 1];
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					fullyIdle: false,
					contextWindowUsage: { usedTokens: 500, maxTokens: 100000 },
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [0, 1, 2],
							totalLength: 3,
							steps: [
								{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "/compact" }] } },
								{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "已压缩上下文" } },
								{
									type: "CORTEX_STEP_TYPE_CHECKPOINT",
									status: "CORTEX_STEP_STATUS_DONE",
									checkpoint: { compactionSummary: "关键历史压缩摘要" },
								},
							],
						},
					},
				}),
			);
			stream.onUpdate(envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
			return {};
		});
		const res = await driver.compactSession("保留关键代码");
		expect(res.ok).toBe(true);
		expect(res.checkpointSummary).toBe("关键历史压缩摘要");
		expect(res.summary).toBe("已压缩上下文");
		const compactReq = mock.sendCascadeUserMessage.mock.calls.at(-1)?.[0] as { items: Array<{ text: string }> };
		expect(compactReq.items[0].text).toBe("/compact 保留关键代码");

		mock.sendCascadeUserMessage.mockImplementationOnce(async () => {
			const stream = mock.streams[mock.streams.length - 1];
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					fullyIdle: false,
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [3, 4],
							totalLength: 5,
							steps: [
								{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "/compact" }] } },
								{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "已总结" } },
							],
						},
					},
				}),
			);
			stream.onUpdate(envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
			return {};
		});
		const fallbackRes = await driver.compactSession();
		expect(fallbackRes.ok).toBe(true);
		expect(fallbackRes.summary).toBe("已总结");
		expect(fallbackRes.checkpointSummary).toBeUndefined();
	});

	it("getSlashCommands 缓存与降级、handlesNativeSlashCommand 判定及 execSlashCommand('usage')", async () => {
		const mock = createMockClient();
		mock.getSlashCommands.mockResolvedValue([
			{ name: "goal", title: "持续执行直到目标完成", description: "Run until done", type: "BUILTIN" },
			{ name: "compact", title: "压缩", description: "Compact", type: "BUILTIN" },
			{ name: "my-skill", title: "技能", description: "My skill", type: "SKILL" },
		]);
		const cwd = "/tmp/agy-native-slash";
		const driver = new AgyNativeDriver(cwd, { client: mock.client });

		const cmds = await driver.getSlashCommands();
		expect(cmds.map((c) => c.name)).toEqual(["usage", "goal", "my-skill"]);
		expect(mock.getSlashCommands).toHaveBeenCalledTimes(1);
		expect(mock.getSlashCommands).toHaveBeenCalledWith({
			requestedModel: {},
			workspaceUris: [pathToFileURL(cwd).href],
		});
		await driver.getSlashCommands();
		expect(mock.getSlashCommands).toHaveBeenCalledTimes(1);
		expect(driver.handlesNativeSlashCommand("goal")).toBe(true);
		expect(driver.handlesNativeSlashCommand("my-skill")).toBe(true);
		expect(driver.handlesNativeSlashCommand("usage")).toBe(false);
		expect(driver.handlesNativeSlashCommand("compact")).toBe(false);
		expect(driver.handlesNativeSlashCommand("plan")).toBe(false);

		mock.requestAgentQuota.mockResolvedValueOnce({
			groups: [
				{
					name: "Gemini Pro",
					description: "Pro quota",
					buckets: [{ name: "Daily", remaining_fraction: 0.5, reset_time: "2026-01-01T00:00:00Z" }],
				},
			],
		});
		const emitNotice = vi.fn();
		const emitUsageCard = vi.fn();
		const handled = await driver.execSlashCommand("usage", "", { emitNotice, emitUsageCard });
		expect(handled).toBe(true);
		expect(emitUsageCard).toHaveBeenCalledTimes(1);
		const card = emitUsageCard.mock.calls[0][0] as { text: string; usageData?: unknown; fetchedAt?: number };
		expect(card.text).toContain("Gemini Pro");
		expect(card.text).toContain("50.00%");
		expect(card.usageData).toBeTruthy();
		expect(typeof card.fetchedAt).toBe("number");

		mock.requestAgentQuota.mockRejectedValueOnce(new Error("quota unavailable"));
		const warningNotice = vi.fn();
		const failed = await driver.execSlashCommand("usage", "", { emitNotice: warningNotice });
		expect(failed).toBe(true);
		expect(warningNotice).toHaveBeenCalledWith(
			"warning",
			expect.stringContaining("quota unavailable"),
			expect.stringContaining("quota unavailable"),
		);
		expect(await driver.execSlashCommand("goal", "")).toBe(false);

		const mock2 = createMockClient();
		mock2.getSlashCommands.mockRejectedValueOnce(new Error("500 plan model not specified"));
		const driver2 = new AgyNativeDriver("/tmp/agy-native-slash-2", { client: mock2.client });
		const fallbackCmds = await driver2.getSlashCommands();
		expect(fallbackCmds.map((c) => c.name)).toContain("usage");
		expect(fallbackCmds.map((c) => c.name)).toContain("goal");
		expect(driver2.handlesNativeSlashCommand("goal")).toBe(true);
	});

	it("forkSession 成功切换活跃会话，失败/空结果降级返回空串", async () => {
		const mock = createMockClient();
		const cwd = "/tmp/agy-native-fork";
		const driver = new AgyNativeDriver(cwd, { client: mock.client });
		mock.forkConversation.mockResolvedValueOnce({ newCascadeId: "cascade-fork", forkedAtStepIndex: 2 });
		const forked = await driver.forkSession("cascade-src", 2);
		expect(forked).toBe("cascade-fork");
		expect(mock.forkConversation).toHaveBeenCalledWith({
			sourceCascadeId: "cascade-src",
			forkAtStepIndex: 2,
			sourceWorkspaceUris: [pathToFileURL(cwd).href],
		});
		expect(driver.getActiveSessionId()).toBe("cascade-fork");

		mock.forkConversation.mockRejectedValueOnce(new Error("fork failed"));
		expect(await driver.forkSession("cascade-src")).toBe("");
		mock.forkConversation.mockResolvedValueOnce({ newCascadeId: "" });
		expect(await driver.forkSession("cascade-src", -1)).toBe("");
		expect(mock.forkConversation).toHaveBeenLastCalledWith({
			sourceCascadeId: "cascade-src",
			sourceWorkspaceUris: [pathToFileURL(cwd).href],
		});
	});

	it("runEphemeralPrompt 解析模型/思考档位并调用 getModelResponse 返回文本与模型", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-ephemeral", { client: mock.client });
		const ac = new AbortController();
		mock.getModelResponse.mockResolvedValueOnce({ text: "随手问回答", model: "MODEL_OK" });
		const res = await driver.runEphemeralPrompt({
			messages: [
				{ role: "user", content: "上一个问题" },
				{ role: "assistant", content: "上一个回答" },
				{ role: "user", content: "当前问题" },
			],
			model: "agy/gemini-4-neon-high",
			thinkingLevel: "high",
			systemPrompt: "只回答一句话",
			signal: ac.signal,
		});
		expect(res).toEqual({ text: "随手问回答", model: "MODEL_OK" });
		expect(mock.getModelResponse).toHaveBeenLastCalledWith(
			{
				prompt: "当前问题",
				model: "gemini-4-neon-high",
				systemPrompt: "只回答一句话",
				messages: [
					{ role: "user", content: "上一个问题" },
					{ role: "assistant", content: "上一个回答" },
				],
				thinkingLevel: 3,
			},
			{ signal: ac.signal },
		);
		mock.getModelResponse.mockResolvedValueOnce({ text: "仅文本" });
		const res2 = await driver.runEphemeralPrompt({
			messages: [{ role: "user", content: "你好" }],
			model: "claude-sonnet-5-5-low",
		});
		expect(res2).toEqual({ text: "仅文本", model: "claude-sonnet-5-5-low" });
	});

	it("getContextWindow 优先取最近用量其次模型配置，setCwd 清空斜杠命令缓存", async () => {
		const mock = createMockClient();
		mock.getModelConfigData.mockResolvedValue({
			clientModelConfigs: [
				{
					label: "Gemini 4 Neon (High)",
					modelOrAlias: { model: "MODEL_CTX" },
					contextWindow: 200000,
				},
			],
			defaultOverrideModelConfig: { modelOrAlias: { model: "MODEL_CTX" } },
		});
		const driver = new AgyNativeDriver("/tmp/agy-native-ctx", { client: mock.client });
		expect(driver.getContextWindow()).toBeUndefined();
		await driver.listModels(true);
		expect(driver.getContextWindow()).toBe(200000);

		await driver.createSession();
		mock.sendCascadeUserMessage.mockImplementationOnce(async () => {
			const stream = mock.streams[mock.streams.length - 1];
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					fullyIdle: false,
					contextWindowUsage: { usedTokens: 1024, maxTokens: 128000 },
				}),
			);
			stream.onUpdate(envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
			return {};
		});
		const { sink } = createRecordingSink();
		await driver.sendPrompt("hi", undefined, sink);
		expect(driver.getContextWindow()).toBe(128000);

		mock.getSlashCommands.mockResolvedValueOnce([{ name: "goal", title: "目标", description: "Goal" }]);
		const first = await driver.getSlashCommands();
		expect(first.map((c) => c.name)).toContain("goal");
		expect(mock.getSlashCommands).toHaveBeenCalledTimes(1);
		driver.setCwd("/tmp/agy-native-ctx-2");
		expect(driver.getCwd()).toBe("/tmp/agy-native-ctx-2");
		mock.getSlashCommands.mockResolvedValueOnce([{ name: "schedule", title: "定时", description: "Schedule" }]);
		const second = await driver.getSlashCommands();
		expect(second.map((c) => c.name)).toContain("schedule");
		expect(mock.getSlashCommands).toHaveBeenCalledTimes(2);
		expect(mock.getSlashCommands).toHaveBeenLastCalledWith({
			requestedModel: { model: "MODEL_CTX" },
			workspaceUris: [pathToFileURL("/tmp/agy-native-ctx-2").href],
		});
	});

	it("建流首帧推送上一轮 IDLE 与 usage_update 时不得提前结束回合，需等待本轮真实输出与终态", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-early-finish", { client: mock.client });
		await driver.createSession();

		// 模拟 sendCascadeUserMessage 发起前流已收到上一轮的 IDLE + usage_update 快照帧
		let sendResolved = false;
		mock.sendCascadeUserMessage.mockImplementationOnce(async () => {
			const stream = mock.streams[mock.streams.length - 1];
			// 发出后先收到一个带旧 usage 的 IDLE（无本轮输出）——不得提前 finish
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_IDLE",
					fullyIdle: true,
					contextWindowUsage: { usedTokens: 215, maxTokens: 200000 },
				}),
			);
			await new Promise((r) => setTimeout(r, 20));
			sendResolved = true;
			// 随后本轮真正进入 RUNNING 并输出正文、再回到 IDLE
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					fullyIdle: false,
					mainTrajectoryUpdate: {
						stepsUpdate: {
							steps: [
								{
									type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
									status: "CORTEX_STEP_STATUS_GENERATING",
									plannerResponse: { response: "真正回复" },
								},
							],
							indices: [1],
							totalLength: 2,
						},
					},
				}),
			);
			stream.onUpdate(envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
			return {};
		});

		const { sink, events } = createRecordingSink();
		const pending = driver.sendPrompt("你好啊", undefined, sink);
		// 等待 streamAgentState 建流并先塞一帧发消息前的旧 IDLE + usage_update
		await new Promise((r) => setTimeout(r, 0));
		if (mock.streams.length > 0) {
			mock.streams[0].onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_IDLE",
					fullyIdle: true,
					contextWindowUsage: { usedTokens: 215, maxTokens: 200000 },
				}),
			);
		}
		await pending;

		expect(sendResolved).toBe(true);
		expect(events.filter((e) => e.name === "onTextDelta").map((e) => e.args[0])).toEqual(["真正回复"]);
		expect(events.some((e) => e.name === "onTurnComplete")).toBe(true);
		expect(events.some((e) => e.name === "onError")).toBe(false);
	});

	it("外部原生 agy TUI 在两轮之间推进新步骤后，热续聊快进首帧基线不得重放外部旧回复或提前结束", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-interleave", { client: mock.client });

		// 第 1 轮：本端正常完成 step 0/1
		mock.sendCascadeUserMessage.mockImplementationOnce(async () => {
			const stream = mock.streams.at(-1)!;
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					fullyIdle: false,
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [0, 1],
							totalLength: 2,
							steps: [
								{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "第一轮" }] } },
								{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "第一轮回复" } },
							],
						},
					},
				}),
			);
			stream.onUpdate(envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
			return {};
		});
		const turn1 = createRecordingSink();
		await driver.sendPrompt("第一轮", undefined, turn1.sink);
		expect(turn1.events.filter((e) => e.name === "onTextDelta").map((e) => e.args[0])).toEqual(["第一轮回复"]);

		// 模拟外部原生 TUI 在此期间发了 step 2/3；第 2 轮建流后服务端先推完整基线（含 step 0..3 + IDLE）
		mock.streamAgentState.mockImplementationOnce((_cascadeId, onUpdate, opts) => {
			return new Promise<void>((resolve) => {
				const finish = () => resolve();
				opts?.signal?.addEventListener("abort", finish, { once: true });
				mock.streams.push({ conversationId: _cascadeId, onUpdate, options: opts, close: finish });
				// 建流后立刻推首帧完整基线（含外部新增的 step 2/3 与 IDLE）
				queueMicrotask(() => {
					onUpdate(
						envelope({
							conversationId: "cascade-new",
							status: "CASCADE_RUN_STATUS_IDLE",
							fullyIdle: true,
							mainTrajectoryUpdate: {
								stepsUpdate: {
									indices: [0, 1, 2, 3],
									totalLength: 4,
									steps: [
										{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "第一轮" }] } },
										{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "第一轮回复" } },
										{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "外部hi" }] } },
										{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "外部旧回复" } },
									],
								},
							},
						}),
					);
				});
			});
		});

		mock.sendCascadeUserMessage.mockImplementationOnce(async (req) => {
			const stream = mock.streams.at(-1)!;
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					fullyIdle: false,
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [4, 5],
							totalLength: 6,
							steps: [
								{
									type: "CORTEX_STEP_TYPE_USER_INPUT",
									userInput: { items: [{ text: "你是谁" }], clientMessageId: req.clientMessageId },
								},
								{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "本轮真实回复" } },
							],
						},
					},
				}),
			);
			stream.onUpdate(envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
			return {};
		});

		const turn2 = createRecordingSink();
		await driver.sendPrompt("你是谁", undefined, turn2.sink);

		// 绝不能把 step 3 的 "外部旧回复" 发射出来，必须只收到 "本轮真实回复"
		expect(turn2.events.filter((e) => e.name === "onTextDelta").map((e) => e.args[0])).toEqual(["本轮真实回复"]);
		expect(turn2.events.some((e) => e.name === "onTurnComplete")).toBe(true);
		expect(turn2.events.some((e) => e.name === "onError")).toBe(false);
	});

	it("单会话长驻流复用：全程仅 1 条流，回合间隙外部原生 TUI 推帧实时回传快照且续聊零重复", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		const externalSnapshots: Array<{ cascadeId: string; maxStepIndex: number; msgCount: number }> = [];
		driver.setExternalStateListener((cascadeId, snap) => {
			externalSnapshots.push({ cascadeId, maxStepIndex: snap.maxStepIndex, msgCount: snap.messages.length });
		});

		// 第 1 轮本端发消息
		mock.sendCascadeUserMessage.mockImplementationOnce(async (req) => {
			const stream = mock.streams[0];
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					fullyIdle: false,
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [0, 1],
							totalLength: 2,
							steps: [
								{
									type: "CORTEX_STEP_TYPE_USER_INPUT",
									userInput: { items: [{ text: "第一轮" }], clientMessageId: req.clientMessageId },
								},
								{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "第一轮回复" } },
							],
						},
					},
				}),
			);
			stream.onUpdate(envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
			return {};
		});

		const turn1 = createRecordingSink();
		await driver.sendPrompt("第一轮", undefined, turn1.sink);
		expect(mock.streamAgentState).toHaveBeenCalledTimes(1);
		expect(driver.getProjectionMaxStepIndex("cascade-new")).toBe(1);

		// 两轮之间：外部原生 TUI 推进 step 2/3，直接经同一条长驻流到达
		mock.streams[0].onUpdate(
			envelope({
				conversationId: "cascade-new",
				status: "CASCADE_RUN_STATUS_IDLE",
				fullyIdle: true,
				mainTrajectoryUpdate: {
					stepsUpdate: {
						indices: [2, 3],
						totalLength: 4,
						steps: [
							{
								type: "CORTEX_STEP_TYPE_USER_INPUT",
								metadata: { createdAt: "2026-12-18T10:00:00.000Z" },
								userInput: { items: [{ text: "外部提问" }] },
							},
							{
								type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
								metadata: {
									createdAt: "2026-12-18T10:00:00.500Z",
									completedAt: "2026-12-18T10:00:02.500Z",
								},
								plannerResponse: { response: "外部回复" },
							},
						],
					},
				},
			}),
		);
		expect(externalSnapshots.length).toBe(1);
		expect(externalSnapshots[0]).toEqual({ cascadeId: "cascade-new", maxStepIndex: 3, msgCount: 4 });

		// 第 2 轮续聊：复用同一条长驻流（不重建流、不重放外部旧回复）
		mock.sendCascadeUserMessage.mockImplementationOnce(async (req) => {
			const stream = mock.streams[0];
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					fullyIdle: false,
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [4, 5],
							totalLength: 6,
							steps: [
								{
									type: "CORTEX_STEP_TYPE_USER_INPUT",
									userInput: { items: [{ text: "第二轮" }], clientMessageId: req.clientMessageId },
								},
								{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "第二轮回复" } },
							],
						},
					},
				}),
			);
			stream.onUpdate(envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
			return {};
		});

		const turn2 = createRecordingSink();
		await driver.sendPrompt("第二轮", undefined, turn2.sink);
		expect(mock.streamAgentState).toHaveBeenCalledTimes(1);
		expect(turn2.events.filter((e) => e.name === "onTextDelta").map((e) => e.args[0])).toEqual(["第二轮回复"]);
		driver.dispose();
	});

	it("applyAgyNativeExternalSnapshot 对 uconv-* 仅增量追加外部新步骤，保留既有 u-/a- ID 并清理 turnTiming", () => {
		const conv: any = {
			id: "uconv-native-1",
			cwd: "/tmp/proj",
			engine: "agy",
			driverSessionId: "cas-native-1",
			agySyncedStep: 1,
			turnTiming: { startedAt: 1000, firstTokenAt: 1200 },
			messages: [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "本端问" }] },
				{ id: "a-1", role: "assistant", content: [{ type: "text", text: "本端答" }] },
			],
		};
		const flushSnapshot = vi.fn();
		const queueWrite = vi.fn();
		const host: AgyWakeupHost = {
			disposed: false,
			currentModel: "",
			activeConvId: conv.id,
			conversations: new Map([[conv.id, conv]]),
			store: { queueWrite } as any,
			agyRollbackSyncSuppressed: new Set(),
			isConvStreaming: () => false,
			hasAgyMessagesChanged: (a, b) => JSON.stringify(a) !== JSON.stringify(b),
			reconcileAgyStatsFromMessages: () => false,
			flushSnapshot,
			refreshSessions: vi.fn().mockResolvedValue(undefined),
		};

		const updated = applyAgyNativeExternalSnapshot(host, "cas-native-1", {
			conversationId: "cas-native-1",
			status: "CASCADE_RUN_STATUS_IDLE",
			isWorking: false,
			fullyIdle: true,
			maxStepIndex: 3,
			messages: [
				{ id: "agy-live-u-0", role: "user", content: [{ type: "text", text: "本端问" }] },
				{ id: "agy-live-a-1", role: "assistant", content: [{ type: "text", text: "本端答" }] },
				{ id: "agy-live-u-2", role: "user", content: [{ type: "text", text: "外部问" }] },
				{ id: "agy-live-a-3", role: "assistant", content: [{ type: "text", text: "外部答" }], durationMs: 2100 } as any,
			],
		});

		expect(updated).toBe(true);
		expect(conv.messages.map((m: any) => m.id)).toEqual(["u-1", "a-1", "agy-live-u-2", "agy-live-a-3"]);
		expect(conv.agySyncedStep).toBe(3);
		expect(conv.turnTiming).toBeUndefined();
		expect(queueWrite).toHaveBeenCalledTimes(1);
		expect(flushSnapshot).toHaveBeenCalledWith(true);
	});

	it("applyAgyNativeExternalSnapshot：冷恢复 prevSynced=-1 仅对齐基线不重放，且已有 agy-live-* 后不拉低 floor 重复本端消息", () => {
		// 1) 冷恢复老会话（prevSynced=-1、messages 仅 2 条但原生 step 已到 5）
		const coldConv: any = {
			id: "uconv-cold-1",
			cwd: "/tmp/proj",
			engine: "agy",
			driverSessionId: "cas-cold-1",
			agySyncedStep: -1,
			messages: [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "旧问" }] },
				{ id: "a-1", role: "assistant", content: [{ type: "text", text: "旧答" }] },
			],
		};
		const host: AgyWakeupHost = {
			disposed: false,
			currentModel: "",
			activeConvId: coldConv.id,
			conversations: new Map([[coldConv.id, coldConv]]),
			store: { queueWrite: vi.fn() } as any,
			agyRollbackSyncSuppressed: new Set(),
			isConvStreaming: () => false,
			hasAgyMessagesChanged: (a, b) => JSON.stringify(a) !== JSON.stringify(b),
			reconcileAgyStatsFromMessages: () => false,
			flushSnapshot: vi.fn(),
			refreshSessions: vi.fn().mockResolvedValue(undefined),
		};

		applyAgyNativeExternalSnapshot(host, "cas-cold-1", {
			conversationId: "cas-cold-1",
			status: "CASCADE_RUN_STATUS_IDLE",
			isWorking: false,
			fullyIdle: true,
			hasCompleteBaseline: true,
			maxStepIndex: 5,
			messages: [
				{ id: "agy-live-u-0", role: "user", content: [{ type: "text", text: "旧问" }] },
				{ id: "agy-live-a-5", role: "assistant", content: [{ type: "text", text: "旧答" }] },
			],
		});
		expect(coldConv.messages.map((m: any) => m.id)).toEqual(["u-1", "a-1"]);
		expect(coldConv.agySyncedStep).toBe(5);

		// 2) 已有 agy-live-a-6，之后本端推进到 step 8（u-2/a-2）：外部快照包含 step 0..9 时不得把 step 7..8 重复追加
		coldConv.messages.push(
			{ id: "agy-live-a-6", role: "assistant", content: [{ type: "text", text: "外部6" }] },
			{ id: "u-2", role: "user", content: [{ type: "text", text: "本端问" }] },
			{ id: "a-2", role: "assistant", content: [{ type: "text", text: "本端答" }] },
		);
		coldConv.agySyncedStep = 8;

		applyAgyNativeExternalSnapshot(host, "cas-cold-1", {
			conversationId: "cas-cold-1",
			status: "CASCADE_RUN_STATUS_IDLE",
			isWorking: false,
			fullyIdle: true,
			hasCompleteBaseline: true,
			maxStepIndex: 9,
			messages: [
				{ id: "agy-live-a-6", role: "assistant", content: [{ type: "text", text: "外部6" }] },
				{ id: "agy-live-u-7", role: "user", content: [{ type: "text", text: "本端问" }] },
				{ id: "agy-live-a-8", role: "assistant", content: [{ type: "text", text: "本端答" }] },
				{ id: "agy-live-a-9", role: "assistant", content: [{ type: "text", text: "外部新回复9" }] },
			],
		});
		expect(coldConv.messages.map((m: any) => m.id)).toEqual([
			"u-1",
			"a-1",
			"agy-live-a-6",
			"u-2",
			"a-2",
			"agy-live-a-9",
		]);
		expect(coldConv.agySyncedStep).toBe(9);
	});

	it("stopAgyWatcher 与 setDriverSessionId 换绑时通知 driver.detachExternalSession 防止长驻流泄漏", () => {
		const detachExternalSession = vi.fn();
		const conv: any = {
			id: "uconv-detach-1",
			cwd: "/tmp/proj",
			engine: "agy",
			driverSessionId: "cas-old-1",
			messages: [],
		};
		const host: AgyWakeupHost = {
			disposed: false,
			currentModel: "",
			activeConvId: conv.id,
			conversations: new Map([[conv.id, conv]]),
			driver: { id: "agy", detachExternalSession },
			store: { queueWrite: vi.fn() } as any,
			agyRollbackSyncSuppressed: new Set(),
			isConvStreaming: () => false,
			hasAgyMessagesChanged: () => false,
			reconcileAgyStatsFromMessages: () => false,
			flushSnapshot: vi.fn(),
			refreshSessions: vi.fn().mockResolvedValue(undefined),
		};

		stopAgyWatcher(host, conv.id);
		expect(detachExternalSession).toHaveBeenCalledWith("cas-old-1");

		detachExternalSession.mockClear();
		setDriverSessionId(host, conv, "cas-new-2");
		expect(detachExternalSession).toHaveBeenCalledWith("cas-old-1");
	});

	it("外部终态帧正文不变但补齐 durationMs/genDurationMs/usage 时必须落盘更新，防止 Worked 归零", () => {
		const conv: any = {
			id: "uconv-duration-1",
			cwd: "/tmp/proj",
			engine: "agy",
			driverSessionId: "cas-dur-1",
			agySyncedStep: 12,
			messages: [
				{ id: "u-1", role: "user", content: [{ type: "text", text: "旧问" }], timestamp: 1000 },
				{ id: "a-1", role: "assistant", content: [{ type: "text", text: "旧答" }], timestamp: 1100 },
			],
		};
		const queueWrite = vi.fn();
		const flushSnapshot = vi.fn();
		const host: AgyWakeupHost = {
			disposed: false,
			currentModel: "",
			activeConvId: conv.id,
			conversations: new Map([[conv.id, conv]]),
			driver: { id: "agy" },
			store: { queueWrite } as any,
			agyRollbackSyncSuppressed: new Set(),
			isConvStreaming: () => false,
			hasAgyMessagesChanged,
			reconcileAgyStatsFromMessages: () => false,
			flushSnapshot,
			refreshSessions: vi.fn().mockResolvedValue(undefined),
		};

		// 1) 流式运行态帧：正文已完整且带 ttftMs，但尚未有 completedAt（无 durationMs/usage）
		applyAgyNativeExternalSnapshot(host, "cas-dur-1", {
			conversationId: "cas-dur-1",
			status: "CASCADE_RUN_STATUS_RUNNING",
			isWorking: true,
			fullyIdle: false,
			hasCompleteBaseline: true,
			maxStepIndex: 14,
			messages: [
				{ id: "agy-live-u-13", role: "user", content: [{ type: "text", text: "你是谁" }], timestamp: 2000 },
				{
					id: "agy-live-a-14",
					role: "assistant",
					content: [{ type: "text", text: "我是 Antigravity" }],
					timestamp: 2077,
					model: "claude-sonnet-5-5-low",
					ttftMs: 949,
				},
			],
		});
		expect(conv.messages[3]?.durationMs).toBeUndefined();

		// 2) 终态帧：正文完全未变，仅补齐 durationMs / genDurationMs / usage
		applyAgyNativeExternalSnapshot(host, "cas-dur-1", {
			conversationId: "cas-dur-1",
			status: "CASCADE_RUN_STATUS_IDLE",
			isWorking: false,
			fullyIdle: true,
			hasCompleteBaseline: true,
			maxStepIndex: 14,
			messages: [
				{ id: "agy-live-u-13", role: "user", content: [{ type: "text", text: "你是谁" }], timestamp: 2000 },
				{
					id: "agy-live-a-14",
					role: "assistant",
					content: [{ type: "text", text: "我是 Antigravity" }],
					timestamp: 2077,
					model: "claude-sonnet-5-5-low",
					ttftMs: 949,
					durationMs: 2280,
					genDurationMs: 1331,
					usage: { inputTokens: 442, outputTokens: 120, cacheReadTokens: 23885, cacheWriteTokens: 0 },
				},
			],
		});

		expect(conv.messages[3]?.durationMs).toBe(2280);
		expect(conv.messages[3]?.genDurationMs).toBe(1331);
		expect(conv.messages[3]?.usage?.outputTokens).toBe(120);
		expect(queueWrite).toHaveBeenCalled();
	});

	it("能力声明 supportsTreeFork=true / systemPromptChannel=append-flag，且 Magpie 双路模型自动委托给 AgyAcpDriver", async () => {
		const prevDualRoute = getAgyMagpieDualRoute();
		const { client } = createMockClient();
		const delegateMock: any = {
			setCwd: vi.fn(),
			setPermissionMode: vi.fn(),
			setThinkingLevel: vi.fn(),
			setSystemPromptAppendix: vi.fn(),
			setInternalMcp: vi.fn(),
			onSessionTitleUpdate: vi.fn(),
			setModel: vi.fn().mockResolvedValue(undefined),
			createSession: vi.fn().mockResolvedValue("magpie-sid-1"),
			resumeSession: vi.fn().mockResolvedValue(undefined),
			invalidateSession: vi.fn(),
			getSessionId: vi.fn(() => "magpie-sid-1"),
			getActiveSessionId: vi.fn(() => "magpie-sid-1"),
			hasLiveProcess: vi.fn(() => true),
			sendPrompt: vi.fn().mockResolvedValue(undefined),
			steerTurn: vi.fn().mockResolvedValue({ ok: true }),
			abort: vi.fn().mockResolvedValue(undefined),
			forkSession: vi.fn().mockResolvedValue("magpie-fork-2"),
			revertToTurn: vi.fn().mockResolvedValue({ ok: true }),
			dispose: vi.fn(),
		};
		const createMagpieDelegate = vi.fn(() => delegateMock);

		const driver = new AgyNativeDriver("/tmp/proj-magpie", {
			client,
			createMagpieDelegate,
		});
		expect(driver.capabilities.supportsTreeFork).toBe(true);
		expect(driver.capabilities.systemPromptChannel).toBe("append-flag");
		expect(driver.supportsSessionTitleSync()).toBe(true);

		try {
			setAgyMagpieDualRoute(true);
			driver.setPermissionMode("plan");
			driver.setThinkingLevel("high");
			driver.setSystemPromptAppendix("自定义指令");

			// 选中 Magpie 网关模型（含 <provider>/）自动委托，不触碰官方 ConnectRPC
			await driver.setModel("agy/wb2api/deepseek-v4.1-flash-merge");
			expect(driver.supportsSessionTitleSync()).toBe(false);
			expect(createMagpieDelegate).toHaveBeenCalledTimes(1);
			expect(delegateMock.setPermissionMode).toHaveBeenCalledWith("plan");
			expect(delegateMock.setThinkingLevel).toHaveBeenCalledWith("high");
			expect(delegateMock.setSystemPromptAppendix).toHaveBeenCalledWith("自定义指令");
			expect(delegateMock.setModel).toHaveBeenCalledWith("agy/wb2api/deepseek-v4.1-flash-merge");

			const sink: AgentEventSink = {
				onTextDelta: vi.fn(),
				onThinkingDelta: vi.fn(),
				onToolStart: vi.fn(),
				onToolEnd: vi.fn(),
				onTurnComplete: vi.fn(),
				onError: vi.fn(),
			};
			await driver.sendPrompt("你好 Magpie", undefined, sink);
			expect(delegateMock.sendPrompt).toHaveBeenCalledTimes(1);
			expect(client.startCascade).not.toHaveBeenCalled();
			expect(client.sendCascadeUserMessage).not.toHaveBeenCalled();
			expect(driver.getActiveSessionId()).toBe("magpie-sid-1");
			expect(driver.hasLiveProcess()).toBe(true);

			// 外部旁观在 Magpie 路由下不连官方 cli-server
			driver.attachExternalSession("magpie-sid-1");
			expect(client.streamAgentState).not.toHaveBeenCalled();

			const steerRes = await driver.steerTurn("magpie-sid-1", "插话");
			expect(steerRes).toEqual({ ok: true });
			expect(delegateMock.steerTurn).toHaveBeenCalledTimes(1);

			const forkId = await driver.forkSession("magpie-sid-1", 2);
			expect(forkId).toBe("magpie-fork-2");
			expect(delegateMock.forkSession).toHaveBeenCalledWith("magpie-sid-1", 2);

			const revertRes = await driver.revertToTurn("magpie-fork-2", { messageId: "u-1", userTurnIndex: 0 });
			expect(revertRes).toEqual({ ok: true });
			expect(delegateMock.revertToTurn).toHaveBeenCalledTimes(1);

			await driver.abort();
			expect(delegateMock.abort).toHaveBeenCalledTimes(1);

			driver.dispose();
			expect(delegateMock.dispose).toHaveBeenCalledTimes(1);
		} finally {
			setAgyMagpieDualRoute(prevDualRoute);
		}
	});

	it("quickAskMode 按当前目录 → quickAskFallbackDir 优先级动态解析 agentPath", async () => {
		const root = mkdtempSync(join(tmpdir(), "agy-native-quick-"));
		const dirWithLocal = join(root, "proj-local");
		const dirNoLocal = join(root, "proj-plain");
		const fallbackDir = join(root, "fallback-quick");
		const localAgentMd = join(dirWithLocal, ".agents", "agents", "quick-ask", "agent.md");
		const fallbackAgentMd = join(fallbackDir, ".agents", "agents", "quick-ask", "agent.md");
		mkdirSync(join(dirWithLocal, ".agents", "agents", "quick-ask"), { recursive: true });
		mkdirSync(dirNoLocal, { recursive: true });
		mkdirSync(join(fallbackDir, ".agents", "agents", "quick-ask"), { recursive: true });
		writeFileSync(localAgentMd, "---\nname: quick-ask\n---\n");
		writeFileSync(fallbackAgentMd, "---\nname: quick-ask\n---\n");

		const startCascade = vi.fn().mockResolvedValue("cid-quick-1");
		const client = {
			startCascade,
			getModelConfigData: vi.fn().mockResolvedValue({ clientModelConfigs: [] }),
			streamAgentState: vi.fn(),
			sendCascadeUserMessage: vi.fn(),
			cancelInvocation: vi.fn(),
			handleUserInteraction: vi.fn(),
			revertToStep: vi.fn(),
			getSlashCommands: vi.fn(),
			forkConversation: vi.fn(),
			getModelResponse: vi.fn(),
			requestAgentQuota: vi.fn(),
			getPermissionSettings: vi.fn(),
			updatePermissionSettings: vi.fn(),
		} as unknown as AgyConnectClient;

		const driver = new AgyNativeDriver(dirWithLocal, {
			client,
			quickAskMode: true,
			quickAskFallbackDir: fallbackDir,
		});
		try {
			await driver.createSession();
			expect(startCascade).toHaveBeenLastCalledWith([expect.stringContaining("proj-local")], {
				agentPath: localAgentMd,
				customAgentSpec: expect.objectContaining({
					promptSectionCustomization: expect.objectContaining({
						appendPromptSections: expect.any(Array),
					}),
				}),
			});

			driver.setCwd(dirNoLocal);
			await driver.createSession();
			expect(startCascade).toHaveBeenLastCalledWith([expect.stringContaining("proj-plain")], {
				agentPath: fallbackAgentMd,
				customAgentSpec: expect.objectContaining({
					promptSectionCustomization: expect.objectContaining({
						appendPromptSections: expect.any(Array),
					}),
				}),
			});
		} finally {
			driver.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("quickAskMode 在 customAgentSpec 中补注 OS/cwd、项目 AGENTS.md 并拼接自定义指令", async () => {
		const root = mkdtempSync(join(tmpdir(), "agy-native-quick-prompt-"));
		const agentsPath = join(root, "AGENTS.md");
		writeFileSync(agentsPath, "# 项目规范\n始终先写测试", "utf8");
		const mock = createMockClient();
		const driver = new AgyNativeDriver(root, { client: mock.client, quickAskMode: true });
		try {
			driver.setSystemPromptAppendix("请用中文回答");
			await driver.createSession();
			const opts = mock.startCascade.mock.calls[0]?.[1] as {
				customAgentSpec?: {
					promptSectionCustomization?: {
						appendPromptSections?: Array<{ title?: string; content?: string }>;
					};
				};
			};
			const sections = opts?.customAgentSpec?.promptSectionCustomization?.appendPromptSections;
			expect(sections).toHaveLength(1);
			expect(sections?.[0]?.title).toBe("LenDeck Custom Instructions");
			const content = sections?.[0]?.content ?? "";
			expect(content).toContain(`OS: ${process.platform}`);
			expect(content).toContain(`Current working directory: ${root}`);
			expect(content).toContain(`<RULE[${agentsPath}]>`);
			expect(content).toContain("始终先写测试");
			expect(content.endsWith("请用中文回答")).toBe(true);
		} finally {
			driver.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("quickAskMode 通过 GetAgentScripts 解析 agent.md 并将 agentConfig 注入 StartCascade.customAgentSpec", async () => {
		const root = mkdtempSync(join(tmpdir(), "agy-native-quick-agent-cfg-"));
		const workDir = join(root, "proj");
		const fallbackDir = join(root, "quick-home");
		const fallbackAgentMd = join(fallbackDir, ".agents", "agents", "quick-ask", "agent.md");
		mkdirSync(workDir, { recursive: true });
		mkdirSync(join(fallbackDir, ".agents", "agents", "quick-ask"), { recursive: true });
		writeFileSync(fallbackAgentMd, "---\nname: quick-ask\nexcludeDefaultComponents: true\n---\n", "utf8");

		const parsedAgentConfig = {
			mixinConfig: {
				tools: [
					{ name: "read_file", builtin: true },
					{ name: "search_web", builtin: true },
				],
			},
			customizationDiscovery: {
				agentPath: pathToFileURL(fallbackAgentMd).href,
			},
		};
		const mock = createMockClient();
		mock.getAgentScripts.mockResolvedValueOnce({
			agentScripts: [{ name: "quick-ask", mainAgent: true, config: { agentConfig: parsedAgentConfig } }],
			agentCustomizations: [
				{
					path: pathToFileURL(fallbackAgentMd).href,
					agent: { name: "quick-ask", config: { agentConfig: parsedAgentConfig } },
				},
			],
		});
		const driver = new AgyNativeDriver(workDir, {
			client: mock.client,
			quickAskMode: true,
			quickAskFallbackDir: fallbackDir,
		});
		try {
			await driver.createSession();
			expect(mock.getAgentScripts).toHaveBeenCalledTimes(1);
			expect(mock.getAgentScripts).toHaveBeenCalledWith([pathToFileURL(workDir).href, pathToFileURL(fallbackDir).href]);
			const opts = mock.startCascade.mock.calls[0]?.[1] as {
				agentPath?: string;
				customAgentSpec?: {
					agentConfig?: Record<string, unknown>;
					promptSectionCustomization?: Record<string, unknown>;
				};
			};
			expect(opts.agentPath).toBe(fallbackAgentMd);
			expect(opts.customAgentSpec?.agentConfig).toEqual(parsedAgentConfig);
			expect(opts.customAgentSpec?.promptSectionCustomization).toBeDefined();
		} finally {
			driver.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("GetAgentScripts 失败时降级不阻塞建会话，显式 customAgentSpec.agentConfig 时跳过远程查询", async () => {
		const root = mkdtempSync(join(tmpdir(), "agy-native-quick-fallback-"));
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const mock = createMockClient();
		mock.getAgentScripts.mockRejectedValueOnce(new Error("rpc unimplemented"));
		const driver = new AgyNativeDriver(root, { client: mock.client, quickAskMode: true });
		try {
			await expect(driver.createSession()).resolves.toBe("cascade-new");
			expect(warnSpy).toHaveBeenCalledTimes(1);

			const explicitAgentConfig = { mixinConfig: { tools: [] } };
			const driverExplicit = new AgyNativeDriver(root, {
				client: mock.client,
				quickAskMode: true,
				customAgentSpec: { agentConfig: explicitAgentConfig },
			});
			try {
				await driverExplicit.createSession();
				expect(mock.getAgentScripts).toHaveBeenCalledTimes(1);
				const opts = mock.startCascade.mock.calls[1]?.[1] as {
					customAgentSpec?: { agentConfig?: Record<string, unknown> };
				};
				expect(opts.customAgentSpec?.agentConfig).toEqual(explicitAgentConfig);
			} finally {
				driverExplicit.dispose();
			}
		} finally {
			warnSpy.mockRestore();
			driver.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("单流外部旁观/后台唤醒：首帧抑制历史 PlanBoard 但同步当前后台任务与弹窗，增量帧统一分发 PlanBoard/弹窗/消框", async () => {
		let emitUpdate: ((env: AgyStateUpdateEnvelope) => void) | null = null;
		let finishStream: (() => void) | null = null;
		const handleUserInteraction = vi.fn().mockResolvedValue({});
		const client = {
			streamAgentState: vi.fn(
				(_cid: string, onUpdate: (env: AgyStateUpdateEnvelope) => void, opts?: { signal?: AbortSignal }) => {
					emitUpdate = onUpdate;
					return new Promise<void>((resolve) => {
						finishStream = resolve;
						opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
					});
				},
			),
			handleUserInteraction,
			getModelConfigData: vi.fn().mockResolvedValue({ clientModelConfigs: [] }),
		} as unknown as AgyConnectClient;

		const driver = new AgyNativeDriver("/tmp/proj", { client });
		const bgEvents: unknown[] = [];
		const planEvents: unknown[] = [];
		const approvals: Array<{
			cascadeId: string;
			requestId: string;
			toolName: string;
			params: Record<string, unknown>;
		}> = [];
		const questions: Array<{ cascadeId: string; requestId: string; questions: unknown[] }> = [];
		const resolved: Array<{ cascadeId: string; requestId: string; kind: string }> = [];

		driver.setExternalSideEffectsListener({
			onBackgroundTasks: (_cid, tasks) => bgEvents.push(tasks),
			onPlanSteps: (_cid, steps) => planEvents.push(steps),
			onApprovalRequest: (cascadeId, requestId, toolName, params) => {
				approvals.push({ cascadeId, requestId, toolName, params });
			},
			onQuestionRequest: (cascadeId, requestId, qs) => {
				questions.push({ cascadeId, requestId, questions: qs });
			},
			onInteractionResolved: (cascadeId, requestId, kind) => {
				resolved.push({ cascadeId, requestId, kind });
			},
		});

		try {
			driver.attachExternalSession("cas-ext-side-1");
			expect(emitUpdate).toBeTruthy();

			// 1) 首帧完整基线：含历史 update_steps（必须抑制），但当前活跃后台任务与待审批弹窗必须同步
			emitUpdate!({
				update: {
					conversationId: "cas-ext-side-1",
					trajectoryId: "traj-ext-1",
					status: "CASCADE_RUN_STATUS_WAITING_FOR_USER",
					backgroundTasksUpdate: {
						totalLength: 1,
						indices: [0],
						backgroundTasks: [{ taskSnapshot: { taskId: "bg-1", description: "run vitest" } }],
					},
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 2,
							indices: [0, 1],
							steps: [
								{
									type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
									plannerResponse: {
										toolCalls: [
											{
												id: "tc-old-plan",
												name: "update_steps",
												argumentsJson: JSON.stringify({
													steps: [{ title: "old step", status: "done" }],
												}),
											},
										],
									},
								},
								{
									type: "CORTEX_STEP_TYPE_RUN_COMMAND",
									status: "CORTEX_STEP_STATUS_WAITING",
									metadata: { toolCall: { id: "tc-cmd-1", name: "run_command" } },
									requestedInteraction: {
										runCommand: { proposedCommandLine: "npm test" },
									},
								},
							],
						},
					},
				},
			});

			expect(planEvents).toHaveLength(0);
			expect(bgEvents).toEqual([[{ taskId: "bg-1", name: "run vitest" }]]);
			expect(approvals).toHaveLength(1);
			expect(approvals[0].toolName).toBe("run_command");

			// 2) 后续增量帧：旧审批已完成（应自动消框）、出现新 update_steps 和提问弹窗
			emitUpdate!({
				update: {
					conversationId: "cas-ext-side-1",
					trajectoryId: "traj-ext-1",
					status: "CASCADE_RUN_STATUS_WAITING_FOR_USER",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 4,
							indices: [1, 2, 3],
							steps: [
								{
									type: "CORTEX_STEP_TYPE_RUN_COMMAND",
									status: "CORTEX_STEP_STATUS_DONE",
									metadata: { toolCall: { id: "tc-cmd-1", name: "run_command" } },
								},
								{
									type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
									plannerResponse: {
										toolCalls: [
											{
												id: "tc-new-plan",
												name: "update_steps",
												argumentsJson: JSON.stringify({
													steps: [{ title: "new wakeup step", status: "in_progress" }],
												}),
											},
										],
									},
								},
								{
									type: "CORTEX_STEP_TYPE_ASK_USER_QUESTION",
									status: "CORTEX_STEP_STATUS_WAITING",
									metadata: { toolCall: { id: "tc-ask-1", name: "ask_question" } },
									requestedInteraction: {
										askQuestion: {
											questions: [
												{
													id: "q1",
													question: "继续执行？",
													options: [{ id: "opt-yes", label: "继续" }],
												},
											],
										},
									},
								},
							],
						},
					},
				},
			});

			expect(planEvents).toEqual([[{ title: "new wakeup step", status: "in_progress" }]]);
			expect(resolved).toEqual([{ cascadeId: "cas-ext-side-1", requestId: approvals[0].requestId, kind: "approval" }]);
			expect(questions).toHaveLength(1);

			// 通过 driver.respondQuestion 应答外部旁观提问弹窗
			const answered = await driver.respondQuestion(questions[0].requestId, [{ id: "q1", selected: ["继续"] }]);
			expect(answered).toBe(true);
			expect(handleUserInteraction).toHaveBeenCalledWith("cas-ext-side-1", {
				trajectoryId: "traj-ext-1",
				stepIndex: 3,
				askQuestion: {
					cancelled: false,
					responses: [{ selectedOptionIds: ["opt-yes"], skipped: false }],
				},
			});

			// 3) 再次出现未应答审批后 detachExternalSession，自动触发消框
			emitUpdate!({
				update: {
					conversationId: "cas-ext-side-1",
					trajectoryId: "traj-ext-1",
					status: "CASCADE_RUN_STATUS_WAITING_FOR_USER",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 5,
							indices: [4],
							steps: [
								{
									type: "CORTEX_STEP_TYPE_RUN_COMMAND",
									status: "CORTEX_STEP_STATUS_WAITING",
									metadata: { toolCall: { id: "tc-cmd-2", name: "run_command" } },
									requestedInteraction: { runCommand: { proposedCommandLine: "git status" } },
								},
							],
						},
					},
				},
			});
			expect(approvals).toHaveLength(2);
			driver.detachExternalSession("cas-ext-side-1");
			expect(resolved).toContainEqual({
				cascadeId: "cas-ext-side-1",
				requestId: approvals[1].requestId,
				kind: "approval",
			});
			(finishStream as (() => void) | null)?.();
		} finally {
			driver.dispose();
		}
	});

	it("主动流多端审批消框：终端侧处理 waitingStep 消失后触发 onInteractionResolved", async () => {
		let emitUpdate: ((env: AgyStateUpdateEnvelope) => void) | null = null;
		const client = {
			startCascade: vi.fn().mockResolvedValue("cas-turn-resolve-1"),
			streamAgentState: vi.fn(
				(_cid: string, onUpdate: (env: AgyStateUpdateEnvelope) => void, opts?: { signal?: AbortSignal }) => {
					emitUpdate = onUpdate;
					return new Promise<void>((resolve) => {
						opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
					});
				},
			),
			sendCascadeUserMessage: vi.fn().mockResolvedValue(undefined),
			getModelConfigData: vi.fn().mockResolvedValue({ clientModelConfigs: [] }),
		} as unknown as AgyConnectClient;

		const driver = new AgyNativeDriver("/tmp/proj", { client });
		const resolved: Array<{ cascadeId: string; requestId: string; kind: string }> = [];
		driver.setExternalSideEffectsListener({
			onInteractionResolved: (cascadeId, requestId, kind) => {
				resolved.push({ cascadeId, requestId, kind });
			},
		});

		const approvalReqIds: string[] = [];
		const sink: AgentEventSink = {
			onTextDelta: vi.fn(),
			onThinkingDelta: vi.fn(),
			onToolStart: vi.fn(),
			onToolEnd: vi.fn(),
			onTurnComplete: vi.fn(),
			onError: vi.fn(),
			supportsApproval: true,
			onApprovalRequest: (reqId) => {
				approvalReqIds.push(reqId);
			},
		};

		try {
			const turnPromise = driver.sendPrompt("执行命令", undefined, sink);
			await vi.waitFor(() => {
				expect(client.sendCascadeUserMessage).toHaveBeenCalledTimes(1);
			});
			emitUpdate!({
				update: {
					conversationId: "cas-turn-resolve-1",
					trajectoryId: "traj-turn-1",
					status: "CASCADE_RUN_STATUS_WAITING_FOR_USER",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 1,
							indices: [0],
							steps: [
								{
									type: "CORTEX_STEP_TYPE_RUN_COMMAND",
									status: "CORTEX_STEP_STATUS_WAITING",
									metadata: { toolCall: { id: "tc-turn-cmd", name: "run_command" } },
									requestedInteraction: { runCommand: { proposedCommandLine: "ls" } },
								},
							],
						},
					},
				},
			});
			expect(approvalReqIds).toHaveLength(1);

			// 终端侧确认后进入 DONE -> IDLE，前端弹窗同步消框
			emitUpdate!({
				update: {
					conversationId: "cas-turn-resolve-1",
					trajectoryId: "traj-turn-1",
					status: "CASCADE_RUN_STATUS_IDLE",
					fullyIdle: true,
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 1,
							indices: [0],
							steps: [
								{
									type: "CORTEX_STEP_TYPE_RUN_COMMAND",
									status: "CORTEX_STEP_STATUS_DONE",
									metadata: { toolCall: { id: "tc-turn-cmd", name: "run_command" } },
								},
							],
						},
					},
				},
			});
			await turnPromise;
			expect(resolved).toEqual([{ cascadeId: "cas-turn-resolve-1", requestId: approvalReqIds[0], kind: "approval" }]);
		} finally {
			driver.dispose();
		}
	});

	it("主动流步级真实耗时上报：PLANNER_RESPONSE 带 metadata 时间戳时经 onContextUsageUpdate 推送 ttftMs 与 genDurationMs", async () => {
		let emitUpdate: ((env: AgyStateUpdateEnvelope) => void) | null = null;
		let sentClientMsgId = "";
		const client = {
			startCascade: vi.fn().mockResolvedValue("cas-turn-timing-1"),
			streamAgentState: vi.fn(
				(_cid: string, onUpdate: (env: AgyStateUpdateEnvelope) => void, opts?: { signal?: AbortSignal }) => {
					emitUpdate = onUpdate;
					return new Promise<void>((resolve) => {
						opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
					});
				},
			),
			sendCascadeUserMessage: vi
				.fn()
				.mockImplementation(async (_cid: string, _items: unknown, opts?: { clientMessageId?: string }) => {
					sentClientMsgId = opts?.clientMessageId ?? "";
				}),
			getModelConfigData: vi.fn().mockResolvedValue({ clientModelConfigs: [] }),
		} as unknown as AgyConnectClient;

		const driver = new AgyNativeDriver("/tmp/proj", { client });
		const contextUpdates: Array<{ ttftMs?: number; genDurationMs?: number; contextTokens?: number }> = [];
		const sink: AgentEventSink = {
			onTextDelta: vi.fn(),
			onThinkingDelta: vi.fn(),
			onToolStart: vi.fn(),
			onToolEnd: vi.fn(),
			onTurnComplete: vi.fn(),
			onError: vi.fn(),
			onContextUsageUpdate: (u) => {
				contextUpdates.push({
					...(typeof u.ttftMs === "number" ? { ttftMs: u.ttftMs } : {}),
					...(typeof u.genDurationMs === "number" ? { genDurationMs: u.genDurationMs } : {}),
					...(typeof u.contextTokens === "number" ? { contextTokens: u.contextTokens } : {}),
				});
			},
		};

		try {
			const turnPromise = driver.sendPrompt("测试耗时", undefined, sink);
			await vi.waitFor(() => {
				expect(client.sendCascadeUserMessage).toHaveBeenCalledTimes(1);
			});

			emitUpdate!({
				update: {
					conversationId: "cas-turn-timing-1",
					trajectoryId: "traj-timing-1",
					status: "CASCADE_RUN_STATUS_IDLE",
					fullyIdle: true,
					contextWindowUsage: { usedTokens: 1000, maxTokens: 100000 },
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 2,
							indices: [0, 1],
							steps: [
								{
									type: "CORTEX_STEP_TYPE_USER_INPUT",
									userInput: { items: [{ text: "测试耗时" }], clientMessageId: sentClientMsgId },
								},
								{
									type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
									status: "CORTEX_STEP_STATUS_DONE",
									metadata: {
										createdAt: "2026-01-01T00:00:00.000Z",
										viewableAt: "2026-01-01T00:00:01.500Z",
										completedAt: "2026-01-01T00:00:05.000Z",
									},
									plannerResponse: { response: "完成" },
								},
							],
						},
					},
				},
			});

			await turnPromise;
			expect(contextUpdates).toEqual([{ contextTokens: 1000, ttftMs: 1500, genDurationMs: 5000 }]);
		} finally {
			driver.dispose();
		}
	});

	it("外部旁观弹窗被宿主暂时拒收（返回 false）时不锁死 waitingKeys，下帧可重试补弹", () => {
		let emitUpdate: ((env: AgyStateUpdateEnvelope) => void) | null = null;
		const client = {
			streamAgentState: vi.fn(
				(_cid: string, onUpdate: (env: AgyStateUpdateEnvelope) => void, opts?: { signal?: AbortSignal }) => {
					emitUpdate = onUpdate;
					return new Promise<void>((resolve) => {
						opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
					});
				},
			),
			getModelConfigData: vi.fn().mockResolvedValue({ clientModelConfigs: [] }),
		} as unknown as AgyConnectClient;

		const driver = new AgyNativeDriver("/tmp/proj", { client });
		let accept = false;
		const acceptedReqIds: string[] = [];
		driver.setExternalSideEffectsListener({
			onApprovalRequest: (_cid, requestId) => {
				if (!accept) return false;
				acceptedReqIds.push(requestId);
				return true;
			},
		});

		try {
			driver.attachExternalSession("cas-retry-wait-1");
			const frame: AgyStateUpdateEnvelope = {
				update: {
					conversationId: "cas-retry-wait-1",
					trajectoryId: "traj-retry-1",
					status: "CASCADE_RUN_STATUS_WAITING_FOR_USER",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 1,
							indices: [0],
							steps: [
								{
									type: "CORTEX_STEP_TYPE_RUN_COMMAND",
									status: "CORTEX_STEP_STATUS_WAITING",
									metadata: { toolCall: { id: "tc-retry-1", name: "run_command" } },
									requestedInteraction: { runCommand: { proposedCommandLine: "echo hi" } },
								},
							],
						},
					},
				},
			};
			emitUpdate!(frame);
			expect(acceptedReqIds).toHaveLength(0);

			accept = true;
			emitUpdate!(frame);
			expect(acceptedReqIds).toHaveLength(1);
		} finally {
			driver.dispose();
		}
	});

	it("旁观投影将 hook SYSTEM_MESSAGE 统一折成 toolCall + toolResult（不再外露 custom hook-event），且 uconv-* 增量同步可正确识别步号", () => {
		const proj = new AgyCascadeProjection("cas-hook-fold");
		proj.applyEnvelope({
			update: {
				conversationId: "cas-hook-fold",
				status: "CASCADE_RUN_STATUS_IDLE",
				fullyIdle: true,
				mainTrajectoryUpdate: {
					stepsUpdate: {
						totalLength: 3,
						indices: [0, 1, 2],
						steps: [
							{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "hello" }] } },
							{
								type: "CORTEX_STEP_TYPE_SYSTEM_MESSAGE",
								systemMessage: {
									message: "The following system message was injected by a PreInvocation hook:\n【进度提醒】测试内容",
								},
							},
							{
								type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
								plannerResponse: { response: "ok" },
							},
						],
					},
				},
			},
		});
		const snap = proj.buildSnapshot();
		expect(snap.messages.some((m) => m.role === "custom")).toBe(false);
		const hookCall = snap.messages.find((m) => m.id === "agy-live-hook-a-1");
		const hookRes = snap.messages.find((m) => m.id === "agy-live-hook-tr-1");
		expect(hookCall?.role).toBe("assistant");
		expect(hookCall?.content[0]).toMatchObject({
			type: "toolCall",
			name: "hook",
			arguments: { hook: "PreInvocation" },
		});
		expect(hookRes?.role).toBe("toolResult");
		expect(hookRes?.content[0]).toMatchObject({ type: "text", text: "【进度提醒】测试内容" });

		const conv = {
			id: "uconv-hook-1",
			driverSessionId: "cas-hook-fold",
			title: "test",
			cwd: "/tmp/proj",
			messages: [{ id: "u-1", role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }],
			agySyncedStep: 0,
			createdAt: 1,
			updatedAt: 1,
		} as unknown as UniversalConversation;
		const host = {
			disposed: false,
			conversations: new Map([[conv.id, conv]]),
			agyRollbackSyncSuppressed: new Set<string>(),
			activeConvId: conv.id,
			currentModel: "agy/default",
			store: { loadConversation: vi.fn(), queueWrite: vi.fn() },
			isConvStreaming: () => false,
			flushSnapshot: vi.fn(),
			refreshSessions: vi.fn().mockResolvedValue(undefined),
			hasAgyMessagesChanged: (a: unknown[], b: unknown[]) => JSON.stringify(a) !== JSON.stringify(b),
			reconcileAgyStatsFromMessages: () => false,
		} as unknown as AgyWakeupHost;

		expect(applyAgyNativeExternalSnapshot(host, "cas-hook-fold", snap)).toBe(true);
		expect(conv.messages.map((m) => m.id)).toEqual(["u-1", "agy-live-hook-a-1", "agy-live-hook-tr-1", "agy-live-a-2"]);
		expect(conv.agySyncedStep).toBe(2);
	});

	it("单流外部旁观快速退避耗尽后仅触发一次 onStreamFallback，并保持 30s 低频保活探测直至恢复或解绑", async () => {
		vi.useFakeTimers();
		try {
			let shouldRecover = false;
			const streamAgentState = vi.fn(
				(
					_cid: string,
					onUpdate: (env: AgyStateUpdateEnvelope) => void,
					opts?: { signal?: AbortSignal },
				): Promise<void> => {
					if (!shouldRecover) {
						return Promise.reject(new Error("server unavailable"));
					}
					onUpdate({
						update: {
							status: "CASCADE_RUN_STATUS_IDLE",
							mainTrajectoryUpdate: { stepsUpdate: { indices: [], steps: [], totalLength: 0 } },
						},
					});
					return new Promise<void>((resolve) => {
						opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
					});
				},
			);
			const client = {
				streamAgentState,
				getModelConfigData: vi.fn().mockResolvedValue({ clientModelConfigs: [] }),
			} as unknown as AgyConnectClient;

			const driver = new AgyNativeDriver("/tmp/proj", { client });
			const fallbacks: string[] = [];
			driver.setExternalSideEffectsListener({
				onStreamFallback: (cid) => fallbacks.push(cid),
			});

			try {
				driver.attachExternalSession("cas-fallback-1");
				// 1 次初始建流 + 10 次指数退避，触达上限并触发一次 onStreamFallback
				for (let i = 0; i < 11; i++) {
					await vi.runOnlyPendingTimersAsync();
				}
				expect(fallbacks).toEqual(["cas-fallback-1"]);

				// 进入 30s 低频保活探测：再过 30s 会探测一次，且不再重复触发 onStreamFallback
				const callsAtFallback = streamAgentState.mock.calls.length;
				await vi.advanceTimersByTimeAsync(30_000);
				expect(streamAgentState.mock.calls.length).toBe(callsAtFallback + 1);
				expect(fallbacks).toEqual(["cas-fallback-1"]);

				// cli-server 恢复后，下一次 30s 探测自动重连并恢复活跃长驻流
				shouldRecover = true;
				await vi.advanceTimersByTimeAsync(30_000);
				expect(driver.hasActiveSessionStream("cas-fallback-1")).toBe(true);

				// 解绑后停止一切探测与长驻流
				driver.detachExternalSession("cas-fallback-1");
				expect(driver.hasActiveSessionStream("cas-fallback-1")).toBe(false);
				const callsAfterDetach = streamAgentState.mock.calls.length;
				await vi.advanceTimersByTimeAsync(60_000);
				expect(streamAgentState.mock.calls.length).toBe(callsAfterDetach);
			} finally {
				driver.dispose();
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("对齐 agy-acp：存在非 daemon 后台任务且未 fullyIdle 时，IDLE 不提前结束回合；后台任务完成或仅剩 daemon 任务时正常结束", async () => {
		let emitUpdate: ((env: AgyStateUpdateEnvelope) => void) | null = null;
		const client = {
			startCascade: vi.fn().mockResolvedValue("cas-bg-hold-1"),
			streamAgentState: vi.fn(
				(_cid: string, onUpdate: (env: AgyStateUpdateEnvelope) => void, opts?: { signal?: AbortSignal }) => {
					emitUpdate = onUpdate;
					return new Promise<void>((resolve) => {
						opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
					});
				},
			),
			sendCascadeUserMessage: vi.fn().mockResolvedValue(undefined),
			getModelConfigData: vi.fn().mockResolvedValue({ clientModelConfigs: [] }),
		} as unknown as AgyConnectClient;

		const driver = new AgyNativeDriver("/tmp/proj", { client });
		const onTurnComplete = vi.fn();
		const texts: string[] = [];
		const sink: AgentEventSink = {
			onTextDelta: (d) => texts.push(d),
			onThinkingDelta: vi.fn(),
			onToolStart: vi.fn(),
			onToolEnd: vi.fn(),
			onTurnComplete,
			onError: vi.fn(),
		};

		try {
			const turnPromise = driver.sendPrompt("跑一个后台命令", undefined, sink);
			await vi.waitFor(() => {
				expect(client.sendCascadeUserMessage).toHaveBeenCalledTimes(1);
			});

			// 1) 模型输出正文后进入 IDLE，但非 daemon 后台任务仍在跑且 fullyIdle=false：不得提前结束回合
			emitUpdate!({
				update: {
					conversationId: "cas-bg-hold-1",
					status: "CASCADE_RUN_STATUS_IDLE",
					fullyIdle: false,
					backgroundTasksUpdate: {
						totalLength: 1,
						indices: [0],
						backgroundTasks: [
							{
								taskSnapshot: { taskId: "cas-bg-hold-1/task-1", description: "sleep 20", isDaemon: false },
								step: { status: "CORTEX_STEP_STATUS_RUNNING" },
							},
						],
					},
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 1,
							indices: [0],
							steps: [{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "已转后台" } }],
						},
					},
				},
			});
			await Promise.resolve();
			expect(onTurnComplete).not.toHaveBeenCalled();

			// 2) 后台任务刚清零但 fullyIdle=false（等待唤醒模型收尾的间隙）：先不立即结束回合
			emitUpdate!({
				update: {
					conversationId: "cas-bg-hold-1",
					status: "CASCADE_RUN_STATUS_IDLE",
					fullyIdle: false,
					backgroundTasksUpdate: {
						totalLength: 1,
						indices: [0],
						backgroundTasks: [
							{
								taskSnapshot: { taskId: "cas-bg-hold-1/daemon-1", description: "dev server", isDaemon: true },
								step: { status: "CORTEX_STEP_STATUS_RUNNING" },
							},
						],
					},
				},
			});
			await Promise.resolve();
			expect(onTurnComplete).not.toHaveBeenCalled();

			// 3) 服务端唤醒模型进入 RUNNING 输出收尾正文，随后真正 fullyIdle=true 才结束回合
			emitUpdate!({
				update: {
					conversationId: "cas-bg-hold-1",
					status: "CASCADE_RUN_STATUS_RUNNING",
					fullyIdle: false,
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 2,
							indices: [1],
							steps: [{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "跑完了" } }],
						},
					},
				},
			});
			emitUpdate!({
				update: {
					conversationId: "cas-bg-hold-1",
					status: "CASCADE_RUN_STATUS_IDLE",
					fullyIdle: true,
				},
			});

			await turnPromise;
			expect(onTurnComplete).toHaveBeenCalledTimes(1);
			expect(texts).toEqual(["已转后台", "跑完了"]);

			// 4) 第二轮（模拟 proto3 JSON 省略 bool 零值 fullyIdle:false）：
			// 上一轮结束时 projection.fullyIdle 已为 true，本轮服务端所有非终态帧均不带 fullyIdle 字段，
			// 存在非 daemon 后台任务时绝不能因为残留的 fullyIdle=true 而提前结束回合。
			const turn2Promise = driver.sendPrompt("第二轮再跑后台命令", undefined, sink);
			await vi.waitFor(() => {
				expect(client.sendCascadeUserMessage).toHaveBeenCalledTimes(2);
			});
			emitUpdate!({
				update: {
					conversationId: "cas-bg-hold-1",
					status: "CASCADE_RUN_STATUS_RUNNING",
				},
			});
			emitUpdate!({
				update: {
					conversationId: "cas-bg-hold-1",
					status: "CASCADE_RUN_STATUS_IDLE",
					// 注意：故意省略 fullyIdle（proto3 JSON 对 false 的真实序列化格式）
					backgroundTasksUpdate: {
						totalLength: 1,
						indices: [0],
						backgroundTasks: [
							{
								taskSnapshot: { taskId: "cas-bg-hold-1/task-2", description: "typecheck", isDaemon: false },
								step: { status: "CORTEX_STEP_STATUS_RUNNING" },
							},
						],
					},
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 3,
							indices: [2],
							steps: [{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "第二轮转后台" } }],
						},
					},
				},
			});
			await Promise.resolve();
			expect(onTurnComplete).toHaveBeenCalledTimes(1);

			// 后台任务结束清空，等待唤醒收尾（同样省略 fullyIdle）
			emitUpdate!({
				update: {
					conversationId: "cas-bg-hold-1",
					status: "CASCADE_RUN_STATUS_IDLE",
					backgroundTasksUpdate: {},
				},
			});
			await Promise.resolve();
			expect(onTurnComplete).toHaveBeenCalledTimes(1);

			// 唤醒收尾并收到真正的 fullyIdle: true 才结束第二轮
			emitUpdate!({
				update: {
					conversationId: "cas-bg-hold-1",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 4,
							indices: [3],
							steps: [{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "第二轮完成" } }],
						},
					},
				},
			});
			emitUpdate!({
				update: {
					conversationId: "cas-bg-hold-1",
					status: "CASCADE_RUN_STATUS_IDLE",
					fullyIdle: true,
				},
			});
			await turn2Promise;
			expect(onTurnComplete).toHaveBeenCalledTimes(2);
			expect(texts).toEqual(["已转后台", "跑完了", "第二轮转后台", "第二轮完成"]);
		} finally {
			driver.dispose();
		}
	});

	it("fetchSessionTitle 无状态拉取 GetAllCascadeTrajectories.summary（dispose 后仍可用、失败打告警），且后台任务名优先取 toolSummary", async () => {
		let emitUpdate: ((env: AgyStateUpdateEnvelope) => void) | null = null;
		const unary = vi
			.fn()
			.mockResolvedValueOnce({
				trajectorySummaries: {
					"cas-title-1": { summary: "" },
					"cas-title-other": { summary: "历史老会话标题" },
				},
			})
			.mockResolvedValueOnce({
				trajectorySummaries: {
					"cas-title-1": { summary: "Server Universal 局部重构评估" },
					"cas-title-other": { summary: "历史老会话标题" },
				},
			})
			.mockRejectedValueOnce(new Error("rpc unavailable"));
		const client = {
			startCascade: vi.fn().mockResolvedValue("cas-title-1"),
			streamAgentState: vi.fn(
				(_cid: string, onUpdate: (env: AgyStateUpdateEnvelope) => void, opts?: { signal?: AbortSignal }) => {
					emitUpdate = onUpdate;
					return new Promise<void>((resolve) => {
						opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
					});
				},
			),
			sendCascadeUserMessage: vi.fn().mockResolvedValue(undefined),
			getModelConfigData: vi.fn().mockResolvedValue({ clientModelConfigs: [] }),
			unary,
		} as unknown as AgyConnectClient;

		const driver = new AgyNativeDriver("/tmp/proj", { client });
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		const bgUpdates: unknown[] = [];
		const sink: AgentEventSink = {
			onTextDelta: vi.fn(),
			onThinkingDelta: vi.fn(),
			onToolStart: vi.fn(),
			onToolEnd: vi.fn(),
			onBackgroundTasksUpdate: (tasks) => bgUpdates.push(tasks),
			onTurnComplete: vi.fn(),
			onError: vi.fn(),
		};

		try {
			const turnPromise = driver.sendPrompt("你好", undefined, sink);
			await vi.waitFor(() => {
				expect(client.sendCascadeUserMessage).toHaveBeenCalledTimes(1);
			});
			emitUpdate!({
				update: {
					conversationId: "cas-title-1",
					status: "CASCADE_RUN_STATUS_IDLE",
					fullyIdle: true,
					backgroundTasksUpdate: {
						totalLength: 1,
						indices: [0],
						backgroundTasks: [
							{
								taskSnapshot: {
									taskId: "cas-title-1/task-1",
									toolSummary: "Commit and build server",
									description: "set -e && git commit ... very long command line",
								},
								step: { status: "CORTEX_STEP_STATUS_RUNNING" },
							},
						],
					},
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 1,
							indices: [0],
							steps: [{ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", plannerResponse: { response: "ok" } }],
						},
					},
				},
			});
			await turnPromise;

			// 后台任务标题优先使用简短的 toolSummary，同时保留 description 作为命令展示
			expect(bgUpdates).toEqual([
				[
					{
						taskId: "cas-title-1/task-1",
						name: "Commit and build server",
						command: "set -e && git commit ... very long command line",
					},
				],
			]);
			// driver 本身不再自动发标题 RPC，打开老会话（attachExternalSession）同样不触发查询
			expect(unary).not.toHaveBeenCalled();
			driver.attachExternalSession("cas-title-other");
			expect(unary).not.toHaveBeenCalled();

			// 即使 driver 已被 dispose（后台轮次收尾场景），无状态 fetchSessionTitle 仍可通过共享 client 查出标题
			driver.dispose();
			await expect(driver.fetchSessionTitle("cas-title-1")).resolves.toBeNull();
			await expect(driver.fetchSessionTitle("cas-title-1")).resolves.toBe("Server Universal 局部重构评估");
			// 查询失败时不静默吞错：打印带 cascadeId 与错误信息的告警日志并返回 null
			await expect(driver.fetchSessionTitle("cas-title-1")).resolves.toBeNull();
			expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("cas-title-1"));
			expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("rpc unavailable"));
		} finally {
			warnSpy.mockRestore();
			driver.dispose();
		}
	});

	it("流式 generatorMetadatasUpdate 与 costSummary 直接驱动 onContextUsageUpdate 与 onTurnComplete", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-stream-cost", { client: mock.client });
		await driver.createSession();
		mock.sendCascadeUserMessage.mockImplementationOnce(async () => {
			const stream = mock.streams[mock.streams.length - 1];
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					fullyIdle: false,
					contextWindowUsage: { usedTokens: 160, maxTokens: 1000 },
					costSummary: {
						total: { estimatedCostUsd: 0.05 },
						turnCosts: { "1": { turn: { estimatedCostUsd: 0.04 }, subagent: { estimatedCostUsd: 0.01 } } },
					},
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 2,
							indices: [1],
							steps: [
								{
									type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
									plannerResponse: { response: "ok" },
								},
							],
						},
						generatorMetadatasUpdate: {
							indices: [0],
							generatorMetadatas: [
								{
									stepIndices: [1],
									chatModel: {
										model: "MODEL_X",
										usage: { inputTokens: "120", outputTokens: "30", cacheReadTokens: "40" },
									},
								},
							],
						},
					},
				}),
			);
			stream.onUpdate(envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
			return {};
		});
		const contextUpdates: Array<Record<string, unknown>> = [];
		const { sink, events } = createRecordingSink({
			onContextUsageUpdate: (u) => contextUpdates.push(u as unknown as Record<string, unknown>),
		});
		await driver.sendPrompt("hi", undefined, sink);
		expect(contextUpdates).toContainEqual(
			expect.objectContaining({
				lastRequestUsage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 0 },
				turnUsage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 0 },
				stepUsages: [{ label: "回复", inputTokens: 120, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 0 }],
				costUSD: 0.05,
			}),
		);
		const complete = events.find((e) => e.name === "onTurnComplete")?.args[0] as
			{ usage?: Record<string, unknown>; costUSD?: number; contextTokens?: number } | undefined;
		expect(complete?.usage).toEqual({
			inputTokens: 120,
			outputTokens: 30,
			cacheReadTokens: 40,
			cacheWriteTokens: 0,
			costUSD: 0.05,
		});
		expect(complete?.contextTokens).toBe(160);
		expect(complete?.costUSD).toBe(0.05);
	});

	it("多步轮次无 contextWindowUsage 时，onContextUsageUpdate 与 onTurnComplete 上报最新单步 contextTokens 而非多步累加 turnUsage", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-multistep-ctx", { client: mock.client });
		await driver.createSession();
		mock.sendCascadeUserMessage.mockImplementationOnce(async () => {
			const stream = mock.streams[mock.streams.length - 1];
			stream.onUpdate(
				envelope({
					conversationId: "cascade-new",
					status: "CASCADE_RUN_STATUS_RUNNING",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							totalLength: 3,
							indices: [1, 2],
							steps: [
								{
									type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
									plannerResponse: { toolCalls: [{ id: "tc-1", name: "read_file", argumentsJson: "{}" }] },
								},
								{
									type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
									plannerResponse: { response: "done" },
								},
							],
						},
						generatorMetadatasUpdate: {
							indices: [0, 1],
							generatorMetadatas: [
								{
									stepIndices: [1],
									chatModel: {
										model: "MODEL_X",
										usage: { inputTokens: "100", outputTokens: "20", cacheReadTokens: "1000" },
									},
								},
								{
									stepIndices: [2],
									chatModel: {
										model: "MODEL_X",
										usage: { inputTokens: "50", outputTokens: "30", cacheReadTokens: "1100" },
									},
								},
							],
						},
					},
				}),
			);
			stream.onUpdate(envelope({ conversationId: "cascade-new", status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true }));
			return {};
		});
		const contextUpdates: Array<Record<string, unknown>> = [];
		const { sink, events } = createRecordingSink({
			onContextUsageUpdate: (u) => contextUpdates.push(u as unknown as Record<string, unknown>),
		});
		await driver.sendPrompt("multi-step", undefined, sink);

		// 最新一步上下文为 50 + 1100 = 1150，绝非两步累加的 150 + 2100 = 2250
		expect(contextUpdates).toContainEqual(expect.objectContaining({ contextTokens: 1150 }));
		const complete = events.find((e) => e.name === "onTurnComplete")?.args[0] as
			{ usage?: Record<string, unknown>; contextTokens?: number } | undefined;
		expect(complete?.contextTokens).toBe(1150);
		expect(complete?.usage).toEqual({
			inputTokens: 150,
			outputTokens: 50,
			cacheReadTokens: 2100,
			cacheWriteTokens: 0,
		});
	});

	it("applyAgyNativeExternalSnapshot 支持原生 agy-* 子代理会话实时流刷新", () => {
		const subConv = {
			id: "agy-sub-1",
			driverSessionId: "cas-sub-1",
			isSubagent: true,
			subagentParentId: "agy-root-1",
			title: "Researcher",
			cwd: "/tmp/proj",
			messages: [],
			agySyncedStep: -1,
			createdAt: 1,
			updatedAt: 1,
		} as unknown as UniversalConversation;
		const flushSnapshot = vi.fn();
		const host = {
			disposed: false,
			conversations: new Map([[subConv.id, subConv]]),
			agyRollbackSyncSuppressed: new Set<string>(),
			activeConvId: subConv.id,
			currentModel: "agy/default",
			store: { loadConversation: vi.fn(), queueWrite: vi.fn() },
			isConvStreaming: () => false,
			flushSnapshot,
			refreshSessions: vi.fn().mockResolvedValue(undefined),
			hasAgyMessagesChanged: (a: unknown[], b: unknown[]) => JSON.stringify(a) !== JSON.stringify(b),
			reconcileAgyStatsFromMessages: () => false,
		} as unknown as AgyWakeupHost;

		const updated = applyAgyNativeExternalSnapshot(host, "cas-sub-1", {
			conversationId: "cas-sub-1",
			status: "CASCADE_RUN_STATUS_RUNNING",
			isWorking: true,
			fullyIdle: false,
			hasCompleteBaseline: true,
			maxStepIndex: 0,
			messages: [
				{
					id: "agy-live-a-0",
					role: "assistant",
					content: [{ type: "text", text: "子代理实时输出中..." }],
					timestamp: 100,
				},
			],
		});
		expect(updated).toBe(true);
		expect(subConv.externalWorking).toBe(true);
		expect(subConv.messages).toHaveLength(1);
		expect(flushSnapshot).toHaveBeenCalledWith(true);
	});

	it("applyAgyNativeExternalSnapshot 仅元数据同步（水位/模型/投影字段差异）时不修改 updatedAt，新增消息时取真实消息时间", () => {
		const originalUpdatedAt = 1_700_000_000_000;
		const nextMsgTs = 1_700_000_060_000;
		const mirrorConv = {
			id: "agy-meta-only-1",
			driverSessionId: "cas-meta-only-1",
			title: "Old mirror",
			cwd: "/tmp/proj",
			lastModel: "agy/old-model",
			messages: [
				{
					id: "agy-live-a-0",
					role: "assistant",
					content: [{ type: "text", text: "历史回复" }],
					timestamp: originalUpdatedAt,
					durationMs: 1200,
				},
			],
			agySyncedStep: -1,
			createdAt: originalUpdatedAt - 10_000,
			updatedAt: originalUpdatedAt,
		} as unknown as UniversalConversation;
		const refreshSessions = vi.fn().mockResolvedValue(undefined);
		const host = {
			disposed: false,
			conversations: new Map([[mirrorConv.id, mirrorConv]]),
			agyRollbackSyncSuppressed: new Set<string>(),
			activeConvId: mirrorConv.id,
			currentModel: "agy/default",
			store: { loadConversation: vi.fn(), queueWrite: vi.fn() },
			isConvStreaming: () => false,
			flushSnapshot: vi.fn(),
			refreshSessions,
			hasAgyMessagesChanged: (a: unknown[], b: unknown[]) => JSON.stringify(a) !== JSON.stringify(b),
			reconcileAgyStatsFromMessages: () => false,
		} as unknown as AgyWakeupHost;

		// 1) 基线同步仅带来 durationMs 投影差异、agySyncedStep 初始化与 lastModel 变化 -> 不应刷新 updatedAt
		const metaUpdated = applyAgyNativeExternalSnapshot(host, "cas-meta-only-1", {
			conversationId: "cas-meta-only-1",
			status: "CASCADE_RUN_STATUS_IDLE",
			isWorking: false,
			fullyIdle: true,
			hasCompleteBaseline: true,
			maxStepIndex: 0,
			lastModel: "agy/new-model",
			messages: [
				{
					id: "agy-live-a-0",
					role: "assistant",
					content: [{ type: "text", text: "历史回复" }],
					timestamp: originalUpdatedAt,
					durationMs: 1250,
				},
			],
		});
		expect(metaUpdated).toBe(true);
		expect(mirrorConv.updatedAt).toBe(originalUpdatedAt);
		expect(mirrorConv.agySyncedStep).toBe(0);
		expect(mirrorConv.lastModel).toBe("agy/new-model");

		// 2) 真正新增消息时，updatedAt 应取消息真实 timestamp 而非 Date.now()
		const msgAdded = applyAgyNativeExternalSnapshot(host, "cas-meta-only-1", {
			conversationId: "cas-meta-only-1",
			status: "CASCADE_RUN_STATUS_IDLE",
			isWorking: false,
			fullyIdle: true,
			hasCompleteBaseline: true,
			maxStepIndex: 1,
			lastModel: "agy/new-model",
			messages: [
				{
					id: "agy-live-a-0",
					role: "assistant",
					content: [{ type: "text", text: "历史回复" }],
					timestamp: originalUpdatedAt,
					durationMs: 1250,
				},
				{
					id: "agy-live-a-1",
					role: "assistant",
					content: [{ type: "text", text: "新增回复" }],
					timestamp: nextMsgTs,
				},
			],
		});
		expect(msgAdded).toBe(true);
		expect(mirrorConv.updatedAt).toBe(nextMsgTs);
		expect(refreshSessions).toHaveBeenCalledTimes(2);
	});

	it("活跃轮次遭遇可恢复断流（terminated）时自动指数退避重连，保持回合活跃直至终态完成", async () => {
		vi.useFakeTimers();
		try {
			let callCount = 0;
			let rejectFirst!: (err: unknown) => void;
			let emitSecond!: (env: AgyStateUpdateEnvelope) => void;
			let sentClientMessageId = "";
			const streamAgentState = vi.fn(
				(
					_cascadeId: string,
					onUpdate: (env: AgyStateUpdateEnvelope) => void,
					_opts?: { signal?: AbortSignal; autoStart?: boolean },
				) => {
					callCount += 1;
					if (callCount === 1) {
						return new Promise<void>((_resolve, reject) => {
							rejectFirst = reject;
							onUpdate(
								envelope({
									conversationId: "cas-reconnect-turn-1",
									status: "CASCADE_RUN_STATUS_RUNNING",
									mainTrajectoryUpdate: {
										stepsUpdate: {
											indices: [0],
											totalLength: 1,
											steps: [
												{
													type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
													plannerResponse: { response: "前半段" },
												},
											],
										},
									},
								}),
							);
						});
					}
					emitSecond = onUpdate;
					return new Promise<void>(() => {});
				},
			);
			const client = {
				startCascade: vi.fn().mockResolvedValue("cas-reconnect-turn-1"),
				sendCascadeUserMessage: vi.fn(async (req: Record<string, unknown>) => {
					sentClientMessageId = String(req.clientMessageId ?? "");
					// 模拟运行中途底层 fetch/undici 抛出 TypeError: terminated
					queueMicrotask(() => rejectFirst(new TypeError("terminated")));
					return {};
				}),
				cancelInvocation: vi.fn().mockResolvedValue(undefined),
				streamAgentState,
				getModelConfigData: vi.fn().mockResolvedValue({ clientModelConfigs: [] }),
			} as unknown as AgyConnectClient;

			const driver = new AgyNativeDriver("/tmp/proj", { client });
			const { sink, events } = createRecordingSink();
			const promptPromise = driver.sendPrompt("测试重连续接", undefined, sink);

			// 等待首次断流与重连定时器（500ms）触发
			await vi.advanceTimersByTimeAsync(600);
			expect(streamAgentState).toHaveBeenCalledTimes(2);
			expect(events.some((e) => e.name === "onError")).toBe(false);
			expect(events.some((e) => e.name === "onTurnComplete")).toBe(false);

			// 模拟重连后服务端推送完整基线 + 终态 IDLE/fullyIdle（验证未回传 clientMessageId 时仍能收尾）
			emitSecond(
				envelope({
					conversationId: "cas-reconnect-turn-1",
					status: "CASCADE_RUN_STATUS_IDLE",
					fullyIdle: true,
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [0, 1],
							totalLength: 2,
							steps: [
								{
									type: "CORTEX_STEP_TYPE_USER_INPUT",
									userInput: { items: [{ text: "测试重连续接" }], clientMessageId: sentClientMessageId },
								},
								{
									type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
									plannerResponse: { response: "前半段+后半段" },
								},
							],
						},
					},
				}),
			);

			await promptPromise;
			expect(events.some((e) => e.name === "onError")).toBe(false);
			expect(events.some((e) => e.name === "onTurnComplete")).toBe(true);
			driver.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("活跃轮次可恢复断流重连耗尽后报 onError 收尾", async () => {
		vi.useFakeTimers();
		try {
			let callCount = 0;
			let rejectFirst!: (err: unknown) => void;
			const streamAgentState = vi.fn(() => {
				callCount += 1;
				if (callCount === 1) {
					return new Promise<void>((_resolve, reject) => {
						rejectFirst = reject;
					});
				}
				return Promise.reject(new TypeError("terminated"));
			});
			const client = {
				startCascade: vi.fn().mockResolvedValue("cas-reconnect-exhaust-1"),
				sendCascadeUserMessage: vi.fn(async () => {
					queueMicrotask(() => rejectFirst(new TypeError("terminated")));
					return {};
				}),
				cancelInvocation: vi.fn().mockResolvedValue(undefined),
				streamAgentState,
				getModelConfigData: vi.fn().mockResolvedValue({ clientModelConfigs: [] }),
			} as unknown as AgyConnectClient;

			const driver = new AgyNativeDriver("/tmp/proj", { client });
			const { sink, events } = createRecordingSink();
			const promptPromise = driver.sendPrompt("测试重连耗尽", undefined, sink);

			for (let i = 0; i < 15; i++) {
				await vi.runOnlyPendingTimersAsync();
			}
			await promptPromise;
			expect(streamAgentState).toHaveBeenCalledTimes(11);
			expect(events.some((e) => e.name === "onTurnComplete")).toBe(false);
			const errEv = events.find((e) => e.name === "onError");
			expect(String(errEv?.args?.[0])).toContain("terminated");
			driver.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("活跃轮次遭遇不可恢复的 ConnectRPC 业务错误时立即报 onError 不重试", async () => {
		let rejectFirst!: (err: unknown) => void;
		const streamAgentState = vi.fn(
			() =>
				new Promise<void>((_resolve, reject) => {
					rejectFirst = reject;
				}),
		);
		const client = {
			startCascade: vi.fn().mockResolvedValue("cas-non-recoverable-1"),
			sendCascadeUserMessage: vi.fn(async () => {
				queueMicrotask(() =>
					rejectFirst(new AgyConnectError("StreamAgentStateUpdates", "forbidden", { code: "permission_denied" })),
				);
				return {};
			}),
			cancelInvocation: vi.fn().mockResolvedValue(undefined),
			streamAgentState,
			getModelConfigData: vi.fn().mockResolvedValue({ clientModelConfigs: [] }),
		} as unknown as AgyConnectClient;

		const driver = new AgyNativeDriver("/tmp/proj", { client });
		const { sink, events } = createRecordingSink();
		await driver.sendPrompt("测试不可恢复错误", undefined, sink);
		expect(streamAgentState).toHaveBeenCalledTimes(1);
		expect(events.some((e) => e.name === "onTurnComplete")).toBe(false);
		expect(String(events.find((e) => e.name === "onError")?.args?.[0])).toContain("forbidden");
		driver.dispose();
	});

	it("非活跃长驻流空闲超 30 分钟自动退订并回收投影，活跃会话续期不误关且 detach 按活跃态回收投影", async () => {
		vi.useFakeTimers();
		try {
			const signals = new Map<string, AbortSignal>();
			const handlers = new Map<string, (env: Record<string, unknown>) => void>();
			const streamAgentState = vi.fn(
				(cascadeId: string, onFrame: (env: Record<string, unknown>) => void, opts?: { signal?: AbortSignal }) =>
					new Promise<void>((resolve) => {
						if (opts?.signal) signals.set(cascadeId, opts.signal);
						handlers.set(cascadeId, onFrame);
						opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
					}),
			);
			const client = {
				streamAgentState,
				getModelConfigData: vi.fn().mockResolvedValue({ clientModelConfigs: [] }),
			} as unknown as AgyConnectClient;

			const driver = new AgyNativeDriver("/tmp/proj", { client });
			await driver.resumeSession("cas-active-1");
			driver.attachExternalSession("cas-idle-1");
			driver.attachExternalSession("cas-active-1");

			// 各自推送一条带 step 的帧，建立投影水位
			const stepFrame = (cid: string) => ({
				update: {
					cascadeId: cid,
					status: "CASCADE_RUN_STATUS_IDLE",
					mainTrajectoryUpdate: {
						stepsUpdate: {
							indices: [0],
							steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "hi" }] } }],
							totalLength: 1,
						},
					},
				},
			});
			handlers.get("cas-idle-1")?.(stepFrame("cas-idle-1"));
			handlers.get("cas-active-1")?.(stepFrame("cas-active-1"));

			expect(driver.hasActiveSessionStream("cas-idle-1")).toBe(true);
			expect(driver.getProjectionMaxStepIndex("cas-idle-1")).toBe(0);
			expect(driver.hasActiveSessionStream("cas-active-1")).toBe(true);
			expect(driver.getProjectionMaxStepIndex("cas-active-1")).toBe(0);

			// 推进 30 分钟 + 1 秒：非活跃流自动退订并回收投影，活跃会话自动续期保持在线与投影
			await vi.advanceTimersByTimeAsync(30 * 60 * 1000 + 1000);
			expect(signals.get("cas-idle-1")?.aborted).toBe(true);
			expect(driver.hasActiveSessionStream("cas-idle-1")).toBe(false);
			expect(driver.getProjectionMaxStepIndex("cas-idle-1")).toBe(-1);

			expect(signals.get("cas-active-1")?.aborted).toBe(false);
			expect(driver.hasActiveSessionStream("cas-active-1")).toBe(true);
			expect(driver.getProjectionMaxStepIndex("cas-active-1")).toBe(0);

			// 活跃会话 detach 时保留投影；切走活跃会话再 detach 后回收投影
			driver.detachExternalSession("cas-active-1");
			expect(driver.getProjectionMaxStepIndex("cas-active-1")).toBe(0);
			await driver.resumeSession("cas-other-1");
			driver.detachExternalSession("cas-active-1");
			expect(driver.getProjectionMaxStepIndex("cas-active-1")).toBe(-1);

			driver.dispose();
		} finally {
			vi.useRealTimers();
		}
	});
});
