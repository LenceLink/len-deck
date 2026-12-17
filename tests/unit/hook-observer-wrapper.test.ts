import { describe, expect, it, vi } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	HookObservationBuffer,
	HookObservationStore,
	buildHookUiMessagesFromObservations,
	createHookObservation,
	isHookObservationEnabled,
	observeExtensionHooks,
	type ObservableExtension,
} from "../../server/domains/hook-observer.js";
import type { HookObservation } from "../../server/contracts/hook-events.js";
import { fakeClientSession } from "../helpers/fake-session.js";

function makeExtension(
	path: string,
	handlers: Record<string, Array<(...args: unknown[]) => Promise<unknown>>>,
	hidden = false,
): ObservableExtension {
	return { path, hidden, handlers: new Map(Object.entries(handlers)) };
}

function collectSink() {
	const seen: HookObservation[] = [];
	return { seen, sink: { onHookObservation: (o: HookObservation) => void seen.push(o) } };
}

describe("pi 扩展 hook 只读观测 wrapper", () => {
	it("开关关闭时原样返回，连 wrapper 都不创建", () => {
		const handler = vi.fn(async () => "ok");
		const ext = makeExtension("/ext/a.ts", { tool_call: [handler] });
		const { seen, sink } = collectSink();

		const out = observeExtensionHooks([ext], sink, { enabled: false });
		expect(out[0]).toBe(ext); // 同一引用，未包装
		expect(out[0].handlers.get("tool_call")?.[0]).toBe(handler);
		expect(seen).toEqual([]);
	});

	it("isHookObservationEnabled 默认开启，显式关闭值返回 false", () => {
		expect(isHookObservationEnabled({})).toBe(true);
		expect(isHookObservationEnabled({ PI_WEB_HOOK_OBSERVE: "" })).toBe(true);
		expect(isHookObservationEnabled({ PI_WEB_HOOK_OBSERVE: "0" })).toBe(false);
		expect(isHookObservationEnabled({ PI_WEB_HOOK_OBSERVE: "false" })).toBe(false);
		expect(isHookObservationEnabled({ PI_WEB_HOOK_OBSERVE: "OFF" })).toBe(false);
		expect(isHookObservationEnabled({ PI_WEB_HOOK_OBSERVE: "no" })).toBe(false);
		expect(isHookObservationEnabled({ PI_WEB_HOOK_OBSERVE: "1" })).toBe(true);
		expect(isHookObservationEnabled({ PI_WEB_HOOK_OBSERVE: "true" })).toBe(true);
		expect(isHookObservationEnabled({ PI_WEB_HOOK_OBSERVE: "ON" })).toBe(true);
	});

	it("入参与返回值逐字透传：不改 args、不改返回值", async () => {
		const event = { toolName: "bash", input: { command: "ls" } };
		const handler = vi.fn(async (e: unknown) => ({ block: true, reason: "denied" }));
		const ext = makeExtension("/ext/a.ts", { tool_call: [handler as never] });
		const { sink } = collectSink();

		const wrapped = observeExtensionHooks([ext], sink, { enabled: true });
		const observed = wrapped[0].handlers.get("tool_call")![0];
		const result = await observed(event, { some: "ctx" });

		// 返回值完全一致（同一引用语义：深比较相等）
		expect(result).toEqual({ block: true, reason: "denied" });
		// handler 收到的入参就是原对象，未被 wrapper 替换或改写
		expect(handler).toHaveBeenCalledTimes(1);
		expect(handler.mock.calls[0][0]).toBe(event);
		expect(event).toEqual({ toolName: "bash", input: { command: "ls" } });
	});

	it("handler 抛出的异常原样抛给 runner，观测不得吞掉", async () => {
		const boom = new Error("handler exploded");
		const handler = vi.fn(async () => {
			throw boom;
		});
		const ext = makeExtension("/ext/a.ts", { tool_call: [handler] });
		const { seen, sink } = collectSink();

		const wrapped = observeExtensionHooks([ext], sink, { enabled: true });
		await expect(wrapped[0].handlers.get("tool_call")![0]({})).rejects.toBe(boom);
		expect(seen).toEqual([]);
	});

	it("观测自身失败时静默降级，不影响 handler 结果", async () => {
		const handler = vi.fn(async () => ({ messages: [] }));
		const ext = makeExtension("/ext/a.ts", { tool_call: [handler as never] });
		const throwingSink = {
			onHookObservation: () => {
				throw new Error("sink exploded");
			},
		};

		const wrapped = observeExtensionHooks([ext], throwingSink, { enabled: true });
		const result = await wrapped[0].handlers.get("tool_call")![0]({});
		expect(result).toEqual({ messages: [] });
		expect(handler).toHaveBeenCalledTimes(1);
	});

	it("新建 Map 与数组，不破坏 SDK pi.on() 的 indexOf 退订", async () => {
		const h1 = vi.fn(async () => 1);
		const h2 = vi.fn(async () => 2);
		const ext = makeExtension("/ext/a.ts", { tool_call: [h1, h2] });
		const { sink } = collectSink();

		const wrapped = observeExtensionHooks([ext], sink, { enabled: true });
		const list = wrapped[0].handlers.get("tool_call")!;
		// 新数组：原数组未被改动
		expect(list).not.toBe(ext.handlers.get("tool_call"));
		expect(ext.handlers.get("tool_call")).toEqual([h1, h2]);
		// 长度与顺序保持，元素被包装
		expect(list).toHaveLength(2);
		expect(list[0]).not.toBe(h1);
		expect(await list[0]({})).toBe(1);
		expect(await list[1]({})).toBe(2);
	});

	it("内部扩展（hidden / <inline:> / <builtin:>）不观测", () => {
		const mk = (path: string, hidden = false) => makeExtension(path, { tool_call: [async () => 1] }, hidden);
		const exts = [mk("<inline:pi-webui-persona>"), mk("<builtin:codemode>"), mk("/ext/a.ts", true), mk("/ext/user.ts")];
		const { sink } = collectSink();

		const out = observeExtensionHooks(exts, sink, { enabled: true });
		expect(out[0]).toBe(exts[0]);
		expect(out[1]).toBe(exts[1]);
		expect(out[2]).toBe(exts[2]);
		expect(out[3]).not.toBe(exts[3]); // 只有用户扩展被包装
	});

	it("默认白名单外的高频事件不包装、不观测；白名单内仅记录 mutated === true", async () => {
		const providerHandler = vi.fn(async () => ({ payload: {} }));
		const passThroughTool = vi.fn(async () => undefined);
		const blockingTool = vi.fn(async () => ({ block: true, reason: "熔断" }));
		const ext = makeExtension("/ext/a.ts", {
			before_provider_request: [providerHandler as never],
			tool_call: [passThroughTool, blockingTool as never],
		});
		const { seen, sink } = collectSink();

		const out = observeExtensionHooks([ext], sink, { enabled: true });
		expect(out[0].handlers.get("before_provider_request")![0]).toBe(providerHandler); // 未包装
		expect(out[0].handlers.get("tool_call")![0]).not.toBe(passThroughTool);

		await out[0].handlers.get("before_provider_request")![0]({});
		expect(seen).toEqual([]);
		// 无返回（放行）不记录，避免刷屏
		await out[0].handlers.get("tool_call")![0]({});
		expect(seen).toEqual([]);
		// 真正拦截才记录
		await out[0].handlers.get("tool_call")![1]({});
		expect(seen).toHaveLength(1);
		expect(seen[0].event).toBe("tool_call");
		expect(seen[0].source).toBe("pi-extension");
		expect(seen[0].origin).toBe("/ext/a.ts");
		expect(seen[0].phase).toBe("before");
	});

	it("观测记录摘要与详情正确：block / context 注入文本 / 非系统消息裁剪忽略 / systemPrompt / 无返回不记录", async () => {
		const ext = makeExtension("/ext/a.ts", {
			context: [
				async (e: unknown) => {
					const base = (e as { messages: unknown[] }).messages;
					return {
						messages: [
							...base,
							{
								role: "user",
								content: [{ type: "text", text: "<SYSTEM_MESSAGE>\n【进度提醒】请汇报进度\n</SYSTEM_MESSAGE>" }],
							},
						],
					};
				},
				// 仅替换/裁剪历史消息、未新增 <SYSTEM_MESSAGE> 的 context 不应刷屏
				async (e: unknown) => {
					const base = (e as { messages: unknown[] }).messages;
					return { messages: base.slice(0) };
				},
			],
			tool_call: [async () => ({ block: true, reason: "熔断" })],
			tool_result: [async () => ({ messages: [1, 2, 3] })],
			before_agent_start: [async () => ({ systemPrompt: "x" })],
			input: [async () => undefined],
		});
		const { seen, sink } = collectSink();

		const out = observeExtensionHooks([ext], sink, { enabled: true });
		await out[0].handlers.get("context")![0]({ messages: [{ role: "user", content: "hi" }] });
		await out[0].handlers.get("context")![1]({ messages: [{ role: "user", content: "hi" }] });
		for (const event of ["tool_call", "tool_result", "before_agent_start", "input"]) {
			await out[0].handlers.get(event)![0]({});
		}
		const byEvent = new Map(seen.map((o) => [o.event, o]));
		expect(seen.filter((o) => o.event === "context")).toHaveLength(1);
		expect(byEvent.get("context")?.summary).toBe("【进度提醒】请汇报进度");
		expect(byEvent.get("context")?.detail).toBe("【进度提醒】请汇报进度");
		expect(byEvent.get("context")?.phase).toBe("before");
		expect(byEvent.get("tool_call")?.summary).toBe("block: 熔断");
		expect(byEvent.get("tool_call")?.mutated).toBe(true);
		expect(byEvent.has("tool_result")).toBe(false); // 高频 tool_result 默认不展示
		expect(byEvent.get("before_agent_start")?.summary).toBe("systemPrompt 改写");
		expect(byEvent.has("input")).toBe(false); // 返回 undefined 不记录
	});

	it("共享去重缓冲：窗口内同事件只发射一次", async () => {
		const ext = makeExtension("/ext/a.ts", { tool_call: [async () => ({ block: true })] });
		const { seen, sink } = collectSink();
		const buffer = new HookObservationBuffer(128, 1000);

		const out = observeExtensionHooks([ext], sink, { enabled: true, buffer });
		const observed = out[0].handlers.get("tool_call")![0];
		await observed({});
		await observed({});
		expect(seen).toHaveLength(1);
	});
});

