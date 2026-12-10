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
import type { HookObservation, HookObservationSink, HookPhase, HookSource } from "../contracts/hook-events.js";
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
	// pi 扩展事件：默认仅展示低频决策/拦截事件；`context` 仅在新增 `<SYSTEM_MESSAGE>` 注入时记录，
	// `tool_result` 等高频改写事件默认不展示，避免长工具链刷屏。
	"context",
	"tool_call",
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

/**
 * pi 扩展 handlers 的最小形状（只依赖 SDK 的结构，不 import SDK 运行时，
 * 以满足 `server/domains/*` 不得反向引用引擎实现的守卫）。
 */
export interface ObservableExtension {
	path: string;
	hidden?: boolean;
	handlers: Map<string, Array<(...args: unknown[]) => Promise<unknown>>>;
}

/**
 * 有界观测记录器：第 2 步只做服务端记录（不进 UI、不进上下文），
 * 第 3 步由各引擎薄层从对应会话的记录器读取并渲染成 UI-only 伪工具消息。
 */
export interface HookObservationRecorder extends HookObservationSink {
	readonly entries: readonly HookObservation[];
	clear(): void;
}

export function createHookObservationRecorder(capacity = 256): HookObservationRecorder {
	const entries: HookObservation[] = [];
	return {
		entries,
		onHookObservation(observation) {
			entries.push(observation);
			// 超出容量时丢最旧，保持有界
			if (entries.length > capacity) entries.splice(0, entries.length - capacity);
		},
		clear() {
			entries.length = 0;
		},
	};
}

/** 进程级默认记录器：`observeExtensionHooks` 不传 sink 时使用，避免各引擎重复建实例。 */
export const defaultHookObservationRecorder = createHookObservationRecorder();

/**
 * 按会话隔离的观测仓：会话创建时 `recorderFor(id)` 取一个记录器，
 * 会话销毁时 `drop(id)` 释放，避免不同会话的 hook 互相串台与内存泄漏。
 */
export class HookObservationStore {
	private readonly byConversation = new Map<string, HookObservationRecorder>();

	constructor(private readonly capacity = 256) {}

	recorderFor(conversationId: string): HookObservationRecorder {
		let recorder = this.byConversation.get(conversationId);
		if (!recorder) {
			recorder = createHookObservationRecorder(this.capacity);
			this.byConversation.set(conversationId, recorder);
		}
		return recorder;
	}

	entriesFor(conversationId: string): readonly HookObservation[] {
		return this.byConversation.get(conversationId)?.entries ?? [];
	}

	/** 该会话的 UI-only hook 伪工具消息（默认关闭时恒为空数组）。 */
	uiMessagesFor(conversationId: string): UiMessage[] {
		return buildHookUiMessagesFromObservations(this.entriesFor(conversationId));
	}

	/**
	 * 把 UI-only hook 消息按触发时间戳插入到对应轮次的工具调用流位置。
	 * 元素引用保持不变（不影响增量快照的 `prev[i] === cur[i]` 判定）；
	 * 无观测时直接返回原数组，不产生额外分配。
	 */
	withUiMessages(base: UiMessage[], conversationId: string): UiMessage[] {
		const observations = this.entriesFor(conversationId);
		if (observations.length === 0) return base;
		return mergeHookObservationsIntoMessages(base, observations);
	}

	drop(conversationId: string): void {
		this.byConversation.delete(conversationId);
	}

	clear(): void {
		this.byConversation.clear();
	}
}

/** pi 薄层使用的进程级观测仓：按会话隔离，开关关闭时始终为空、不占内存。 */
export const piHookObserver = new HookObservationStore();

/** 格式化单条 hook 观测在 UI 工具结果卡片中的展示正文 */
function formatObservationBody(o: HookObservation): string {
	const header = o.origin ? `${o.origin} · ${o.event}` : o.event;
	if (o.detail) return `${header}\n${o.detail}`;
	return [header, o.summary].filter(Boolean).join(" — ");
}

