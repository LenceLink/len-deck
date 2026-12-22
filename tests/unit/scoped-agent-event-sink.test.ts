import { describe, expect, it, vi } from "vitest";
import {
	ScopedAgentEventSink,
	type AgentEventSink,
	type AgentTurnMeta,
	type DriverContextUsageUpdate,
	type DriverHookEvent,
} from "../../server/universal/driver-base.js";
import type { QuestionAnswer, UiQuestion } from "../../server/protocol.js";
import type { QuestionResult } from "../../server/pending-question.js";

/** AgentEventSink 上全部可选方法名（与编译期穷举类型互证，新增可选方法漏挂载即编译报错）。 */
const OPTIONAL_METHOD_KEYS = [
	"onSessionStarted",
	"onUserMessageChunk",
	"onSteerRejected",
	"onToolArgsUpdate",
	"onToolUpdate",
	"onHookEvent",
	"onAskUser",
	"onAskUserQuestions",
	"onContextUsageUpdate",
	"onPlanUpdate",
	"onBackgroundTasksUpdate",
	"onTurnStatus",
	"onThinkingLevelsChanged",
	"onApprovalRequest",
	"onQuestionRequest",
] as const;

type NonOptionalSinkKeys =
	| "onTextDelta"
	| "onThinkingDelta"
	| "onToolStart"
	| "onToolEnd"
	| "onTurnComplete"
	| "onError"
	| "supportsApproval"
	| "supportsQuestion";
type ExpectedOptionalMethodKeys = Exclude<keyof AgentEventSink, NonOptionalSinkKeys>;
type AssertExhaustiveOptionalKeys<T> = [T] extends [ExpectedOptionalMethodKeys]
	? [ExpectedOptionalMethodKeys] extends [T]
		? true
		: never
	: never;
const _exhaustiveOptionalKeysCheck: AssertExhaustiveOptionalKeys<(typeof OPTIONAL_METHOD_KEYS)[number]> = true;
void _exhaustiveOptionalKeysCheck;

/** 仅实现 6 个必需方法的最小 sink。 */
function minimalSink(): AgentEventSink {
	return {
		onTextDelta: vi.fn(),
		onThinkingDelta: vi.fn(),
		onToolStart: vi.fn(),
		onToolEnd: vi.fn(),
		onTurnComplete: vi.fn(),
		onError: vi.fn(),
	};
}