describe("按会话隔离的观测仓与 UI-only 消息", () => {
	it("不同会话的观测互不串台", () => {
		const store = new HookObservationStore();
		const a = store.recorderFor("conv-a");
		const b = store.recorderFor("conv-b");
		expect(a).toBe(store.recorderFor("conv-a")); // 同一会话复用同一记录器
		expect(a).not.toBe(b);

		a.onHookObservation(
			createHookObservation({ id: "1", source: "pi-extension", event: "tool_call", phase: "before", summary: "A" }),
		);
		expect(store.entriesFor("conv-a")).toHaveLength(1);
		expect(store.entriesFor("conv-b")).toHaveLength(0);
		expect(store.entriesFor("nonexistent")).toEqual([]);

		store.drop("conv-a");
		expect(store.entriesFor("conv-a")).toEqual([]);
	});

	it("无观测时 withUiMessages 原样返回同一数组（不影响增量快照的引用判定）", () => {
		const store = new HookObservationStore();
		const base = [{ id: "m1", role: "user", content: [] }];
		expect(store.withUiMessages(base, "conv-x")).toBe(base);
	});

	it("有观测时追加 hook 伪工具消息对，且保留原有元素引用", () => {
		const store = new HookObservationStore();
		store.recorderFor("conv-x").onHookObservation(
			createHookObservation({
				id: "1",
				source: "pi-extension",
				event: "tool_call",
				origin: "/ext/a.ts",
				phase: "before",
				summary: "block: 熔断",
				timestamp: 7,
			}),
		);
		const m1 = { id: "m1", role: "user", content: [] };
		const base = [m1];
		const out = store.withUiMessages(base, "conv-x");

		expect(base).toHaveLength(1); // 原数组未被改写
		expect(out).toHaveLength(3); // 原 1 条 + toolCall/toolResult 一对
		expect(out[0]).toBe(m1); // 元素引用保持
		expect(out[1].id).toBe("pi-hook-hook-a-0");
		expect(out[1].role).toBe("assistant");
		expect((out[1].content[0] as { name?: string }).name).toBe("hook");
		expect(out[2].id).toBe("pi-hook-hook-tr-0");
		expect(out[2].role).toBe("toolResult");
		expect((out[2].content[0] as { text?: string }).text).toBe("/ext/a.ts · tool_call — block: 熔断");
	});

	it("buildHookUiMessagesFromObservations：无 origin 时只写事件名，多条按序号编号", () => {
		const msgs = buildHookUiMessagesFromObservations([
			createHookObservation({ id: "1", source: "pi-extension", event: "tool_call", phase: "before", summary: "" }),
			createHookObservation({ id: "2", source: "pi-extension", event: "input", phase: "before", summary: "x" }),
		]);
		expect(msgs.map((m) => m.id)).toEqual([
			"pi-hook-hook-a-0",
			"pi-hook-hook-tr-0",
			"pi-hook-hook-a-2",
			"pi-hook-hook-tr-2",
		]);
		expect((msgs[1].content[0] as { text?: string }).text).toBe("tool_call");
		expect((msgs[3].content[0] as { text?: string }).text).toBe("input — x");
	});

	it("多轮对话时按触发时间戳归位到对应轮次，且不拆散 toolCall/toolResult 配对", () => {
		const store = new HookObservationStore();
		store.recorderFor("conv-t").onHookObservation(
			createHookObservation({
				id: "h1",
				source: "pi-extension",
				event: "context",
				origin: "/ext/progress-guard/index.ts",
				phase: "before",
				summary: "【进度提醒】请汇报进度",
				detail: "【进度提醒】请汇报进度",
				mutated: true,
				timestamp: 125,
			}),
		);
		const u1 = { id: "u1", role: "user", content: [], timestamp: 100 };
		const a1 = { id: "a1", role: "assistant", content: [], timestamp: 110 };
		const tr1 = { id: "tr1", role: "toolResult", toolCallId: "tc1", content: [], timestamp: 120 };
		const fin1 = { id: "fin1", role: "assistant", content: [], timestamp: 130 };
		const u2 = { id: "u2", role: "user", content: [], timestamp: 200 };
		const fin2 = { id: "fin2", role: "assistant", content: [], timestamp: 210 };

		const out = store.withUiMessages([u1, a1, tr1, fin1, u2, fin2], "conv-t");
		expect(out.map((m) => m.id)).toEqual([
			"u1",
			"a1",
			"tr1",
			"pi-hook-hook-a-0",
			"pi-hook-hook-tr-0",
			"fin1",
			"u2",
			"fin2",
		]);
		expect(out[0]).toBe(u1);
		expect(out[5]).toBe(fin1);
		expect((out[4].content[0] as { text?: string }).text).toBe(
			"/ext/progress-guard/index.ts · context\n【进度提醒】请汇报进度",
		);
	});

	it("同一插槽内多条 hook 自动去重并聚合为单张卡片，避免连续堆叠", () => {
		const store = new HookObservationStore();
		const rec = store.recorderFor("conv-merge");
		// 两条完全相同的 context 提醒 + 一条不同的 context + 一条 tool_call，全落在 tr1(120) 与 fin1(150) 之间
		rec.onHookObservation(
			createHookObservation({
				id: "h1",
				source: "pi-extension",
				event: "context",
				origin: "/ext/progress-guard/index.ts",
				phase: "before",
				summary: "【进度提醒】A",
				detail: "【进度提醒】A",
				timestamp: 121,
			}),
		);
		rec.onHookObservation(
			createHookObservation({
				id: "h2",
				source: "pi-extension",
				event: "context",
				origin: "/ext/progress-guard/index.ts",
				phase: "before",
				summary: "【进度提醒】A",
				detail: "【进度提醒】A",
				timestamp: 122,
			}),
		);
		rec.onHookObservation(
			createHookObservation({
				id: "h3",
				source: "pi-extension",
				event: "context",
				origin: "/ext/other/index.ts",
				phase: "before",
				summary: "【提醒】B",
				detail: "【提醒】B",
				timestamp: 123,
			}),
		);
		rec.onHookObservation(
			createHookObservation({
				id: "h4",
				source: "pi-extension",
				event: "tool_call",
				origin: "/ext/progress-guard/index.ts",
				phase: "before",
				summary: "block: 熔断",
				timestamp: 124,
			}),
		);

		const a1 = { id: "a1", role: "assistant", content: [], timestamp: 110 };
		const tr1 = { id: "tr1", role: "toolResult", toolCallId: "tc1", content: [], timestamp: 120 };
		const fin1 = { id: "fin1", role: "assistant", content: [], timestamp: 150 };
		const out = store.withUiMessages([a1, tr1, fin1], "conv-merge");

		// 只插入 1 对 hook 卡片（a + tr），而非 4 对
		expect(out.map((m) => m.id)).toEqual(["a1", "tr1", "pi-hook-hook-a-0", "pi-hook-hook-tr-0", "fin1"]);
		const tcArgs = (out[2].content[0] as { arguments?: { hook?: string } }).arguments;
		expect(tcArgs?.hook).toBe("context ×2, tool_call");
		const trText = (out[3].content[0] as { text?: string }).text ?? "";
		expect(trText).toContain("【进度提醒】A");
		expect(trText).toContain("【提醒】B");
		expect(trText).toContain("block: 熔断");
	});

	it("不同 ClientSession 的同名局部会话 id 不串台（hook 伪消息不跨客户端泄漏）", () => {
		const csA = fakeClientSession() as any;
		const csB = fakeClientSession() as any;
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "新会话", timestamp: 200 });
		const makeConv = (id: string) => ({
			id,
			msgIds: new Map(),
			nextMsgId: 1,
			userSeqByTs: new Map(),
			uiMessageCache: new Map(),
			lastMessagesSig: "",
			lastMessagesArray: [],
			session: {
				agent: { state: { messages: manager.buildSessionContext().messages } },
				sessionManager: manager,
			},
		});
		// 旧客户端会话（同为局部 id c2）留下历史 hook 观测
		csA.hookObserver.recorderFor("c2").onHookObservation(
			createHookObservation({
				id: "old",
				source: "pi-extension",
				event: "context",
				origin: "/ext/progress-guard/index.ts",
				phase: "before",
				summary: "旧 hook",
				timestamp: 100,
			}),
		);
		const oldMessages = csA.messagesOf(makeConv("c2")) as { id: string }[];
		expect(oldMessages.some((m) => m.id === "pi-hook-hook-a-0")).toBe(true);
		// 新客户端会话的 c2 不得带出旧客户端的 hook 伪消息
		const newMessages = csB.messagesOf(makeConv("c2")) as { id: string }[];
		expect(newMessages.some((m) => m.id === "pi-hook-hook-a-0")).toBe(false);
		expect(newMessages.map((m) => m.id)).not.toContain("pi-hook-hook-a-0");
	});
});
