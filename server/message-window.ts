import { randomUUID } from "node:crypto";
import type { EngineChromeSnapshot, ServerMessage, UiMessage, UiState } from "./protocol.js";

export const DEFAULT_HISTORY_WINDOW = 200;
export const DEFAULT_HISTORY_CHARS = 1_500_000;
export const DEFAULT_HISTORY_PAGE = DEFAULT_HISTORY_WINDOW;
export const MOBILE_VIEWPORT_MAX_WIDTH = 768;
export const MOBILE_HISTORY_WINDOW = 200;
export const MOBILE_HISTORY_CHARS = 900_000;
const MAX_PAGE = 2000;
export const MAX_CACHED_CONVERSATIONS = 8;

export interface LoadEarlierOptions {
	count?: number;
	all?: boolean;
	conversationId?: string;
	beforeId?: string;
	before?: number;
	historyGeneration?: string;
}

export interface MessageWindowConfig {
	windowSize: number;
	charBudget: number;
	pageSize: number;
}

const OFF_CONFIG: MessageWindowConfig = { windowSize: 0, charBudget: 0, pageSize: DEFAULT_HISTORY_PAGE };
const DEFAULT_CONFIG: MessageWindowConfig = {
	windowSize: DEFAULT_HISTORY_WINDOW,
	charBudget: DEFAULT_HISTORY_CHARS,
	pageSize: DEFAULT_HISTORY_PAGE,
};

export function readMessageWindowConfig(env: NodeJS.ProcessEnv): MessageWindowConfig {
	const raw = (env.PI_WEB_HISTORY_WINDOW ?? "").trim().toLowerCase();
	if (raw === "0" || raw === "off" || raw === "false" || raw === "no") return OFF_CONFIG;
	if (raw === "") return DEFAULT_CONFIG;
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) return DEFAULT_CONFIG;
	return { ...DEFAULT_CONFIG, windowSize: Math.floor(n) };
}

/** 按客户端视口自适应收敛消息窗口：移动端默认 200 条 / 900 KB，不放大服务端显式配置或关闭状态 */
export function resolveClientMessageWindowConfig(
	base: MessageWindowConfig,
	viewportWidth?: number,
): MessageWindowConfig {
	if (base.windowSize <= 0) return base;
	if (
		typeof viewportWidth === "number" &&
		Number.isFinite(viewportWidth) &&
		viewportWidth > 0 &&
		viewportWidth <= MOBILE_VIEWPORT_MAX_WIDTH
	) {
		return {
			windowSize: Math.min(base.windowSize, MOBILE_HISTORY_WINDOW),
			charBudget: base.charBudget > 0 ? Math.min(base.charBudget, MOBILE_HISTORY_CHARS) : MOBILE_HISTORY_CHARS,
			pageSize: Math.min(base.pageSize, MOBILE_HISTORY_WINDOW),
		};
	}
	return base;
}

export function computeWindowStart(prevStart: number, total: number, windowSize: number): number {
	if (windowSize <= 0) return 0;
	const tail = Math.max(0, total - windowSize);
	if (prevStart < 0) return tail;
	return Math.min(prevStart, tail);
}

export function estimateMessageChars(m: UiMessage, maxMediaFieldChars = Number.POSITIVE_INFINITY): number {
	let n = 0;
	const content = (m as { content?: readonly Record<string, unknown>[] }).content;
	if (Array.isArray(content)) {
		for (const b of content) {
			for (const k of ["text", "thinking", "argumentsText", "output", "command", "summary"]) {
				const v = b[k];
				if (typeof v === "string") n += v.length;
			}
			for (const k of ["dataUrl", "data"]) {
				const v = b[k];
				if (typeof v === "string") n += Math.min(v.length, maxMediaFieldChars);
			}
		}
	}
	const summary = (m as { summary?: unknown }).summary;
	if (typeof summary === "string") n += summary.length;
	return n;
}

/** 窗口预算中单张图片 base64 的折算上限，避免单张高清截图打穿移动端 900KB 预算把首屏砍成只剩 1 条 */
const MAX_WINDOW_MEDIA_FIELD_CHARS = 50_000;
/** 窗口起点落在 toolResult 上时，最多向前微调的条数上限，用于带入配对的 assistant(toolCall) 而不突破预算太多 */
const MAX_TOOL_PAIR_BACKTRACK = 10;

