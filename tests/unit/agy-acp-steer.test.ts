import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyAcpDriver } from "../../server/universal/index.js";

type Deferred<T> = {
	promise: Promise<T>;
	resolve: (val: T) => void;
	reject: (err: Error) => void;
};

function createDeferred<T>(): Deferred<T> {
	let resolve!: (val: T) => void;
	let reject!: (err: Error) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

type DriverInternals = {
	activeProcess: unknown;
	activeTurns: Map<string, Record<string, unknown>>;
	nextRpcId: number;
	turnSeq: number;
	sendRpc: (proc: unknown, method: string, params: unknown, timeoutMs?: number) => Promise<unknown>;
	bindPromptRpc: (
		turn: Record<string, unknown>,
		promptRpcId: number,
		rpcPromise: Promise<unknown>,
		isEarlyRejected?: () => boolean,
	) => void;
	dispatchSessionUpdate: (update: Record<string, unknown>, turn: Record<string, unknown>) => void;
};

function setupActiveTurn(driver: AgyAcpDriver, sid = "sid-steer-1") {
	const d = driver as unknown as DriverInternals;
	const proc = { pid: 99999, exitCode: null, stdin: { destroyed: false, write: vi.fn() } };
	d.activeProcess = proc;
	d.turnSeq = 1;
	d.nextRpcId = 10;

	const onUserMessageChunk = vi.fn();
	const onTurnComplete = vi.fn();
	const onError = vi.fn();
	const resolveTurn = vi.fn();
	const turn: Record<string, unknown> = {
		seq: 1,
		sessionId: sid,
		model: "gemini-4-hydrogen-medium",
		sink: {
			onThinkingDelta: vi.fn(),
			onTextDelta: vi.fn(),
			onToolStart: vi.fn(),
			onToolEnd: vi.fn(),
			onUserMessageChunk,
			onTurnComplete,
			onError,
		},
		aborted: false,
		completed: false,
		hadText: false,
		inTextBlock: false,
		segmentHasOutput: true,
		contextTokens: 0,
		contextWindow: 0,
		promptRpcId: 9,
		seenToolStarts: new Set<string>(),
		seenToolEnds: new Set<string>(),
		pendingToolOutputs: new Map<string, string>(),
		resolve: resolveTurn,
	};
	d.activeTurns.set(sid, turn);

	const rpc1 = createDeferred<Record<string, unknown>>();
	d.bindPromptRpc(turn, 9, rpc1.promise);

	return { d, proc, sid, turn, rpc1, onUserMessageChunk, onTurnComplete, onError, resolveTurn };
}

describe("AgyAcpDriver.steerTurn (官方 ACP 并发 session/prompt)", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("发送并发 session/prompt 后旧 RPC 提前返回不结束 turn，新 RPC 完成时合并用量并去重 user_message_chunk", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1, onUserMessageChunk, onTurnComplete, onError, resolveTurn } = setupActiveTurn(driver);

		const rpc2 = createDeferred<Record<string, unknown>>();
		const sendRpcSpy = vi.spyOn(d, "sendRpc").mockImplementation((_proc, method, params) => {
			expect(method).toBe("session/prompt");
			expect(params).toEqual({
				sessionId: sid,
				prompt: [{ type: "text", text: "补充一个条件" }],
			});
			d.nextRpcId += 1;
			return rpc2.promise;
		});

		const steerPromise = driver.steerTurn(sid, "补充一个条件");
		// 模拟 agy acp 1.5.27 接管 steer 后立即返回旧的 session/prompt
		rpc1.resolve({
			stopReason: "end_turn",
			usage: { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 800, totalTokens: 1050 },
		});

		const res = await steerPromise;
		expect(res).toEqual({ ok: true });
		expect(sendRpcSpy).toHaveBeenCalledTimes(1);
		expect(turn.promptRpcId).toBe(10);
		expect(onUserMessageChunk).toHaveBeenCalledTimes(1);
		expect(onUserMessageChunk).toHaveBeenCalledWith("补充一个条件");
		expect(onTurnComplete).not.toHaveBeenCalled();
		expect(resolveTurn).not.toHaveBeenCalled();

		// 若引擎随后又回推相同内容的 user_message_chunk，应去重忽略
		d.dispatchSessionUpdate(
			{
				sessionUpdate: "user_message_chunk",
				content: { text: "补充一个条件" },
			},
			turn,
		);
		expect(onUserMessageChunk).toHaveBeenCalledTimes(1);

		// 新 session/prompt 最终完成，触发唯一一次 onTurnComplete 且合并前段用量
		rpc2.resolve({
			stopReason: "end_turn",
			usage: { inputTokens: 300, outputTokens: 80, cachedReadTokens: 1000, totalTokens: 1380 },
		});
		await Promise.resolve();
		await Promise.resolve();

		expect(onError).not.toHaveBeenCalled();
		expect(onTurnComplete).toHaveBeenCalledTimes(1);
		expect(onTurnComplete).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: sid,
				model: "gemini-4-hydrogen-medium",
				stopReason: "end_turn",
				usage: { inputTokens: 1300, outputTokens: 130, cacheReadTokens: 1800 },
			}),
		);
		expect(resolveTurn).toHaveBeenCalledTimes(1);
	});

	it("支持连续两次并发 steer，仅最后一次 session/prompt 结束时收尾", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1, onUserMessageChunk, onTurnComplete, resolveTurn } = setupActiveTurn(driver);

		const rpc2 = createDeferred<Record<string, unknown>>();
		const rpc3 = createDeferred<Record<string, unknown>>();
		let callCount = 0;
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			callCount += 1;
			d.nextRpcId += 1;
			return callCount === 1 ? rpc2.promise : rpc3.promise;
		});

		const s1 = driver.steerTurn(sid, "第一次插话");
		rpc1.resolve({ stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 0 } });
		expect(await s1).toEqual({ ok: true });
		expect(turn.promptRpcId).toBe(10);

		turn.segmentHasOutput = true;
		const s2 = driver.steerTurn(sid, "第二次插话");
		rpc2.resolve({ stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 20, cachedReadTokens: 100 } });
		expect(await s2).toEqual({ ok: true });
		expect(turn.promptRpcId).toBe(11);
		expect(onUserMessageChunk).toHaveBeenCalledTimes(2);
		expect(onTurnComplete).not.toHaveBeenCalled();

		rpc3.resolve({ stopReason: "end_turn", usage: { inputTokens: 300, outputTokens: 30, cachedReadTokens: 200 } });
		await Promise.resolve();
		await Promise.resolve();

		expect(onTurnComplete).toHaveBeenCalledTimes(1);
		expect(onTurnComplete).toHaveBeenCalledWith(
			expect.objectContaining({
				usage: { inputTokens: 600, outputTokens: 60, cacheReadTokens: 300 },
			}),
		);
		expect(resolveTurn).toHaveBeenCalledTimes(1);
	});

	it("旧 RPC 返回时尚无输出时延后落位，待旧正文吐完、新轮开始思考前再插入用户气泡", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1 } = setupActiveTurn(driver);
		turn.segmentHasOutput = false;

		const events: string[] = [];
		const sink = turn.sink as {
			onThinkingDelta: (t: string) => void;
			onTextDelta: (t: string) => void;
			onUserMessageChunk: (t: string) => void;
		};
		sink.onThinkingDelta = (t: string) => events.push(`thinking:${t}`);
		sink.onTextDelta = (t: string) => events.push(`text:${t}`);
		sink.onUserMessageChunk = (t: string) => events.push(`user:${t}`);

		const rpc2 = createDeferred<Record<string, unknown>>();
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			return rpc2.promise;
		});

		const steerPromise = driver.steerTurn(sid, "记到规则里面");
		// 旧 RPC 立即返回，但此时上一轮尚未输出任何内容：不应提前把插话插到旧回复前面
		rpc1.resolve({ stopReason: "end_turn" });
		expect(await steerPromise).toEqual({ ok: true });
		expect(events).toEqual([]);

		// 上一轮迟到的思考与正文到达
		d.dispatchSessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { text: "旧思考" } }, turn);
		d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "旧回复正文" } }, turn);
		// 新一轮开始思考：应先落位插话用户气泡，再投递新思考与新正文
		d.dispatchSessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { text: "新思考" } }, turn);
		d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "新回复正文" } }, turn);

		expect(events).toEqual([
			"thinking:旧思考",
			"text:旧回复正文",
			"user:记到规则里面",
			"thinking:新思考",
			"text:新回复正文",
		]);

		rpc2.resolve({ stopReason: "end_turn" });
		await Promise.resolve();
		await Promise.resolve();
		// 收尾时不再重复插入
		expect(events.filter((e) => e.startsWith("user:"))).toEqual(["user:记到规则里面"]);
	});

	it("并发 session/prompt 在确认窗内被拒绝时回滚 promptRpcId 并返回失败，不破坏原轮次", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1, onUserMessageChunk, onTurnComplete, onError, resolveTurn } = setupActiveTurn(driver);

		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			return Promise.reject(new Error("concurrent prompt not supported"));
		});

		const res = await driver.steerTurn(sid, "尝试插话");
		expect(res.ok).toBe(false);
		expect(res.reason).toContain("concurrent prompt not supported");
		expect(turn.promptRpcId).toBe(9);
		expect(onUserMessageChunk).not.toHaveBeenCalled();
		expect(onError).not.toHaveBeenCalled();
		expect(onTurnComplete).not.toHaveBeenCalled();

		// 原轮次后续正常完成
		rpc1.resolve({ stopReason: "end_turn", usage: { inputTokens: 500, outputTokens: 40, cachedReadTokens: 400 } });
		await Promise.resolve();
		await Promise.resolve();

		expect(onTurnComplete).toHaveBeenCalledTimes(1);
		expect(resolveTurn).toHaveBeenCalledTimes(1);
	});

	it("并发 session/prompt 在 150ms 后迟到拒绝时只撤销本次 steer 并回滚 promptRpcId，不杀整轮且不补发悬空气泡", async () => {
		vi.useFakeTimers();
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1, onUserMessageChunk, onTurnComplete, onError, resolveTurn } = setupActiveTurn(driver);

		const rpc2 = createDeferred<Record<string, unknown>>();
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			return rpc2.promise;
		});

		const steerPromise = driver.steerTurn(sid, "迟到被拒的插话");
		// 超过 150ms 确认窗，settled 置为 true
		await vi.advanceTimersByTimeAsync(200);
		expect(await steerPromise).toEqual({ ok: true });
		expect(turn.promptRpcId).toBe(10);

		// 旧 RPC 尚未返回时，新 RPC 迟到报错：应仅撤销本次 steer，不调用 onError 杀整轮
		rpc2.reject(new Error("late concurrent prompt rejected"));
		await Promise.resolve();
		await Promise.resolve();

		expect(turn.promptRpcId).toBe(9);
		expect(onError).not.toHaveBeenCalled();
		expect(onUserMessageChunk).not.toHaveBeenCalled();
		expect(onTurnComplete).not.toHaveBeenCalled();

		// 旧 RPC 后续正常完成，不补发悬空 user 气泡，正常收尾
		rpc1.resolve({ stopReason: "end_turn", usage: { inputTokens: 400, outputTokens: 30, cachedReadTokens: 200 } });
		await Promise.resolve();
		await Promise.resolve();

		expect(onUserMessageChunk).not.toHaveBeenCalled();
		expect(onError).not.toHaveBeenCalled();
		expect(onTurnComplete).toHaveBeenCalledTimes(1);
		expect(resolveTurn).toHaveBeenCalledTimes(1);
	});

	it("旧 RPC 返回时尚无输出、旧正文吐完后新轮以 tool_call 开场时，在工具调用前落位插话气泡", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1 } = setupActiveTurn(driver);
		turn.segmentHasOutput = false;

		const events: string[] = [];
		const sink = turn.sink as {
			onTextDelta: (t: string) => void;
			onToolStart: (id: string, name: string) => void;
			onUserMessageChunk: (t: string) => void;
		};
		sink.onTextDelta = (t: string) => events.push(`text:${t}`);
		sink.onToolStart = (_id: string, name: string) => events.push(`tool:${name}`);
		sink.onUserMessageChunk = (t: string) => events.push(`user:${t}`);

		const rpc2 = createDeferred<Record<string, unknown>>();
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			return rpc2.promise;
		});

		const steerPromise = driver.steerTurn(sid, "先查一下日志");
		rpc1.resolve({ stopReason: "end_turn" });
		expect(await steerPromise).toEqual({ ok: true });

		d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "旧回复正文" } }, turn);
		d.dispatchSessionUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "run_command" }, turn);

		expect(events).toEqual(["text:旧回复正文", "user:先查一下日志", "tool:run_command"]);

		rpc2.resolve({ stopReason: "end_turn" });
		await Promise.resolve();
		await Promise.resolve();
		expect(events.filter((e) => e.startsWith("user:"))).toEqual(["user:先查一下日志"]);
	});

	it("旧回复正在流式输出正文中途旧 RPC 提前返回时，延后至旧正文吐完、新轮 tool_call 前落位，不劈开旧正文", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1 } = setupActiveTurn(driver);
		turn.segmentHasOutput = false;

		const events: string[] = [];
		const sink = turn.sink as {
			onTextDelta: (t: string) => void;
			onToolStart: (id: string, name: string) => void;
			onUserMessageChunk: (t: string) => void;
		};
		sink.onTextDelta = (t: string) => events.push(`text:${t}`);
		sink.onToolStart = (_id: string, name: string) => events.push(`tool:${name}`);
		sink.onUserMessageChunk = (t: string) => events.push(`user:${t}`);

		const rpc2 = createDeferred<Record<string, unknown>>();
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			return rpc2.promise;
		});

		// 旧回复已经开始流式吐出前半段正文（此时 segmentHasOutput=true 且 inTextBlock=true）
		d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "前半段 commitFiles" } }, turn);

		const steerPromise = driver.steerTurn(sid, "这里打开后没有关闭按钮");
		// Antigravity ACP Lease.Steer 接管后立刻 resolve 旧 RPC，但旧正文尚未吐完
		rpc1.resolve({ stopReason: "end_turn" });
		expect(await steerPromise).toEqual({ ok: true });
		// 旧正文仍在流式中，此时不能提前插入 user 气泡把回复劈开
		expect(events).toEqual(["text:前半段 commitFiles"]);

		// 旧回复继续吐完后半段正文
		d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "Loading 后半段" } }, turn);
		// 新轮以 tool_call 开场：此时在 tool_call 之前落位插话气泡
		d.dispatchSessionUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-new-1", title: "read_file" }, turn);

		expect(events).toEqual([
			"text:前半段 commitFiles",
			"text:Loading 后半段",
			"user:这里打开后没有关闭按钮",
			"tool:read_file",
		]);

		rpc2.resolve({ stopReason: "end_turn" });
		await Promise.resolve();
		await Promise.resolve();
		expect(events.filter((e) => e.startsWith("user:"))).toEqual(["user:这里打开后没有关闭按钮"]);
	});

	it("旧回复正在流式输出正文中途旧 RPC 提前返回、新轮以思考开场时，同样不劈开旧正文", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1 } = setupActiveTurn(driver);
		turn.segmentHasOutput = false;

		const events: string[] = [];
		const sink = turn.sink as {
			onThinkingDelta: (t: string) => void;
			onTextDelta: (t: string) => void;
			onUserMessageChunk: (t: string) => void;
		};
		sink.onThinkingDelta = (t: string) => events.push(`thinking:${t}`);
		sink.onTextDelta = (t: string) => events.push(`text:${t}`);
		sink.onUserMessageChunk = (t: string) => events.push(`user:${t}`);

		const rpc2 = createDeferred<Record<string, unknown>>();
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			return rpc2.promise;
		});

		d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "表格前半段" } }, turn);
		const steerPromise = driver.steerTurn(sid, "顺便看下另一个问题");
		rpc1.resolve({ stopReason: "end_turn" });
		expect(await steerPromise).toEqual({ ok: true });

		d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "表格后半段" } }, turn);
		d.dispatchSessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { text: "新轮思考" } }, turn);
		d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "新轮正文" } }, turn);

		expect(events).toEqual([
			"text:表格前半段",
			"text:表格后半段",
			"user:顺便看下另一个问题",
			"thinking:新轮思考",
			"text:新轮正文",
		]);

		rpc2.resolve({ stopReason: "end_turn" });
		await Promise.resolve();
		await Promise.resolve();
		expect(events.filter((e) => e.startsWith("user:"))).toEqual(["user:顺便看下另一个问题"]);
	});

	it("无活跃轮次或空消息时直接返回失败", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		expect((await driver.steerTurn("nonexistent", "hello")).ok).toBe(false);

		const { sid } = setupActiveTurn(driver);
		expect((await driver.steerTurn(sid, "   ")).ok).toBe(false);
	});

	it("纯图片插话（无文本）在接管成功后触发 [图片] 占位回流以即时消费前端插队气泡", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, rpc1, onUserMessageChunk } = setupActiveTurn(driver);

		const rpc2 = createDeferred<Record<string, unknown>>();
		const sendRpcSpy = vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			queueMicrotask(() => rpc1.resolve({ stopReason: "end_turn" }));
			return rpc2.promise;
		});

		const res = await driver.steerTurn(sid, "", [
			{
				name: "test.png",
				path: "test.png",
				mimeType: "image/png",
				imageData: "data:image/png;base64,iVBORw0KGgo=",
			},
		]);

		expect(res).toEqual({ ok: true });
		expect(onUserMessageChunk).toHaveBeenCalledTimes(1);
		expect(onUserMessageChunk).toHaveBeenCalledWith("[图片]");
		const [, method, rawParams] = sendRpcSpy.mock.calls[0];
		const params = rawParams as Record<string, unknown>;
		expect(method).toBe("session/prompt");
		expect((params.prompt as Array<{ type: string }>).some((b) => b.type === "image")).toBe(true);

		rpc2.resolve({ stopReason: "end_turn" });
		await Promise.resolve();
	});
});