describe("ScopedAgentEventSink 显式具名委托", () => {
	it("透传全部 6 个必需方法的参数，并以目标 sink 作为 this", () => {
		const calls: Array<{ method: string; args: unknown[]; self: unknown }> = [];
		const target: AgentEventSink = {
			onTextDelta(delta: string): void {
				calls.push({ method: "onTextDelta", args: [delta], self: this });
			},
			onThinkingDelta(delta: string): void {
				calls.push({ method: "onThinkingDelta", args: [delta], self: this });
			},
			onToolStart(callId: string, toolName: string, args: Record<string, unknown>): void {
				calls.push({ method: "onToolStart", args: [callId, toolName, args], self: this });
			},
			onToolEnd(callId: string, result: { output?: string; error?: string }): void {
				calls.push({ method: "onToolEnd", args: [callId, result], self: this });
			},
			onTurnComplete(meta?: AgentTurnMeta): void {
				calls.push({ method: "onTurnComplete", args: [meta], self: this });
			},
			onError(err: Error | string): void {
				calls.push({ method: "onError", args: [err], self: this });
			},
		};
		const wrapped = new ScopedAgentEventSink(target);

		const toolArgs = { path: "/tmp/a.ts" };
		const toolResult = { output: "ok" };
		const meta: AgentTurnMeta = { sessionId: "s-1", stopReason: "end_turn" };
		const error = new Error("boom");

		wrapped.onTextDelta("hello");
		wrapped.onThinkingDelta("think");
		wrapped.onToolStart("call-1", "read", toolArgs);
		wrapped.onToolEnd("call-1", toolResult);
		wrapped.onTurnComplete(meta);
		wrapped.onError(error);

		expect(calls).toEqual([
			{ method: "onTextDelta", args: ["hello"], self: target },
			{ method: "onThinkingDelta", args: ["think"], self: target },
			{ method: "onToolStart", args: ["call-1", "read", toolArgs], self: target },
			{ method: "onToolEnd", args: ["call-1", toolResult], self: target },
			{ method: "onTurnComplete", args: [meta], self: target },
			{ method: "onError", args: [error], self: target },
		]);
	});

	it("透传全部 15 个已实现可选方法的参数与返回值（含异步 Promise）", async () => {
		const askUserResult = { selected: ["opt-1"], custom: "自定义" };
		const askUserPromise = Promise.resolve(askUserResult);
		const questionAnswers: QuestionAnswer[] = [{ id: "q-1", selected: ["yes"] }];
		const questionResult: QuestionResult = questionAnswers;
		const questionPromise = Promise.resolve(questionResult);

		const onSessionStarted = vi.fn();
		const onUserMessageChunk = vi.fn();
		const onSteerRejected = vi.fn();
		const onToolArgsUpdate = vi.fn();
		const onToolUpdate = vi.fn();
		const onHookEvent = vi.fn();
		const onAskUser = vi.fn(() => askUserPromise);
		const onAskUserQuestions = vi.fn(() => questionPromise);
		const onContextUsageUpdate = vi.fn();
		const onPlanUpdate = vi.fn();
		const onBackgroundTasksUpdate = vi.fn();
		const onTurnStatus = vi.fn();
		const onThinkingLevelsChanged = vi.fn();
		const onApprovalRequest = vi.fn();
		const onQuestionRequest = vi.fn();

		const target: AgentEventSink = {
			...minimalSink(),
			onSessionStarted,
			onUserMessageChunk,
			onSteerRejected,
			onToolArgsUpdate,
			onToolUpdate,
			onHookEvent,
			onAskUser,
			onAskUserQuestions,
			onContextUsageUpdate,
			onPlanUpdate,
			onBackgroundTasksUpdate,
			onTurnStatus,
			onThinkingLevelsChanged,
			onApprovalRequest,
			onQuestionRequest,
		};
		const wrapped = new ScopedAgentEventSink(target);

		const hook: DriverHookEvent = {
			callId: "hook-1",
			hookEvent: "PreInvocation",
			message: "hook message",
			phase: "before",
		};
		const usage: DriverContextUsageUpdate = { contextTokens: 12, contextWindow: 100 };
		const plan = [{ content: "step 1", status: "in_progress", priority: "high" }];
		const tasks = [{ taskId: "t-1", name: "build", command: "npm run build", isDaemon: false }];
		const questions: UiQuestion[] = [{ id: "q-1", question: "继续吗？", options: [{ label: "是" }, { label: "否" }] }];
		const signal = new AbortController().signal;

		wrapped.onSessionStarted?.("session-1");
		wrapped.onUserMessageChunk?.("chunk");
		wrapped.onSteerRejected?.("插队文本", "busy");
		wrapped.onToolArgsUpdate?.("call-1", { command: "ls" }, "bash");
		wrapped.onToolUpdate?.("call-1", "partial output");
		wrapped.onHookEvent?.(hook);
		const askPromise = wrapped.onAskUser?.("question-1", "选哪个？", [
			{ id: "opt-1", label: "选项一", description: "描述" },
		]);
		const askQuestionsPromise = wrapped.onAskUserQuestions?.(questions, signal);
		wrapped.onContextUsageUpdate?.(usage);
		wrapped.onPlanUpdate?.(plan);
		wrapped.onBackgroundTasksUpdate?.(tasks);
		wrapped.onTurnStatus?.("warning", "响应较慢");
		wrapped.onThinkingLevelsChanged?.(["low", "high"]);
		wrapped.onApprovalRequest?.("approval-1", "bash", { command: "rm -rf tmp" }, { disableEdit: true });
		wrapped.onQuestionRequest?.("question-request-1", questions, { toolCallId: "call-2", message: "请确认" });

		// Promise 原样透传（同一个 Promise 引用与解析结果）
		expect(askPromise).toBe(askUserPromise);
		expect(askQuestionsPromise).toBe(questionPromise);
		expect(await askPromise).toBe(askUserResult);
		expect(await askQuestionsPromise).toBe(questionResult);

		expect(onSessionStarted).toHaveBeenCalledWith("session-1");
		expect(onUserMessageChunk).toHaveBeenCalledWith("chunk");
		expect(onSteerRejected).toHaveBeenCalledWith("插队文本", "busy");
		expect(onToolArgsUpdate).toHaveBeenCalledWith("call-1", { command: "ls" }, "bash");
		expect(onToolUpdate).toHaveBeenCalledWith("call-1", "partial output");
		expect(onHookEvent).toHaveBeenCalledWith(hook);
		expect(onAskUser).toHaveBeenCalledWith("question-1", "选哪个？", [
			{ id: "opt-1", label: "选项一", description: "描述" },
		]);
		expect(onAskUserQuestions).toHaveBeenCalledWith(questions, signal);
		expect(onContextUsageUpdate).toHaveBeenCalledWith(usage);
		expect(onPlanUpdate).toHaveBeenCalledWith(plan);
		expect(onBackgroundTasksUpdate).toHaveBeenCalledWith(tasks);
		expect(onTurnStatus).toHaveBeenCalledWith("warning", "响应较慢");
		expect(onThinkingLevelsChanged).toHaveBeenCalledWith(["low", "high"]);
		expect(onApprovalRequest).toHaveBeenCalledWith(
			"approval-1",
			"bash",
			{ command: "rm -rf tmp" },
			{ disableEdit: true },
		);
		expect(onQuestionRequest).toHaveBeenCalledWith("question-request-1", questions, {
			toolCallId: "call-2",
			message: "请确认",
		});
	});

	it("未实现的可选方法在实例上严格为 undefined，且不泄漏内部私有字段", () => {
		const wrapped = new ScopedAgentEventSink(minimalSink());
		for (const key of OPTIONAL_METHOD_KEYS) {
			expect(wrapped[key], `${key} 应保持 undefined`).toBeUndefined();
			expect(typeof wrapped[key], `${key} 的 typeof 应为 undefined`).toBe("undefined");
		}
		// 重点交互通道显式复核
		expect(wrapped.onApprovalRequest).toBeUndefined();
		expect(wrapped.onQuestionRequest).toBeUndefined();
		expect(wrapped.onAskUser).toBeUndefined();
		expect(wrapped.onAskUserQuestions).toBeUndefined();
		expect(Object.keys(wrapped)).toEqual([]);
	});

	it("省略可选参数时严格保留原始实参个数（不补显式 undefined）", () => {
		const argCounts: Record<string, number> = {};
		const target: AgentEventSink = {
			...minimalSink(),
			onTurnComplete() {
				argCounts.onTurnComplete = arguments.length;
			},
			onAskUser() {
				argCounts.onAskUser = arguments.length;
				return Promise.resolve({ selected: [] });
			},
			onApprovalRequest() {
				argCounts.onApprovalRequest = arguments.length;
			},
		};
		const wrapped = new ScopedAgentEventSink(target);
		wrapped.onTurnComplete();
		void wrapped.onAskUser?.("q-1", "继续？");
		wrapped.onApprovalRequest?.("req-1", "bash", { command: "ls" });
		expect(argCounts).toEqual({
			onTurnComplete: 0,
			onAskUser: 2,
			onApprovalRequest: 3,
		});
	});

	it("isActive() 为 false 时拦截迟到回调：不触发 onBeforeCall 也不调用目标 sink", async () => {
		let active = false;
		const order: string[] = [];
		const onBeforeCall = vi.fn(() => order.push("before"));
		const onApprovalRequest = vi.fn();
		const onAskUser = vi.fn(async () => ({ selected: ["a"] }));
		const target: AgentEventSink = {
			...minimalSink(),
			onTextDelta: vi.fn(() => order.push("target:onTextDelta")),
			onApprovalRequest,
			onAskUser,
		};
		const wrapped = new ScopedAgentEventSink(target, { isActive: () => active, onBeforeCall });

		wrapped.onTextDelta("late");
		wrapped.onApprovalRequest?.("r-1", "bash", {});
		const lateAsk = wrapped.onAskUser?.("q-1", "late question");
		expect(lateAsk).toBeUndefined();

		expect(onBeforeCall).not.toHaveBeenCalled();
		expect(target.onTextDelta).not.toHaveBeenCalled();
		expect(onApprovalRequest).not.toHaveBeenCalled();
		expect(onAskUser).not.toHaveBeenCalled();
		expect(order).toEqual([]);

		active = true;
		wrapped.onTextDelta("fresh");
		expect(onBeforeCall).toHaveBeenCalledTimes(1);
		expect(order).toEqual(["before", "target:onTextDelta"]);
	});

	it("supportsApproval / supportsQuestion 原样只读透传（不被包装成函数）", () => {
		const enabled = new ScopedAgentEventSink({
			...minimalSink(),
			supportsApproval: true,
			supportsQuestion: true,
		});
		expect(enabled.supportsApproval).toBe(true);
		expect(enabled.supportsQuestion).toBe(true);
		expect(typeof enabled.supportsApproval).toBe("boolean");
		expect(typeof enabled.supportsQuestion).toBe("boolean");

		const disabled = new ScopedAgentEventSink({
			...minimalSink(),
			supportsApproval: false,
			supportsQuestion: false,
		});
		expect(disabled.supportsApproval).toBe(false);
		expect(disabled.supportsQuestion).toBe(false);

		const bare = new ScopedAgentEventSink(minimalSink());
		expect(bare.supportsApproval).toBeUndefined();
		expect(bare.supportsQuestion).toBeUndefined();
		expect(typeof bare.supportsApproval).toBe("undefined");
		expect(typeof bare.supportsQuestion).toBe("undefined");

		// 只读：赋值应抛 TypeError
		expect(() => {
			(enabled as { supportsApproval?: boolean }).supportsApproval = false;
		}).toThrow(TypeError);
	});

	it("嵌套两层 ScopedAgentEventSink：外层 onBeforeCall + 内层 isActive 行为正确", async () => {
		let active = false;
		const order: string[] = [];
		const onAskUser = vi.fn(async () => ({ selected: ["x"] }));
		const target: AgentEventSink = {
			...minimalSink(),
			onTextDelta: vi.fn(() => order.push("target:onTextDelta")),
			onAskUser,
		};
		const inner = new ScopedAgentEventSink(target, {
			isActive: () => active,
			onBeforeCall: () => order.push("inner:before"),
		});
		const outer = new ScopedAgentEventSink(inner, {
			onBeforeCall: () => order.push("outer:before"),
		});

		// 外层已实现的可选方法会继续挂载；目标未实现的仍为 undefined
		expect(typeof outer.onAskUser).toBe("function");
		expect(outer.onApprovalRequest).toBeUndefined();
		expect(outer.onQuestionRequest).toBeUndefined();

		// 内层 isActive=false：外层 onBeforeCall 已触发，内层拦截且不触发内层 onBeforeCall / 目标
		outer.onTextDelta("blocked");
		expect(order).toEqual(["outer:before"]);
		expect(target.onTextDelta).not.toHaveBeenCalled();
		expect(outer.onAskUser?.("q-1", "blocked")).toBeUndefined();
		expect(onAskUser).not.toHaveBeenCalled();
		expect(order).toEqual(["outer:before", "outer:before"]);

		// 内层放行：外层 onBeforeCall → 内层 onBeforeCall → 目标
		order.length = 0;
		active = true;
		outer.onTextDelta("allowed");
		expect(order).toEqual(["outer:before", "inner:before", "target:onTextDelta"]);

		// 嵌套下异步返回值仍完整透传
		const result = await outer.onAskUser?.("q-2", "allowed");
		expect(result).toEqual({ selected: ["x"] });
		expect(onAskUser).toHaveBeenCalledWith("q-2", "allowed");

		// 目标未实现可选方法时，两层包装后仍严格 undefined
		const bareInner = new ScopedAgentEventSink(minimalSink());
		const bareOuter = new ScopedAgentEventSink(bareInner);
		expect(bareOuter.onApprovalRequest).toBeUndefined();
		expect(bareOuter.onQuestionRequest).toBeUndefined();
		expect(bareOuter.onAskUser).toBeUndefined();
	});
});
