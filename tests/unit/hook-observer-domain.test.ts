import { describe, expect, it } from "vitest";
import {
	HOOK_TOOL_NAME,
	HookObservationBuffer,
	buildHookUiMessages,
	createHookObservation,
	extractHookSystemMessage,
	shouldSurfaceHook,
} from "../../server/domains/hook-observer.js";

describe("hook-observer 共享域", () => {
	it("从 transcript 提取 hook 注入内容（与改造前 agy 实现逐字一致）", () => {
		expect(
			extractHookSystemMessage(
				"The following system message was injected by a progress-guard hook: 【进度提醒】请汇报进度\n</SYSTEM_MESSAGE>",
			),
		).toEqual({ hookEvent: "progress-guard", message: "【进度提醒】请汇报进度" });

		// 无闭合标签时吃到结尾
		expect(extractHookSystemMessage("The following system message was injected by a Stop hook: done")).toEqual({
			hookEvent: "Stop",
			message: "done",
		});

		// 非 hook 注入 / 空内容 / 非字符串一律 null
		expect(extractHookSystemMessage("The following system message was injected by a  hook: x")).toBeNull();
		expect(extractHookSystemMessage("[Message] content=hello")).toBeNull();
		expect(extractHookSystemMessage("")).toBeNull();
		expect(extractHookSystemMessage("   ")).toBeNull();
		expect(extractHookSystemMessage(undefined)).toBeNull();
		expect(extractHookSystemMessage({ text: "x" })).toBeNull();
	});

	it("buildHookUiMessages 产物与改造前 agy-session-sync 私有实现逐字段相同（golden）", () => {
		const msgs = buildHookUiMessages("agy", 42, { hookEvent: "PreInvocation", message: "提醒正文" }, 1700000000000);
		expect(msgs).toEqual([
			{
				id: "agy-hook-a-42",
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "agy-hook-tc-42",
						name: HOOK_TOOL_NAME,
						arguments: { hook: "PreInvocation" },
						argumentsText: JSON.stringify({ hook: "PreInvocation" }, null, 2),
					},
				],
				timestamp: 1700000000000,
			},
			{
				id: "agy-hook-tr-42",
				role: "toolResult",
				toolCallId: "agy-hook-tc-42",
				content: [{ type: "text", text: "提醒正文" }],
				isError: false,
				timestamp: 1700000000000,
			},
		]);
		expect(HOOK_TOOL_NAME).toBe("hook");

		// wakeup 前缀同样保持既有 id 形状
		const wakeup = buildHookUiMessages("agy-wakeup", 7, { hookEvent: "Stop", message: "x" }, 1);
		expect(wakeup.map((m) => m.id)).toEqual(["agy-wakeup-hook-a-7", "agy-wakeup-hook-tr-7"]);
		expect(wakeup[1].toolCallId).toBe("agy-wakeup-hook-tc-7");
	});

	it("默认白名单放行会改变后续行为的 hook（含 context），高频只读事件不展示", () => {
		for (const event of [
			"context",
			"tool_call",
			"before_agent_start",
			"PreToolUse",
			"Stop",
			"session_before_compact",
		]) {
			expect(shouldSurfaceHook(event)).toBe(true);
		}
		for (const event of ["before_provider_request", "tool_execution_update", "message_update", "tool_result"]) {
			expect(shouldSurfaceHook(event)).toBe(false);
		}
		// 自定义策略优先
		expect(shouldSurfaceHook("before_provider_request", () => true)).toBe(true);
		expect(shouldSurfaceHook("tool_call", () => false)).toBe(false);
	});

	it("createHookObservation 省略可选空字段，不产生 undefined 键", () => {
		const o = createHookObservation({
			id: "o1",
			source: "pi-extension",
			event: "tool_call",
			phase: "before",
			summary: "拦截",
			timestamp: 5,
		});
		expect(o).toEqual({
			id: "o1",
			source: "pi-extension",
			event: "tool_call",
			phase: "before",
			summary: "拦截",
			timestamp: 5,
		});
		expect("origin" in o).toBe(false);
		expect("detail" in o).toBe(false);
		expect("mutated" in o).toBe(false);
	});

	it("HookObservationBuffer 在窗口内去重且容量有界", () => {
		const buf = new HookObservationBuffer(2, 1000);
		const mk = (event: string, timestamp: number) =>
			createHookObservation({
				id: `${event}-${timestamp}`,
				source: "transcript",
				event,
				phase: "after",
				summary: "",
				timestamp,
			});

		expect(buf.accept(mk("A", 0))).toBe(true);
		expect(buf.accept(mk("A", 500))).toBe(false); // 窗口内重复
		expect(buf.accept(mk("A", 1000))).toBe(true); // 窗口外放行
		expect(buf.accept(mk("B", 1100))).toBe(true);
		expect(buf.accept(mk("C", 1200))).toBe(true); // 触发淘汰最旧键
		// 容量 2：A(1000) 已被淘汰，B/C 保留
		expect(buf.accept(mk("A", 1201))).toBe(true);

		buf.clear();
		expect(buf.accept(mk("A", 1202))).toBe(true);
	});
});
