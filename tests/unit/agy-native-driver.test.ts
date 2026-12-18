import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { PromptAttachment } from "../../server/protocol.js";
import type { AgyConnectClient, AgyStateUpdateEnvelope } from "../../server/universal/agy-connect-client.js";
import type { AgentEventSink, DriverModelInfo } from "../../server/universal/driver-base.js";
import { AgyNativeDriver } from "../../server/universal/drivers/agy-native.js";
import { AGY_DEFAULT_MODELS } from "../../server/universal/drivers/agy.js";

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
	const revertToStep = vi.fn(async (_cascadeId: string, _stepIndex: number) => ({}));
	const deleteTrajectory = vi.fn(async (_cascadeId: string) => {});
	const getModelConfigData = vi.fn(async (_options?: { forceRefresh?: boolean; autoStart?: boolean }) => ({}));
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
		revertToStep,
		deleteTrajectory,
		getModelConfigData,
		streamAgentState,
	} as unknown as AgyConnectClient;

	return {
		client,
		streams,
		startCascade,
		sendCascadeUserMessage,
		cancelInvocation,
		cancelSteps,
		handleUserInteraction,
		revertToStep,
		deleteTrajectory,
		getModelConfigData,
		streamAgentState,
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
		// 回合结束后流订阅被主动中止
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
		mock.streams[0].onUpdate(
			envelope({
				conversationId: "cascade-steer",
				status: "CASCADE_RUN_STATUS_RUNNING",
				stepsUpdate: {
					indices: [0],
					steps: [{ type: "CORTEX_STEP_TYPE_USER_INPUT", userInput: { items: [{ text: "主任务" }] } }],
				},
			}),
		);
		await Promise.resolve();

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
		expect(userChunks).toEqual(["插队消息"]);

		mock.sendCascadeUserMessage.mockRejectedValueOnce(new Error("server unreachable"));
		const failRes = await driver.steerTurn("cascade-steer", "再插一条");
		expect(failRes.ok).toBe(false);
		expect(failRes.reason).toContain("server unreachable");

		await driver.abort();
		await turnPromise;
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

		// 回合进行中应答映射到 handleUserInteraction
		const okApproval = await driver.respondApproval(approvalRequests[0].requestId, "approve");
		expect(okApproval).toBe(true);
		expect(mock.handleUserInteraction).toHaveBeenCalledWith(
			"cascade-interact",
			expect.objectContaining({
				type: "approval",
				requestId: approvalRequests[0].requestId,
				decision: "approve",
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
				type: "question",
				requestId: questionRequests[0].requestId,
				answers: [{ id: "q1", selected: ["A"] }],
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
				cascadeConfig: {
					plannerConfig: {
						requestedModel: { model: "MODEL_PLACEHOLDER_M403" },
					},
				},
			}),
		);
		// 2) onTurnComplete 回传可读 slug 而非 MODEL_PLACEHOLDER_M403
		const doneEvent = events.find((e) => e.name === "onTurnComplete");
		expect(doneEvent?.args?.[0]).toMatchObject({ model: "claude-sonnet-5-5-low" });

		// 3) 未知旧别名仍安全回退服务端默认模型 MODEL_PLACEHOLDER_M533
		await driver.setModel("agy/unknown-legacy-model");
		expect(driver.getSelectedModelOrAlias()).toEqual({ model: "MODEL_PLACEHOLDER_M533" });
	});

	it("maxInlineImageBytes 为 0（强制图片落盘）、中途断流报 onError、hook_event 转发 onHookEvent", async () => {
		const mock = createMockClient();
		const driver = new AgyNativeDriver("/tmp/agy-native-project", { client: mock.client });
		expect(driver.maxInlineImageBytes).toBe(0);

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
});