export function pickWindowStart(
	messages: readonly UiMessage[],
	cfg: Pick<MessageWindowConfig, "windowSize" | "charBudget">,
): number {
	const total = messages.length;
	if (cfg.windowSize <= 0) return 0;
	const byCount = Math.max(0, total - cfg.windowSize);
	let start = byCount;
	if (cfg.charBudget > 0) {
		let chars = 0;
		let i = total - 1;
		for (; i >= byCount; i--) {
			chars += estimateMessageChars(messages[i], MAX_WINDOW_MEDIA_FIELD_CHARS);
			if (chars > cfg.charBudget) {
				start = Math.min(total - 1, i + 1);
				break;
			}
		}
	}
	// 若起点恰好落在 toolResult 上，向前微调带入配对的 assistant(toolCall)，避免首屏顶部露出无头工具结果；
	// 窗口内已有可见消息时最多回退 MAX_TOOL_PAIR_BACKTRACK 条；若窗口内全是 toolResult（零可见消息），
	// 则突破条数上限继续向前找到最近一条非 toolResult 消息，防止长工具链导致首屏全白。
	if (start > 0 && messages[start]?.role === "toolResult") {
		let hasVisibleInWindow = false;
		for (let i = start; i < total; i++) {
			if (messages[i]?.role !== "toolResult") {
				hasVisibleInWindow = true;
				break;
			}
		}
		let back = start;
		const floor = hasVisibleInWindow ? Math.max(0, start - MAX_TOOL_PAIR_BACKTRACK) : 0;
		while (back > floor && messages[back]?.role === "toolResult") {
			back--;
		}
		if (messages[back]?.role !== "toolResult") {
			start = back;
		}
	}
	return start;
}

interface ConvWindow {
	full: UiMessage[];
	start: number;
	generation: string;
	ids: string[];
	/** 最近一次合并后的轻量状态（用于越窗降级全量 snapshot 时补回 delta 省略的 draft / turnDiffs） */
	lastLightState?: Omit<UiState, "messages" | "rev"> & { rev: number };
	/** 最近一次全量快照携带的 engineChrome（越窗降级时透传） */
	engineChrome?: EngineChromeSnapshot;
}

export class MessageWindowTap {
	private readonly convs = new Map<string, ConvWindow>();
	private lastConversationId = "";
	private scope = "";

	setScope(scope: string): void {
		if (this.scope === scope) return;
		this.scope = scope;
		this.convs.clear();
		this.lastConversationId = "";
	}

	constructor(
		private readonly send: (msg: ServerMessage) => void,
		private cfg: MessageWindowConfig,
	) {}

	/** 更新当前连接的消息窗口配置（如握手识别到移动端视口后收窄首屏载荷） */
	updateConfig(next: MessageWindowConfig): void {
		if (
			this.cfg.windowSize === next.windowSize &&
			this.cfg.charBudget === next.charBudget &&
			this.cfg.pageSize === next.pageSize
		) {
			return;
		}
		this.cfg = next;
		this.convs.clear();
		this.lastConversationId = "";
	}

	get enabled(): boolean {
		return this.cfg.windowSize > 0;
	}

	accept(msg: ServerMessage): void {
		if (!this.enabled) {
			this.send(msg);
			return;
		}
		if (msg.type === "snapshot") {
			const state = msg.state;
			const full = state.messages;
			const entry = this.entry(state.conversationId);
			this.updateBaseline(entry, full);
			const { messages: _omitMessages, ...lightState } = state;
			entry.lastLightState = lightState;
			if (msg.engineChrome !== undefined) entry.engineChrome = msg.engineChrome;
			this.lastConversationId = state.conversationId;
			this.send({
				...msg,
				state: {
					...state,
					messages: entry.start > 0 ? full.slice(entry.start) : full,
					historyStart: entry.start,
					historyTotal: full.length,
					historyGeneration: entry.generation,
				},
			});
			return;
		}
		if (msg.type === "snapshot_delta") {
			const entry = this.convs.get(msg.conversationId);
			if (!entry) {
				this.send(msg);
				return;
			}
			const replaceTail =
				typeof msg.replaceTail === "number" && Number.isInteger(msg.replaceTail) && msg.replaceTail > 0
					? msg.replaceTail
					: 0;
			const prevLight = entry.lastLightState;
			const mergedLight: Omit<UiState, "messages" | "rev"> & { rev: number } = {
				...msg.state,
				...(msg.state.draft === undefined && prevLight?.draft !== undefined ? { draft: prevLight.draft } : {}),
				...(msg.state.turnDiffs === undefined && prevLight?.turnDiffs !== undefined
					? { turnDiffs: prevLight.turnDiffs }
					: {}),
			};
			entry.lastLightState = mergedLight;
			const keepLen = Math.max(0, entry.full.length - replaceTail);
			const crossesWindowStart = replaceTail > 0 && keepLen < entry.start;
			if (replaceTail > 0 || msg.appended.length > 0) {
				const baseFull = replaceTail > 0 ? entry.full.slice(0, keepLen) : entry.full;
				const baseIds = replaceTail > 0 ? entry.ids.slice(0, keepLen) : entry.ids;
				entry.full = msg.appended.length > 0 ? baseFull.concat(msg.appended) : baseFull;
				entry.ids = msg.appended.length > 0 ? baseIds.concat(msg.appended.map((m) => m.id)) : baseIds;
			}
			this.lastConversationId = msg.conversationId;
			if (crossesWindowStart) {
				// 截尾越过客户端可见窗口起点时，安全降级为窗口化全量 snapshot，补回被 delta 省略的 draft / turnDiffs 与 engineChrome
				entry.start = pickWindowStart(entry.full, this.cfg);
				entry.generation = randomUUID();
				this.send({
					type: "snapshot",
					state: {
						...mergedLight,
						messages: entry.start > 0 ? entry.full.slice(entry.start) : entry.full,
						historyStart: entry.start,
						historyTotal: entry.full.length,
						historyGeneration: entry.generation,
					},
					...(entry.engineChrome ? { engineChrome: entry.engineChrome } : {}),
				});
				return;
			}
			this.send({
				...msg,
				state: {
					...msg.state,
					historyStart: entry.start,
					historyTotal: entry.full.length,
					historyGeneration: entry.generation,
				},
			});
			return;
		}
		this.send(msg);
	}