describe("AgyAcpDriver 官方 ACP compactSession 与 systemPrompt.append", () => {
	it("compactSession 通过原 ACP 连接发送 /compact 并提取摘要与 token 变化，且不重启常驻进程", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const d = driver as unknown as {
			activeSessionId: string | null;
			activeProcess: Record<string, unknown> | null;
			activeTurns: Map<string, Record<string, unknown>>;
			lastContextTokens: number;
			ensureAcpReady: () => Promise<Record<string, unknown>>;
			prepareSession: (
				proc: Record<string, unknown>,
				sink: unknown,
			) => Promise<{ sid: string; proc: Record<string, unknown> }>;
			sendRpc: (
				proc: unknown,
				method: string,
				params: Record<string, unknown>,
				timeoutMs?: number,
			) => Promise<Record<string, unknown>>;
			dispatchSessionUpdate: (update: Record<string, unknown>, turn: Record<string, unknown>) => void;
		};

		// 空白会话直接返回失败
		expect((await driver.compactSession()).ok).toBe(false);

		const fakeProc = { exitCode: null, killed: false, pid: 43210 };
		d.activeSessionId = "sid-compact-1";
		d.activeProcess = fakeProc;
		d.lastContextTokens = 48000;

		vi.spyOn(d, "ensureAcpReady").mockResolvedValue(fakeProc);
		vi.spyOn(d, "prepareSession").mockResolvedValue({ sid: "sid-compact-1", proc: fakeProc });
		const sendRpcSpy = vi.spyOn(d, "sendRpc").mockImplementation(async (_proc, method, params) => {
			expect(method).toBe("session/prompt");
			expect(params).toEqual({
				sessionId: "sid-compact-1",
				prompt: [{ type: "text", text: "/compact 保留关键结论" }],
			});
			const turn = d.activeTurns.get("sid-compact-1");
			expect(turn).toBeDefined();
			d.dispatchSessionUpdate(
				{ sessionUpdate: "agent_message_chunk", content: { text: "上下文已压缩，保留关键结论。" } },
				turn!,
			);
			d.dispatchSessionUpdate({ sessionUpdate: "usage_update", used: 12500, size: 1048576 }, turn!);
			return { stopReason: "end_turn", usage: { inputTokens: 12000, outputTokens: 500, totalTokens: 12500 } };
		});

		const res = await driver.compactSession("保留关键结论");
		expect(sendRpcSpy).toHaveBeenCalledTimes(1);
		expect(res.ok).toBe(true);
		expect(res.summary).toBe("上下文已压缩，保留关键结论。");
		expect(res.tokensBefore).toBe(48000);
		expect(res.tokensAfter).toBe(12500);
		expect(d.activeTurns.has("sid-compact-1")).toBe(false);
		expect(d.lastContextTokens).toBe(12500);
	});

	it("setSystemPromptAppendix 与 runEphemeralPrompt 均通过 _meta.antigravity.systemPrompt.append 传递系统提示词", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const d = driver as unknown as {
			activeProcess: Record<string, unknown> | null;
			ensureAcpReady: () => Promise<Record<string, unknown>>;
			sendRpc: (
				proc: unknown,
				method: string,
				params: Record<string, unknown>,
				timeoutMs?: number,
			) => Promise<Record<string, unknown>>;
			prepareSession: (
				proc: Record<string, unknown>,
				sink: unknown,
			) => Promise<{ sid: string; proc: Record<string, unknown> }>;
			dispatchSessionUpdate: (update: Record<string, unknown>, turn: Record<string, unknown>) => void;
			activeTurns: Map<string, Record<string, unknown>>;
		};
		const fakeProc = { exitCode: null, killed: false, pid: 54321 };
		d.activeProcess = fakeProc;
		vi.spyOn(d, "ensureAcpReady").mockResolvedValue(fakeProc);

		driver.setSystemPromptAppendix("请始终使用中文回复");
		const sendRpcSpy = vi.spyOn(d, "sendRpc").mockImplementation(async (_proc, method, params) => {
			if (method === "session/new") {
				return { sessionId: "sid-sys-1" };
			}
			if (method === "session/prompt") {
				const turn = d.activeTurns.get("sid-sys-1");
				if (turn) {
					d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "OK" } }, turn);
				}
				return { stopReason: "end_turn" };
			}
			return {};
		});

		// 1. 主会话 prepareSession -> session/new 携带 _meta.antigravity.systemPrompt.append
		await d.prepareSession(fakeProc, {
			onTextDelta: () => {},
			onThinkingDelta: () => {},
			onToolStart: () => {},
			onToolEnd: () => {},
			onTurnComplete: () => {},
			onError: () => {},
		});
		const firstNewCall = sendRpcSpy.mock.calls.find((c) => c[1] === "session/new");
		expect(firstNewCall?.[2]).toMatchObject({
			_meta: {
				antigravity: {
					systemPrompt: { append: "请始终使用中文回复" },
				},
			},
		});

		// 2. 临时会话 runEphemeralPrompt -> 通过 _meta.antigravity.systemPrompt.append 传递，正文不拼 [System Instructions]
		sendRpcSpy.mockClear();
		const ephemeralRes = await driver.runEphemeralPrompt({
			messages: [{ role: "user", content: "生成提交信息" }],
			systemPrompt: "只输出一行英文 commit message",
		});
		expect(ephemeralRes.text).toBe("OK");
		const ephNewCall = sendRpcSpy.mock.calls.find((c) => c[1] === "session/new");
		expect(ephNewCall?.[2]).toMatchObject({
			_meta: {
				antigravity: {
					systemPrompt: { append: "只输出一行英文 commit message" },
				},
			},
		});
		const ephPromptCall = sendRpcSpy.mock.calls.find((c) => c[1] === "session/prompt");
		const promptText = ((ephPromptCall?.[2].prompt as Array<{ text?: string }>) ?? [])[0]?.text ?? "";
		expect(promptText).not.toContain("[System Instructions]");
		expect(promptText).toContain("生成提交信息");
	});

	it("quick-ask 模式传空 systemPrompt 时不会在 session/new 注入默认环境与 AGENTS 提示词", async () => {
		const driver = new AgyAcpDriver(process.cwd(), {
			extraArgs: ["--agent", "quick-ask"],
			quickAskDir: process.cwd(),
		});
		const d = driver as unknown as {
			activeProcess: Record<string, unknown> | null;
			ensureAcpReady: () => Promise<Record<string, unknown>>;
			sendRpc: (
				proc: unknown,
				method: string,
				params: Record<string, unknown>,
				timeoutMs?: number,
			) => Promise<Record<string, unknown>>;
			activeTurns: Map<string, Record<string, unknown>>;
			dispatchSessionUpdate: (update: Record<string, unknown>, turn: Record<string, unknown>) => void;
		};
		const fakeProc = { exitCode: null, killed: false, pid: 54322 };
		d.activeProcess = fakeProc;
		vi.spyOn(d, "ensureAcpReady").mockResolvedValue(fakeProc);
		const sendRpcSpy = vi.spyOn(d, "sendRpc").mockImplementation(async (_proc, method) => {
			if (method === "session/new") {
				return { sessionId: "sid-quick-empty" };
			}
			if (method === "session/prompt") {
				const turn = d.activeTurns.get("sid-quick-empty");
				if (turn) {
					d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "译文" } }, turn);
				}
				return { stopReason: "end_turn" };
			}
			return {};
		});

		const res = await driver.runEphemeralPrompt({
			messages: [{ role: "user", content: "Translate" }],
			systemPrompt: "",
		});
		expect(res.text).toBe("译文");
		const newCall = sendRpcSpy.mock.calls.find((call) => call[1] === "session/new");
		expect(newCall).toBeDefined();
		const params = newCall![2] as Record<string, unknown>;
		expect(params).not.toHaveProperty("_meta");
		expect(params.mcpServers).toEqual([]);
	});

	it("并发 steer 乱序完成（后发 RPC 先结束）时，前一条用户气泡在 turn.completed 前完整落位不丢失", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, onUserMessageChunk, onTurnComplete, onError } = setupActiveTurn(driver);

		const rpc2 = createDeferred<Record<string, unknown>>();
		const rpc3 = createDeferred<Record<string, unknown>>();
		let callCount = 0;
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			callCount += 1;
			d.nextRpcId += 1;
			return callCount === 1 ? rpc2.promise : rpc3.promise;
		});

		const s1 = driver.steerTurn(sid, "第一条插话");
		const s2 = driver.steerTurn(sid, "第二条插话");

		// 后发的 rpc3 先结束，rpc2 之后才返回
		rpc3.resolve({ stopReason: "end_turn" });
		await Promise.resolve();
		await Promise.resolve();
		rpc2.resolve({ stopReason: "end_turn" });
		await Promise.all([s1, s2]);

		expect(onError).not.toHaveBeenCalled();
		expect(onTurnComplete).toHaveBeenCalledTimes(1);
		expect(onUserMessageChunk).toHaveBeenCalledWith("第一条插话");
		expect(onUserMessageChunk).toHaveBeenCalledWith("第二条插话");
	});

	it("旧 RPC 交棒后 steer RPC 在未产生新输出前迟到拒绝，降级为 onSteerRejected 并正常收尾而非误报失败", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1, onTurnComplete, onError, resolveTurn } = setupActiveTurn(driver);
		const onSteerRejected = vi.fn();
		(turn.sink as Record<string, unknown>).onSteerRejected = onSteerRejected;

		const rpc2 = createDeferred<Record<string, unknown>>();
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			return rpc2.promise;
		});

		const steerPromise = driver.steerTurn(sid, "迟到被拒的插话");
		rpc1.resolve({ stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 40 } });
		expect(await steerPromise).toEqual({ ok: true });

		// 新段尚未产生任何输出时 steer RPC 迟到拒绝
		rpc2.reject(new Error("steer rejected after handoff"));
		await Promise.resolve();
		await Promise.resolve();

		expect(onError).not.toHaveBeenCalled();
		expect(onSteerRejected).toHaveBeenCalledWith("迟到被拒的插话", "steer rejected after handoff");
		expect(onTurnComplete).toHaveBeenCalledTimes(1);
		expect(onTurnComplete).toHaveBeenCalledWith(
			expect.objectContaining({
				usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 40 },
				stopReason: "end_turn",
			}),
		);
		expect(resolveTurn).toHaveBeenCalledTimes(1);
	});

	it("旧 RPC 交棒后新 steer 已产出内容再报错，仍正常触发 onError 不吞真实失败", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1, onTurnComplete, onError } = setupActiveTurn(driver);
		const onSteerRejected = vi.fn();
		(turn.sink as Record<string, unknown>).onSteerRejected = onSteerRejected;

		const rpc2 = createDeferred<Record<string, unknown>>();
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			return rpc2.promise;
		});

		const steerPromise = driver.steerTurn(sid, "新段中途失败");
		rpc1.resolve({ stopReason: "end_turn" });
		expect(await steerPromise).toEqual({ ok: true });

		// 新段已经开始输出正文
		d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "新段部分输出" } }, turn);
		rpc2.reject(new Error("upstream stream broken"));
		await Promise.resolve();
		await Promise.resolve();

		expect(onSteerRejected).not.toHaveBeenCalled();
		expect(onTurnComplete).not.toHaveBeenCalled();
		expect(onError).toHaveBeenCalledWith(expect.stringContaining("upstream stream broken"));
	});

	it("无正文仅带非图片附件的 steer 合成 [附件] 占位文本以匹配已提交队列项", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, rpc1, onUserMessageChunk } = setupActiveTurn(driver);

		const rpc2 = createDeferred<Record<string, unknown>>();
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			return rpc2.promise;
		});

		const steerPromise = driver.steerTurn(sid, "", [{ path: "/tmp/demo.ts", name: "demo.ts", mode: "reference" }]);
		rpc1.resolve({ stopReason: "end_turn" });
		expect(await steerPromise).toEqual({ ok: true });
		expect(onUserMessageChunk).toHaveBeenCalledWith("[附件]");
	});

	it("连续插话两条且第一条尚未产出回复时，第二条紧跟第一条落在合并回复之前，不滞后到回复末尾", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1 } = setupActiveTurn(driver);

		const events: string[] = [];
		const sink = turn.sink as {
			onTextDelta: (t: string) => void;
			onUserMessageChunk: (t: string) => void;
		};
		sink.onTextDelta = (t: string) => events.push(`text:${t}`);
		sink.onUserMessageChunk = (t: string) => events.push(`user:${t}`);

		const rpc2 = createDeferred<Record<string, unknown>>();
		const rpc3 = createDeferred<Record<string, unknown>>();
		let rpcCall = 0;
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			rpcCall += 1;
			return rpcCall === 1 ? rpc2.promise : rpc3.promise;
		});

		// 第一条插话：旧 RPC 交棒后立刻落位（此时 segmentHasOutput=false 且 lastEmittedSteerPendingOutput=true）
		const steer1 = driver.steerTurn(sid, "你是谁");
		rpc1.resolve({ stopReason: "end_turn" });
		expect(await steer1).toEqual({ ok: true });
		expect(events).toEqual(["user:你是谁"]);

		// 尚未产出回复时紧接着发第二条插话：rpc2 被 rpc3 接管后应立刻紧跟第一条落位，而非拖到纯正文回复结束
		const steer2 = driver.steerTurn(sid, "当前时间");
		rpc2.resolve({ stopReason: "end_turn" });
		expect(await steer2).toEqual({ ok: true });
		expect(events).toEqual(["user:你是谁", "user:当前时间"]);

		// 底层合并两条插话给出单条纯正文回复
		d.dispatchSessionUpdate(
			{ sessionUpdate: "agent_message_chunk", content: { text: "我是助手，当前时间 20:08" } },
			turn,
		);
		rpc3.resolve({ stopReason: "end_turn" });
		await Promise.resolve();
		await Promise.resolve();

		expect(events).toEqual(["user:你是谁", "user:当前时间", "text:我是助手，当前时间 20:08"]);
	});

	it("旧正文已静默结束后插队、新轮直接输出纯文本回复时，旧 RPC 返回即落位用户气泡不错位", async () => {
		vi.useFakeTimers();
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1 } = setupActiveTurn(driver);
		turn.segmentHasOutput = false;

		const events: string[] = [];
		const sink = turn.sink as {
			onTextDelta: (t: string) => void;
			onUserMessageChunk: (t: string) => void;
		};
		sink.onTextDelta = (t: string) => events.push(`text:${t}`);
		sink.onUserMessageChunk = (t: string) => events.push(`user:${t}`);

		const rpc2 = createDeferred<Record<string, unknown>>();
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			return rpc2.promise;
		});

		// 旧回复输出完毕后静默超过 400ms（典型场景：长任务提示输出完，用户随后插队）
		d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "全量测试运行中" } }, turn);
		await vi.advanceTimersByTimeAsync(500);

		const steerPromise = driver.steerTurn(sid, "剩余可改进的可再交给pi");
		rpc1.resolve({ stopReason: "end_turn" });
		expect(await steerPromise).toEqual({ ok: true });
		// 旧正文早已静默，应立即落位插话气泡，而不是继续压在 deferredSteers 中
		expect(events).toEqual(["text:全量测试运行中", "user:剩余可改进的可再交给pi"]);

		// 新轮直接以纯正文开场（无思考、无工具调用）
		d.dispatchSessionUpdate(
			{ sessionUpdate: "agent_message_chunk", content: { text: "收到，跑完后交由 pi 修复。" } },
			turn,
		);
		expect(events).toEqual(["text:全量测试运行中", "user:剩余可改进的可再交给pi", "text:收到，跑完后交由 pi 修复。"]);

		rpc2.resolve({ stopReason: "end_turn" });
		await Promise.resolve();
		await Promise.resolve();
		expect(events.filter((e) => e.startsWith("user:"))).toEqual(["user:剩余可改进的可再交给pi"]);
	});

	it("旧正文刚输出中途旧 RPC 提前返回、尾帧静默后新轮直接纯文本回复时，自动排空插话气泡", async () => {
		vi.useFakeTimers();
		const driver = new AgyAcpDriver(process.cwd());
		const { d, sid, turn, rpc1 } = setupActiveTurn(driver);
		turn.segmentHasOutput = false;

		const events: string[] = [];
		const sink = turn.sink as {
			onTextDelta: (t: string) => void;
			onUserMessageChunk: (t: string) => void;
		};
		sink.onTextDelta = (t: string) => events.push(`text:${t}`);
		sink.onUserMessageChunk = (t: string) => events.push(`user:${t}`);

		const rpc2 = createDeferred<Record<string, unknown>>();
		vi.spyOn(d, "sendRpc").mockImplementation(() => {
			d.nextRpcId += 1;
			return rpc2.promise;
		});

		d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "旧正文前半段" } }, turn);
		const steerPromise = driver.steerTurn(sid, "插队消息");
		rpc1.resolve({ stopReason: "end_turn" });
		expect(await steerPromise).toEqual({ ok: true });
		expect(events).toEqual(["text:旧正文前半段"]);

		// 100ms 后旧正文尾帧到达，此时仍不劈开旧正文
		await vi.advanceTimersByTimeAsync(100);
		d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "旧正文后半段" } }, turn);
		expect(events).toEqual(["text:旧正文前半段", "text:旧正文后半段"]);

		// 尾帧静默满 400ms 后，自动排空 deferredSteers 落位用户气泡
		await vi.advanceTimersByTimeAsync(400);
		expect(events).toEqual(["text:旧正文前半段", "text:旧正文后半段", "user:插队消息"]);

		// 新轮直接纯文本回复，紧跟在用户气泡之后
		d.dispatchSessionUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "新回复正文" } }, turn);
		expect(events).toEqual(["text:旧正文前半段", "text:旧正文后半段", "user:插队消息", "text:新回复正文"]);

		rpc2.resolve({ stopReason: "end_turn" });
		await Promise.resolve();
		await Promise.resolve();
		expect(events.filter((e) => e.startsWith("user:"))).toEqual(["user:插队消息"]);
	});
});