/**
 * 把一个会话的 hook 观测渲染成 UI-only 伪工具消息对（`hook` 工具调用 + 工具结果）。
 *
 * **不写会话、不进模型上下文**：返回值由调用方合并到 UI 消息列表即可。
 * id 前缀 `pi-hook-` 供后续需要时辨识与去重。
 */
export function buildHookUiMessagesFromObservations(observations: readonly HookObservation[]): UiMessage[] {
	const out: UiMessage[] = [];
	for (let i = 0; i < observations.length; i++) {
		const o = observations[i];
		out.push(
			...buildHookUiMessages("pi-hook", i * 2, { hookEvent: o.event, message: formatObservationBody(o) }, o.timestamp),
		);
	}
	return out;
}

/** 聚合同一插槽内的多条 hook 观测为单张卡片，避免同一位置连续堆叠多条 hook。 */
function buildMergedSlotMessages(slotIndex: number, list: readonly HookObservation[]): UiMessage[] {
	// 同插槽内按 (event, origin, body) 去重，保留最后一条
	const deduped: HookObservation[] = [];
	const seenKey = new Map<string, number>();
	for (const o of list) {
		const key = `${o.event}|${o.origin ?? ""}|${o.detail ?? o.summary}`;
		const prevIdx = seenKey.get(key);
		if (prevIdx !== undefined) {
			deduped[prevIdx] = o;
		} else {
			seenKey.set(key, deduped.length);
			deduped.push(o);
		}
	}
	if (deduped.length === 1) {
		const o = deduped[0];
		return buildHookUiMessages(
			"pi-hook",
			slotIndex * 2,
			{ hookEvent: o.event, message: formatObservationBody(o) },
			o.timestamp,
		);
	}
	// 汇总事件标题：如 `context ×2` 或 `context, tool_call`
	const counts = new Map<string, number>();
	for (const o of deduped) counts.set(o.event, (counts.get(o.event) ?? 0) + 1);
	const hookEvent = [...counts.entries()].map(([ev, n]) => (n > 1 ? `${ev} ×${n}` : ev)).join(", ");
	const message = deduped.map(formatObservationBody).join("\n\n---\n\n");
	const ts = deduped[deduped.length - 1].timestamp;
	return buildHookUiMessages("pi-hook", slotIndex * 2, { hookEvent, message }, ts);
}

/**
 * 按触发时间戳把 hook 观测归位到对应轮次（跳过紧邻的 `toolResult` 避免拆散工具调用配对）。
 * 落入同一插槽的多条 hook 自动去重并聚合为 1 张卡片，杜绝连续堆叠刷屏。
 * 若基础消息无时间戳或 hook 晚于全部消息，则追加到末尾。
 */
function mergeHookObservationsIntoMessages(base: UiMessage[], observations: readonly HookObservation[]): UiMessage[] {
	const buckets = new Map<number, HookObservation[]>();
	const tail: HookObservation[] = [];
	for (let i = 0; i < observations.length; i++) {
		const o = observations[i];
		// 找到第一条晚于该 hook 且不是 toolResult 的消息，插在其之前（自然归入同一轮 work 块）
		let insertAt = -1;
		for (let j = 0; j < base.length; j++) {
			const msg = base[j];
			if (msg.role === "toolResult") continue;
			if (typeof msg.timestamp === "number" && msg.timestamp > o.timestamp) {
				insertAt = j;
				break;
			}
		}
		if (insertAt === -1) {
			tail.push(o);
		} else {
			let list = buckets.get(insertAt);
			if (!list) {
				list = [];
				buckets.set(insertAt, list);
			}
			list.push(o);
		}
	}
	if (buckets.size === 0) return tail.length > 0 ? base.concat(buildMergedSlotMessages(0, tail)) : base;
	const merged: UiMessage[] = [];
	let slotIdx = 0;
	for (let j = 0; j < base.length; j++) {
		const before = buckets.get(j);
		if (before && before.length > 0) {
			merged.push(...buildMergedSlotMessages(slotIdx++, before));
		}
		merged.push(base[j]);
	}
	if (tail.length > 0) merged.push(...buildMergedSlotMessages(slotIdx++, tail));
	return merged;
}

