/**
 * 跨引擎 Hook 观测共享域（4.x 下沉）：把各引擎「hook 触发了什么、注入了什么」
 * 归一化成同一份纯数据与同一套 UI 伪工具消息，供 pi / universal / dsh 复用。
 *
 * 现状来源（实测）：
 * - agy：hook 脚本 stdout 由 agy CLI 自己注入 transcript，形如
 *   `The following system message was injected by a <X> hook: …`；
 * - pi：SDK 扩展 `pi.on(event, handler)`，不落转录，需旁路观测；
 * - claude / codex：原生 CLI hook spool（`server/native-cli-session.ts`）。
 *
 * 本域只出纯数据、不 import 任何引擎实现（守卫见 `tests/unit/arch-boundaries.test.ts`），
 * 由各引擎薄层负责投递到各自的 wire 通道。
 */
import type { HookObservation, HookPhase, HookSource } from "../contracts/hook-events.js";
import type { UiMessage } from "../protocol.js";

/** 伪工具名：前端 `web/src/tool-args.ts` 已按该名字渲染 `Hook · <event>` 标题 */
export const HOOK_TOOL_NAME = "hook";

/** transcript 中 hook 注入消息的识别正则（agy / claude / codex 共用同一措辞） */
const HOOK_INJECT_RE =
	/The following system message was injected by a ([A-Za-z0-9_.-]+) hook:\s*([\s\S]*?)(?:\s*<\/SYSTEM_MESSAGE>|$)/i;

/** 从 transcript 的系统消息里提取 hook 注入内容；非 hook 注入一律返回 null。 */
export function extractHookSystemMessage(content: unknown): { hookEvent: string; message: string } | null {
	if (typeof content !== "string" || !content.trim()) return null;
	const match = content.match(HOOK_INJECT_RE);
	if (!match) return null;
	const hookEvent = match[1].trim();
	const message = match[2].trim();
	if (!hookEvent || !message) return null;
	return { hookEvent, message };
}

/**
 * 默认展示白名单：只有「会改变后续行为」的 hook 才进 UI。
 * 高频只读事件（`context` 每次模型请求、`tool_execution_update` 流式、`before_provider_request`）
 * 默认不展示，否则会刷屏；需要时由调用方传入自定义策略覆盖。
 */
const DEFAULT_SURFACED_EVENTS: ReadonlySet<string> = new Set([
	// pi 扩展事件
	"tool_call",
	"tool_result",
	"before_agent_start",
	"session_before_compact",
	"input",
	// agy / claude / codex 脚本 hook 事件
	"PreToolUse",
	"PostToolUse",
	"PermissionRequest",
	"PreInvocation",
	"PostInvocation",
	"UserPromptSubmit",
	"SessionStart",
	"Stop",
]);

export function shouldSurfaceHook(event: string, policy?: (event: string) => boolean): boolean {
	if (policy) return policy(event);
	return DEFAULT_SURFACED_EVENTS.has(event);
}

/**
 * 构造 Hook 注入事件的工具调用 + 工具结果消息对，
 * 使其自然嵌入当前轮次的工作流时间线并支持折叠查看。
 *
 * 产物与改造前 `server/universal/agy-session-sync.ts` 的私有实现逐字段一致
 * （golden 断言见 `tests/unit/hook-observer-domain.test.ts`）。
 */
export function buildHookUiMessages(
	idPrefix: string,
	stepIdx: number,
	hook: { hookEvent: string; message: string },
	ts: number,
): UiMessage[] {
	const callId = `${idPrefix}-hook-tc-${stepIdx}`;
	const args = { hook: hook.hookEvent };
	return [
		{
			id: `${idPrefix}-hook-a-${stepIdx}`,
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: callId,
					name: HOOK_TOOL_NAME,
					arguments: args,
					argumentsText: JSON.stringify(args, null, 2),
				},
			],
			timestamp: ts,
		},
		{
			id: `${idPrefix}-hook-tr-${stepIdx}`,
			role: "toolResult",
			toolCallId: callId,
			content: [{ type: "text", text: hook.message }],
			isError: false,
			timestamp: ts,
		},
	];
}

/** 构造一条归一化 hook 观测记录（各引擎薄层据此投递）。 */
export function createHookObservation(opts: {
	id: string;
	source: HookSource;
	event: string;
	phase: HookPhase;
	summary: string;
	origin?: string;
	detail?: string;
	mutated?: boolean;
	timestamp?: number;
}): HookObservation {
	return {
		id: opts.id,
		source: opts.source,
		event: opts.event,
		phase: opts.phase,
		summary: opts.summary,
		...(opts.origin ? { origin: opts.origin } : {}),
		...(opts.detail !== undefined ? { detail: opts.detail } : {}),
		...(opts.mutated !== undefined ? { mutated: opts.mutated } : {}),
		timestamp: opts.timestamp ?? Date.now(),
	};
}

/**
 * 有界去重缓冲：同一 `(source, origin, event, phase)` 在窗口内只保留最新一条，
 * 防止同一 hook 被重复投递或高频触发时撑爆 UI 与存储。
 */
export class HookObservationBuffer {
	private readonly seen = new Map<string, number>();

	constructor(
		private readonly capacity = 128,
		private readonly windowMs = 1000,
	) {}

	/** 返回 true 表示应当发射；false 表示窗口内重复，丢弃。 */
	accept(observation: HookObservation): boolean {
		const key = `${observation.source}|${observation.origin ?? ""}|${observation.event}|${observation.phase}`;
		const last = this.seen.get(key);
		if (last !== undefined && observation.timestamp - last < this.windowMs) return false;
		this.seen.set(key, observation.timestamp);
		if (this.seen.size > this.capacity) {
			// 淘汰最旧键，保持有界
			let oldestKey: string | undefined;
			let oldestAt = Number.POSITIVE_INFINITY;
			for (const [k, at] of this.seen) {
				if (at < oldestAt) {
					oldestAt = at;
					oldestKey = k;
				}
			}
			if (oldestKey !== undefined) this.seen.delete(oldestKey);
		}
		return true;
	}

	clear(): void {
		this.seen.clear();
	}
}