	rehydrate(convId: string, full: UiMessage[], start?: number): void {
		const entry = this.entry(convId);
		const fresh = entry.start < 0;
		this.updateBaseline(entry, full);
		if (fresh && start !== undefined && Number.isFinite(start) && start >= 0) {
			entry.start = Math.min(full.length, start);
		}
	}

	loadEarlier(
		countOrOpts?: number | LoadEarlierOptions,
		all?: boolean,
		conversationId?: string,
		beforeId?: string,
		before?: number,
	): boolean {
		const opts: LoadEarlierOptions =
			typeof countOrOpts === "object" && countOrOpts !== null
				? countOrOpts
				: { count: countOrOpts, all, conversationId, beforeId, before };

		const convId = opts.conversationId || this.lastConversationId;
		const entry = convId ? this.convs.get(convId) : undefined;
		if (!entry || !convId) return false;

		const total = entry.full.length;
		const beforeInRange =
			opts.before !== undefined && Number.isInteger(opts.before) && opts.before >= 0 && opts.before <= total;
		let anchor: number | undefined;
		if (opts.beforeId !== undefined) {
			if (beforeInRange && entry.full[opts.before!]?.id === opts.beforeId) {
				// 优先按 (before, beforeId) 精确核对，兼容历史会话存在重复消息 ID 时避免 findIndex 命中更早的同名条目
				anchor = opts.before;
			} else {
				anchor = entry.full.findIndex((m) => m.id === opts.beforeId);
			}
		}
		const invalid =
			(opts.historyGeneration !== undefined && opts.historyGeneration !== entry.generation) ||
			anchor === -1 ||
			(opts.before !== undefined && !beforeInRange) ||
			(anchor !== undefined && opts.before !== undefined && anchor !== opts.before);
		if (invalid) {
			this.send({
				type: "earlier_messages",
				conversationId: convId,
				messages: [],
				historyStart: entry.start,
				historyTotal: total,
				historyGeneration: entry.generation,
				beforeId: opts.beforeId,
				before: opts.before,
				resyncRequired: true,
			});
			return true;
		}
		let end = entry.start >= 0 ? entry.start : total;
		if (anchor !== undefined) {
			end = anchor;
		} else if (typeof opts.before === "number" && Number.isFinite(opts.before) && opts.before >= 0) {
			end = Math.min(total, opts.before);
		}

		const page = opts.all ? end : Math.min(MAX_PAGE, Math.max(1, Math.floor(opts.count ?? this.cfg.pageSize) || 1));
		const start = opts.all ? 0 : Math.max(0, end - page);
		const messages = start < end ? entry.full.slice(start, end) : [];
		entry.start = Math.min(entry.start, start);
		this.send({
			type: "earlier_messages",
			conversationId: convId,
			messages,
			historyStart: start,
			historyTotal: total,
			historyGeneration: entry.generation,
			beforeId: entry.full[end]?.id,
			before: end,
		});
		return true;
	}

	private updateBaseline(entry: ConvWindow, full: UiMessage[]): void {
		const rewritten = entry.ids.length > full.length || entry.ids.some((id, i) => full[i]?.id !== id);
		if (rewritten) entry.generation = randomUUID();
		if (entry.start < 0 || rewritten) entry.start = pickWindowStart(full, this.cfg);
		entry.full = full;
		entry.ids = full.map((m) => m.id);
	}

	private entry(convId: string): ConvWindow {
		const hit = this.convs.get(convId);
		if (hit) {
			this.convs.delete(convId);
			this.convs.set(convId, hit);
			return hit;
		}
		const created: ConvWindow = { full: [], start: -1, generation: randomUUID(), ids: [] };
		this.convs.set(convId, created);
		while (this.convs.size > MAX_CACHED_CONVERSATIONS) {
			const oldest = this.convs.keys().next();
			if (oldest.done) break;
			this.convs.delete(oldest.value);
		}
		return created;
	}
}