/** pi 侧 hook 观测开关：默认开启；显式设置 `PI_WEB_HOOK_OBSERVE=0/false/off/no` 时关闭。 */
export function isHookObservationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = String(env.PI_WEB_HOOK_OBSERVE ?? "")
		.trim()
		.toLowerCase();
	if (!raw) return true;
	return !(raw === "0" || raw === "false" || raw === "off" || raw === "no");
}

/** 从单条 SDK 消息对象中提取原始纯文本（保留 `<SYSTEM_MESSAGE>` 标签供上层判定） */
function extractRawTextFromSdkMessage(msg: unknown): string {
	if (!msg || typeof msg !== "object") return "";
	const content = (msg as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((b): b is { type?: unknown; text?: unknown } => Boolean(b && typeof b === "object"))
			.filter((b) => b.type === "text" && typeof b.text === "string")
			.map((b) => b.text as string)
			.join("\n");
	}
	return "";
}

/** 去除 `<SYSTEM_MESSAGE>` 外壳标签 */
function stripSystemMessageTag(raw: string): string {
	return raw
		.replace(/^\s*<SYSTEM_MESSAGE>\s*/i, "")
		.replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, "")
		.trim();
}

/** 从单条 SDK 消息对象中提取纯文本，并去除 `<SYSTEM_MESSAGE>` 外壳标签 */
function extractTextFromSdkMessage(msg: unknown): string {
	return stripSystemMessageTag(extractRawTextFromSdkMessage(msg));
}

/** 从 `context` 等返回 `{ messages }` 的 hook 结果中提取新增注入的文本 */
function extractInjectedMessagesText(
	resultMessages: unknown[],
	args: readonly unknown[],
	requireSystemMessageTag = false,
): string | undefined {
	const firstArg = args[0];
	const inputMessages =
		firstArg && typeof firstArg === "object" && Array.isArray((firstArg as { messages?: unknown }).messages)
			? ((firstArg as { messages: unknown[] }).messages as unknown[])
			: undefined;
	// 仅考察新增追加的消息；`context` 仅替换/裁剪历史消息（长度未增）不视为系统提醒注入
	const added =
		inputMessages && resultMessages.length > inputMessages.length
			? resultMessages.slice(inputMessages.length)
			: requireSystemMessageTag
				? []
				: resultMessages.slice(-1);
	const texts = added
		.map((m) => {
			const raw = extractRawTextFromSdkMessage(m);
			if (requireSystemMessageTag && !/<SYSTEM_MESSAGE>/i.test(raw)) return "";
			return stripSystemMessageTag(raw);
		})
		.filter(Boolean);
	if (texts.length === 0) return undefined;
	return texts.join("\n\n");
}

/** 观测摘要：把 handler 返回值压成摘要与可选详情，避免整包 JSON 进日志/存储。 */
function summarizeHandlerResult(
	result: unknown,
	args: readonly unknown[] = [],
	event?: string,
): { summary: string; detail?: string; mutated: boolean } {
	if (result === undefined || result === null) return { summary: "", mutated: false };
	if (typeof result === "object") {
		const r = result as Record<string, unknown>;
		if (r.block === true) {
			const reason = String(r.reason ?? "").trim();
			return {
				summary: `block: ${reason.slice(0, 200)}`,
				...(reason.length > 200 ? { detail: `block: ${reason}` } : {}),
				mutated: true,
			};
		}
		if (Array.isArray(r.messages)) {
			// `context` 每次模型请求都触发：仅当新增注入 `<SYSTEM_MESSAGE>` 时上屏，纯上下文裁剪/替换不刷屏
			if (event === "context") {
				const injected = extractInjectedMessagesText(r.messages, args, true);
				if (!injected) return { summary: "", mutated: false };
				return { summary: injected.slice(0, 200), detail: injected, mutated: true };
			}
			const injected = extractInjectedMessagesText(r.messages, args);
			return {
				summary: injected ? injected.slice(0, 200) : `messages ×${r.messages.length}`,
				...(injected ? { detail: injected } : {}),
				mutated: true,
			};
		}
		if (typeof r.systemPrompt === "string") return { summary: "systemPrompt 改写", mutated: true };
		if (r.message && typeof r.message === "object") {
			const msgText = extractTextFromSdkMessage(r.message);
			if (msgText) {
				return { summary: msgText.slice(0, 200), detail: msgText, mutated: true };
			}
		}
		if (r.cancel === true) return { summary: "cancel", mutated: true };
		try {
			const json = JSON.stringify(r);
			return { summary: json.length > 200 ? `${json.slice(0, 200)}…` : json, mutated: true };
		} catch {
			return { summary: "[unserializable result]", mutated: true };
		}
	}
	return { summary: String(result).slice(0, 200), mutated: true };
}

/**
 * 给 pi 扩展的 handlers 包一层**只读**观测 wrapper（pi 薄层用）。
 *
 * 不变量（任一条被破坏都会影响 pi 现有功能，故单测逐条锁死）：
 * 1. 返回值与入参逐字透传：wrapper 不改 `args`、不改 handler 返回值、不吞异常；
 * 2. 观测自身整体 try/catch，失败静默降级为「不观测」，绝不向 runner 抛错
 *    （抛错会被 SDK 记成扩展错误，污染 `onError` 语义）；
 * 3. **新建 Map 与数组**，不原地替换元素 —— SDK `pi.on()` 的退订靠
 *    `handlers.indexOf(registeredHandler)`，原地替换会让扩展退订失效；
 * 4. 只观测非内部扩展：pi-web-ui 自己注入的 `<inline:…>` / `<builtin:…>` / `hidden`
 *    扩展跳过，避免自观测刷屏；
 * 5. 开关关闭时原样返回，连 wrapper 都不创建。
 */
export function observeExtensionHooks<T extends ObservableExtension>(
	extensions: readonly T[],
	sink: HookObservationSink = defaultHookObservationRecorder,
	options: { enabled?: boolean; policy?: (event: string) => boolean; buffer?: HookObservationBuffer } = {},
): T[] {
	const enabled = options.enabled ?? isHookObservationEnabled();
	if (!enabled) return [...extensions];
	const buffer = options.buffer ?? new HookObservationBuffer();

	return extensions.map((ext) => {
		// 内部扩展（pi-web-ui 注入 / SDK 内置）不观测
		if (ext.hidden || ext.path.startsWith("<inline:") || ext.path.startsWith("<builtin:")) return ext;
		const handlers = new Map<string, Array<(...args: unknown[]) => Promise<unknown>>>();
		for (const [event, list] of ext.handlers) {
			if (!shouldSurfaceHook(event, options.policy)) {
				handlers.set(event, [...list]);
				continue;
			}
			handlers.set(
				event,
				list.map((handler) => {
					const observed = async (...args: unknown[]): Promise<unknown> => {
						let result: unknown;
						try {
							result = await handler(...args);
						} catch (err) {
							// handler 自身的异常必须原样抛给 runner，观测不得吞掉
							throw err;
						}
						try {
							const { summary, detail, mutated } = summarizeHandlerResult(result, args, event);
							// 只记录真正生效（拦截 / 改写 / 注入）的 hook，避免无返回放行刷屏
							if (mutated) {
								const observation = createHookObservation({
									id: `${ext.path}|${event}|${Date.now()}`,
									source: "pi-extension",
									event,
									origin: ext.path,
									phase:
										event === "tool_call" || event === "before_agent_start" || event === "input" || event === "context"
											? "before"
											: "after",
									summary,
									...(detail !== undefined ? { detail } : {}),
									mutated,
								});
								if (buffer.accept(observation)) sink.onHookObservation(observation);
							}
						} catch {
							// 观测失败静默降级，绝不影响 handler 结果与 pi 行为
						}
						return result;
					};
					return observed;
				}),
			);
		}
		return { ...ext, handlers };
	});
}
