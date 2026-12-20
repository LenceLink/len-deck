// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createChatScrollFsmState, type ChatScrollFsmState } from "../../web/src/components/chat-scroll-fsm";
import { useChatScroll, type UseChatScrollReturn } from "../../web/src/components/use-chat-scroll";
import { MessageList } from "../../web/src/components/MessageList.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import { KBD_DISMISS_HOLD_EVENT } from "../../web/src/hooks/useAppHostBridges";
import type { UiMessage, UiState } from "../../web/src/types.js";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * 桌面 + 移动端滚动回归矩阵环境参数。
 * 几何取值的约束：初始视口下最终回复完整落在底部视口内（stick-bottom），
 * 视口变矮后回复顶部高于新底部（若不抑制回复顶部停靠，就会被跳到回复开头并截断尾部）。
 */
interface ScrollEnv {
	label: string;
	touch: boolean;
	initialHeight: number;
	shrunkHeight: number;
	scrollHeight: number;
	replyDocTop: number;
	replyHeight: number;
}

const SCROLL_ENVS: ScrollEnv[] = [
	{
		label: "桌面端",
		touch: false,
		initialHeight: 800,
		shrunkHeight: 420,
		scrollHeight: 2400,
		replyDocTop: 1650,
		replyHeight: 700,
	},
	{
		label: "移动端触屏",
		touch: true,
		initialHeight: 844,
		shrunkHeight: 460,
		scrollHeight: 2600,
		replyDocTop: 1806,
		replyHeight: 700,
	},
];

const disposers: Array<() => void> = [];
function disposeAll() {
	while (disposers.length) {
		try {
			disposers.pop()!();
		} catch {}
	}
}

const finalReplyMessages = (): UiMessage[] =>
	[
		{ id: "u1", role: "user", content: [{ type: "text", text: "问题" }], timestamp: 1000 },
		{ id: "a1", role: "assistant", content: [{ type: "text", text: "最终回复" }], timestamp: 1100 },
	] as unknown as UiMessage[];

/** 仅含 thinking 的流式消息：findFinalReplyMessageId 返回 null，便于聚焦吸底跟随/自由浏览行为 */
const streamingThinkingMessages = (text: string): UiMessage[] =>
	[
		{ id: "u-s", role: "user", content: [{ type: "text", text: "开始" }], timestamp: 1000 },
		{ id: "a-s", role: "assistant", content: [{ type: "thinking", thinking: text }], timestamp: 1100 },
	] as unknown as UiMessage[];

// ---------------------------------------------------------------------------
// useChatScroll 直接驱动 harness（带真实浏览器式 scrollTop 钳位）
// ---------------------------------------------------------------------------

interface ScrollHarnessOpts {
	messages: UiMessage[];
	isStreaming?: boolean;
	fsmRef?: { current: ChatScrollFsmState };
	scrollHeight: number;
	clientHeight: number;
	finalReply?: { id: string; docTop: number; height: number } | null;
	conversationId?: string;
	sessionFile?: string | null;
	userPromptNonce?: number;
}

function mountScrollHarness(opts: ScrollHarnessOpts) {
	const roCallbacks = new Map<Element, ResizeObserverCallback[]>();
	class FakeResizeObserver {
		private cb: ResizeObserverCallback;
		constructor(cb: ResizeObserverCallback) {
			this.cb = cb;
		}
		observe(target: Element) {
			const arr = roCallbacks.get(target) ?? [];
			arr.push(this.cb);
			roCallbacks.set(target, arr);
		}
		unobserve(target: Element) {
			const arr = roCallbacks.get(target);
			if (!arr) return;
			const idx = arr.indexOf(this.cb);
			if (idx >= 0) arr.splice(idx, 1);
			if (!arr.length) roCallbacks.delete(target);
		}
		disconnect() {
			for (const [target, arr] of roCallbacks) {
				const idx = arr.indexOf(this.cb);
				if (idx >= 0) arr.splice(idx, 1);
				if (!arr.length) roCallbacks.delete(target);
			}
		}
	}
	vi.stubGlobal("ResizeObserver", FakeResizeObserver);

	const scrollEl = document.createElement("div");
	let scrollHeight = opts.scrollHeight;
	let clientHeight = opts.clientHeight;
	let scrollTop = 0;
	const writes: number[] = [];
	const maxTop = () => Math.max(0, scrollHeight - clientHeight);
	const clamp = () => {
		scrollTop = Math.max(0, Math.min(scrollTop, maxTop()));
	};
	Object.defineProperty(scrollEl, "scrollHeight", { get: () => scrollHeight, configurable: true });
	Object.defineProperty(scrollEl, "clientHeight", { get: () => clientHeight, configurable: true });
	Object.defineProperty(scrollEl, "scrollTop", {
		get: () => scrollTop,
		set: (v: number) => {
			writes.push(v);
			// 模拟浏览器：scrollTop 永远被钳位在 [0, scrollHeight - clientHeight]
			scrollTop = Math.max(0, Math.min(Number(v) || 0, maxTop()));
		},
		configurable: true,
	});
	scrollEl.getBoundingClientRect = () =>
		({
			top: 0,
			left: 0,
			right: 0,
			bottom: clientHeight,
			width: 0,
			height: clientHeight,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		}) as DOMRect;

	let msgEl: HTMLDivElement | null = null;
	if (opts.finalReply) {
		const reply = opts.finalReply;
		msgEl = document.createElement("div");
		msgEl.setAttribute("data-msg-id", reply.id);
		msgEl.getBoundingClientRect = () => {
			const top = reply.docTop - scrollTop;
			return {
				top,
				left: 0,
				right: 0,
				bottom: top + reply.height,
				width: 0,
				height: reply.height,
				x: 0,
				y: top,
				toJSON: () => ({}),
			} as DOMRect;
		};
		scrollEl.appendChild(msgEl);
	}

	let current: ScrollHarnessOpts = { ...opts };
	let latest: UseChatScrollReturn | null = null;
	function Harness() {
		const scrollRef = useRef<HTMLDivElement | null>(scrollEl);
		latest = useChatScroll({
			scrollRef,
			fsmRef: current.fsmRef,
			messages: current.messages,
			isStreaming: current.isStreaming,
			questions: [],
			conversationId: current.conversationId,
			sessionFile: current.sessionFile,
			userPromptNonce: current.userPromptNonce,
			hasEarlier: false,
			loadEarlier: () => {},
			scheduleActiveFromScroll: () => {},
		});
		return createElement("div");
	}

	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	const renderNow = () => act(() => root.render(createElement(Harness)));
	renderNow();

	let disposed = false;
	const triggerRO = () => {
		const cbs = roCallbacks.get(scrollEl) ?? [];
		act(() => {
			for (const cb of [...cbs]) cb([], {} as ResizeObserver);
		});
	};

	const handle = {
		scrollEl,
		msgEl,
		writes,
		get api() {
			return latest!;
		},
		get fsm() {
			return current.fsmRef?.current;
		},
		get scrollTop() {
			return scrollTop;
		},
		get scrollHeight() {
			return scrollHeight;
		},
		get clientHeight() {
			return clientHeight;
		},
		get maxTop() {
			return maxTop();
		},
		get gap() {
			return scrollHeight - scrollTop - clientHeight;
		},
		setScrollTop(v: number) {
			scrollTop = Math.max(0, Math.min(v, maxTop()));
		},
		/** 视口变矮（软键盘弹起）：浏览器不改 scrollTop（maxTop 变大），随后触发 RO */
		shrinkTo(h: number) {
			clientHeight = h;
			triggerRO();
		},
		/** 视口变高（软键盘收起）：浏览器先把 scrollTop 钳位到新 maxTop，再触发 RO */
		growTo(h: number) {
			clientHeight = h;
			clamp();
			triggerRO();
		},
		/** 只改可视高度（模拟 --kbd-dismiss-pad 压回布局），不触发 RO、不做浏览器钳位 */
		setClientHeightOnly(h: number) {
			clientHeight = h;
		},
		setScrollHeight(sh: number, fireRO = false) {
			scrollHeight = sh;
			clamp();
			if (fireRO) triggerRO();
		},
		triggerRO,
		dispatchKbdHold() {
			act(() => {
				window.dispatchEvent(new Event(KBD_DISMISS_HOLD_EVENT));
			});
		},
		wheel(deltaY: number, deltaX = 0, target: EventTarget = scrollEl) {
			act(() => {
				latest!.handleWheel({
					deltaY,
					deltaX,
					target,
					preventDefault() {},
					stopPropagation() {},
				} as any);
			});
		},
		touchStart(x: number, y: number, target: EventTarget = scrollEl) {
			act(() => {
				latest!.handleTouchStart({ touches: [{ clientX: x, clientY: y }], target } as any);
			});
		},
		touchMove(x: number, y: number, target: EventTarget = scrollEl) {
			act(() => {
				latest!.handleTouchMove({ touches: [{ clientX: x, clientY: y }], target } as any);
			});
		},
		touchEnd() {
			act(() => latest!.handleTouchEnd());
		},
		onScroll() {
			act(() => latest!.onScroll());
		},
		rerender(patch: Partial<ScrollHarnessOpts>) {
			current = { ...current, ...patch };
			renderNow();
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			act(() => root.unmount());
			container.remove();
		},
	};
	disposers.push(() => handle.dispose());
	return handle;
}

// ---------------------------------------------------------------------------
// 1. 视口变矮 / 软键盘收起恢复（桌面 + 移动端矩阵）
// ---------------------------------------------------------------------------

describe.each(SCROLL_ENVS)("chat-scroll 回归矩阵 [$label] — 视口变矮/软键盘恢复", (env) => {
	afterEach(() => {
		disposeAll();
		vi.unstubAllGlobals();
	});

	it("吸底态视口变矮（软键盘弹起）重贴底，保持底部且不跳回最终回复开头截断尾部", () => {
		const fsmRef = { current: createChatScrollFsmState() };
		const h = mountScrollHarness({
			messages: finalReplyMessages(),
			fsmRef,
			scrollHeight: env.scrollHeight,
			clientHeight: env.initialHeight,
			finalReply: { id: "a1", docTop: env.replyDocTop, height: env.replyHeight },
		});
		// 初始回复完整落在底部视口内 → 吸底且未启用回复顶部停靠
		expect(fsmRef.current.mode).toBe("stick-bottom");
		expect(h.gap).toBe(0);
		expect(h.scrollTop).toBe(env.scrollHeight - env.initialHeight);

		h.shrinkTo(env.shrunkHeight);

		expect(fsmRef.current.mode).toBe("stick-bottom");
		expect(h.gap).toBeLessThanOrEqual(1);
		expect(h.scrollTop).toBe(env.scrollHeight - env.shrunkHeight);
		// 最终回复尾部仍在视口内：没有跳回回复开头（docTop - 3）导致尾部被截断
		const replyBottomInViewport = env.replyDocTop + env.replyHeight - h.scrollTop;
		expect(replyBottomInViewport).toBeLessThanOrEqual(env.shrunkHeight);
		expect(h.scrollTop).toBeGreaterThan(env.replyDocTop);
	});

	it("非底部阅读态（pinned-reply-top / user-free）视口变矮不被拉走", () => {
		// 超长最终回复顶部停靠态
		const fsmPinned = { current: createChatScrollFsmState() };
		const pinned = mountScrollHarness({
			messages: finalReplyMessages(),
			isStreaming: true,
			fsmRef: fsmPinned,
			scrollHeight: env.scrollHeight,
			clientHeight: env.initialHeight,
			finalReply: {
				id: "a1",
				docTop: env.scrollHeight - env.initialHeight - 200,
				height: 400,
			},
		});
		expect(fsmPinned.current.mode).toBe("pinned-reply-top");
		const pinnedTop = pinned.scrollTop;
		pinned.shrinkTo(env.shrunkHeight);
		expect(fsmPinned.current.mode).toBe("pinned-reply-top");
		expect(pinned.scrollTop).toBe(pinnedTop);
		pinned.dispose();

		// 自由浏览态
		const fsmFree = { current: createChatScrollFsmState() };
		const free = mountScrollHarness({
			messages: finalReplyMessages(),
			fsmRef: fsmFree,
			scrollHeight: env.scrollHeight,
			clientHeight: env.initialHeight,
			finalReply: { id: "a1", docTop: env.replyDocTop, height: env.replyHeight },
		});
		free.wheel(-80);
		const freeTop = free.maxTop - 500;
		free.setScrollTop(freeTop);
		free.onScroll();
		expect(fsmFree.current.mode).toBe("user-free");
		free.shrinkTo(env.shrunkHeight);
		expect(fsmFree.current.mode).toBe("user-free");
		expect(free.scrollTop).toBe(freeTop);
		expect(free.api.stickBottom).toBe(false);
	});

	it("软键盘收起/视口高度恢复：吸底态同步补回 scrollTop，自由浏览态不被拉回底部", () => {
		// 吸底态：视口先拉高 → 浏览器钳位 scrollTop → --kbd-dismiss-pad 压回高度 → 同步事件补回
		const fsmStick = { current: createChatScrollFsmState() };
		const stick = mountScrollHarness({
			messages: finalReplyMessages(),
			fsmRef: fsmStick,
			scrollHeight: env.scrollHeight,
			clientHeight: env.initialHeight,
			finalReply: { id: "a1", docTop: env.replyDocTop, height: env.replyHeight },
		});
		expect(stick.gap).toBe(0);
		stick.growTo(env.initialHeight + 200);
		expect(stick.gap).toBe(0);
		expect(stick.scrollTop).toBe(env.scrollHeight - (env.initialHeight + 200));
		stick.setClientHeightOnly(env.initialHeight);
		expect(stick.gap).toBe(200);
		stick.dispatchKbdHold();
		expect(stick.gap).toBe(0);
		expect(stick.scrollTop).toBe(env.scrollHeight - env.initialHeight);
		expect(fsmStick.current.mode).toBe("stick-bottom");
		stick.dispose();

		// 自由浏览态：视口恢复与同步事件都不得把用户拉回底部
		const fsmFree = { current: createChatScrollFsmState() };
		const free = mountScrollHarness({
			messages: finalReplyMessages(),
			fsmRef: fsmFree,
			scrollHeight: env.scrollHeight,
			clientHeight: env.initialHeight,
			finalReply: { id: "a1", docTop: env.replyDocTop, height: env.replyHeight },
		});
		free.wheel(-80);
		const freeTop = free.maxTop - 500;
		free.setScrollTop(freeTop);
		free.onScroll();
		expect(fsmFree.current.mode).toBe("user-free");
		free.growTo(env.initialHeight + 200);
		free.setClientHeightOnly(env.initialHeight);
		free.dispatchKbdHold();
		expect(free.scrollTop).toBe(freeTop);
		expect(fsmFree.current.mode).toBe("user-free");
		expect(free.api.stickBottom).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// 2. 流式输出期（桌面 + 移动端矩阵）
// ---------------------------------------------------------------------------

describe.each(SCROLL_ENVS)("chat-scroll 回归矩阵 [$label] — 流式输出期", (env) => {
	afterEach(() => {
		disposeAll();
		vi.unstubAllGlobals();
	});

	it("吸底态流式增长自动跟随到底部（消息更新驱动 + RO 撑高驱动）", () => {
		const fsmRef = { current: createChatScrollFsmState() };
		const h = mountScrollHarness({
			messages: streamingThinkingMessages("第一段"),
			isStreaming: true,
			fsmRef,
			scrollHeight: env.scrollHeight,
			clientHeight: env.initialHeight,
		});
		expect(fsmRef.current.mode).toBe("stick-bottom");
		expect(h.gap).toBe(0);

		// 消息更新驱动（流式吐字到达）
		h.setScrollHeight(env.scrollHeight + 600);
		h.rerender({ messages: streamingThinkingMessages("第一段\n第二段流式增长") });
		expect(h.scrollTop).toBe(env.scrollHeight + 600 - env.initialHeight);
		expect(h.gap).toBe(0);
		expect(fsmRef.current.mode).toBe("stick-bottom");

		// RO 驱动（DOM 吐字撑高，messages 引用未变）
		h.setScrollHeight(env.scrollHeight + 1000, true);
		expect(h.scrollTop).toBe(env.scrollHeight + 1000 - env.initialHeight);
		expect(h.gap).toBe(0);
		expect(h.api.stickBottom).toBe(true);
	});

	it("自由浏览态流式增长保留锚点不抖动，不显示回底浮标", () => {
		const fsmRef = { current: createChatScrollFsmState() };
		const h = mountScrollHarness({
			messages: streamingThinkingMessages("第一段"),
			isStreaming: true,
			fsmRef,
			scrollHeight: env.scrollHeight,
			clientHeight: env.initialHeight,
		});
		h.wheel(-120);
		const anchor = h.maxTop - 500;
		h.setScrollTop(anchor);
		h.onScroll();
		expect(fsmRef.current.mode).toBe("user-free");
		expect(h.api.stickBottom).toBe(false);

		// 连续多轮流式增长（RO 撑高 + 消息更新），锚点位置保持不动
		for (const delta of [300, 600, 900]) {
			h.setScrollHeight(env.scrollHeight + delta, true);
			h.rerender({ messages: streamingThinkingMessages(`第一段+${delta}`) });
			expect(h.scrollTop).toBe(anchor);
			expect(fsmRef.current.mode).toBe("user-free");
			expect(h.api.stickBottom).toBe(false);
		}
		expect(h.gap).toBeGreaterThan(300);
	});
});

// ---------------------------------------------------------------------------
// 3. 横向滑动/横向滚轮（桌面 + 移动端矩阵）
// ---------------------------------------------------------------------------

describe.each(SCROLL_ENVS)("chat-scroll 回归矩阵 [$label] — 横向滑动隔离", (env) => {
	afterEach(() => {
		disposeAll();
		vi.unstubAllGlobals();
	});

	it("横向滑动/横向滚轮不误触发回底浮标、不破坏吸底态", () => {
		const fsmRef = { current: createChatScrollFsmState() };
		const h = mountScrollHarness({
			messages: streamingThinkingMessages("过程"),
			isStreaming: true,
			fsmRef,
			scrollHeight: env.scrollHeight,
			clientHeight: env.initialHeight,
		});
		const bottom = h.maxTop;
		expect(h.scrollTop).toBe(bottom);

		if (env.touch) {
			// 横向占优 → 锁横轴；锁轴后即便手指出现纵向抖动也不得判为上下滑
			h.touchStart(100, 300);
			h.touchMove(150, 303);
			h.touchMove(155, 345);
			h.touchEnd();
		} else {
			// 横向滚轮（deltaY=0）
			h.wheel(0, 140);
			// 可滚动内层（代码块）上的纵向滚轮由内层消费，也不得让外层脱离吸底
			const inner = document.createElement("pre");
			inner.className = "codemode-code";
			Object.defineProperty(inner, "scrollHeight", { value: 600, configurable: true });
			Object.defineProperty(inner, "clientHeight", { value: 120, configurable: true });
			Object.defineProperty(inner, "scrollTop", { value: 160, writable: true, configurable: true });
			h.scrollEl.appendChild(inner);
			h.wheel(-120, 0, inner);
			h.wheel(0, 140, inner);
		}

		expect(fsmRef.current.mode).toBe("stick-bottom");
		expect(h.api.escapedRef.current).toBe(false);
		expect(h.api.stickRef.current).toBe(true);
		expect(h.api.stickBottom).toBe(true);
		expect(h.scrollTop).toBe(bottom);

		// 吸底态未被破坏：后续流式增长继续自动跟随到底部
		h.setScrollHeight(env.scrollHeight + 400);
		h.rerender({ messages: streamingThinkingMessages("过程继续增长") });
		expect(h.scrollTop).toBe(h.maxTop);
		expect(fsmRef.current.mode).toBe("stick-bottom");
	});

	it("自由浏览态横向滑动不误触发回到底部/不被拉回底部", () => {
		const fsmRef = { current: createChatScrollFsmState() };
		const h = mountScrollHarness({
			messages: streamingThinkingMessages("过程"),
			isStreaming: true,
			fsmRef,
			scrollHeight: env.scrollHeight,
			clientHeight: env.initialHeight,
		});
		h.wheel(-120);
		const anchor = h.maxTop - 500;
		h.setScrollTop(anchor);
		h.onScroll();
		expect(fsmRef.current.mode).toBe("user-free");

		if (env.touch) {
			h.touchStart(100, 300);
			h.touchMove(160, 302);
			h.touchMove(165, 350);
			h.touchEnd();
		} else {
			h.wheel(0, 160);
		}

		expect(fsmRef.current.mode).toBe("user-free");
		expect(h.api.stickBottom).toBe(false);
		expect(h.scrollTop).toBe(anchor);
	});
});

// ---------------------------------------------------------------------------
// 4-6. MessageList 集成回归（工作小窗 / 横向滑动 / 切会话与首屏）
// ---------------------------------------------------------------------------

const emptyMap = new Map();

interface ClampedMetrics {
	get sh(): number;
	get ch(): number;
	get st(): number;
	get maxTop(): number;
	get gap(): number;
	setScrollHeight(v: number): void;
}

function defineClampedMetrics(el: HTMLElement, sh: number, ch: number, st: number): ClampedMetrics {
	const state = { sh, ch, st };
	const maxTop = () => Math.max(0, state.sh - state.ch);
	const clamp = () => {
		state.st = Math.max(0, Math.min(state.st, maxTop()));
	};
	Object.defineProperty(el, "scrollHeight", { get: () => state.sh, configurable: true });
	Object.defineProperty(el, "clientHeight", { get: () => state.ch, configurable: true });
	Object.defineProperty(el, "scrollTop", {
		get: () => state.st,
		set: (v: number) => {
			state.st = Math.max(0, Math.min(Number(v) || 0, maxTop()));
		},
		configurable: true,
	});
	clamp();
	return {
		get sh() {
			return state.sh;
		},
		get ch() {
			return state.ch;
		},
		get st() {
			return state.st;
		},
		get maxTop() {
			return maxTop();
		},
		get gap() {
			return state.sh - state.st - state.ch;
		},
		setScrollHeight(v: number) {
			state.sh = v;
			clamp();
		},
	};
}

interface MessageListHarnessOpts {
	conversationId?: string;
	sessionId?: string;
	sessionFile?: string | null;
	messages: UiMessage[];
	isStreaming?: boolean;
	userPromptNonce?: number;
}

function mountMessageList(opts: MessageListHarnessOpts) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root: Root = createRoot(container);
	let current: MessageListHarnessOpts = { ...opts };

	const render = () => {
		const state = {
			conversationId: current.conversationId ?? "conv-regression",
			sessionId: current.sessionId ?? "sess-regression",
			sessionFile: current.sessionFile ?? null,
			messages: current.messages,
			streamingMessage: null,
			isStreaming: current.isStreaming ?? false,
			turnTiming: { startedAt: 1000 },
			queue: { steering: [], followUp: [] },
		} as unknown as UiState;
		act(() =>
			root.render(
				createElement(
					LanguageProvider,
					null,
					createElement(MessageList, {
						state,
						liveOutputs: emptyMap,
						toolStatuses: emptyMap,
						toolsWrap: true,
						mergeWorkCluster: true,
						minimalNewChat: true,
						userPromptNonce: current.userPromptNonce,
					}),
				),
			),
		);
	};
	render();

	let disposed = false;
	const handle = {
		container,
		get messagesEl() {
			return container.querySelector<HTMLElement>(".messages")!;
		},
		get chip() {
			return container.querySelector<HTMLElement>(".scroll-bottom");
		},
		rerender(patch: Partial<MessageListHarnessOpts>) {
			current = { ...current, ...patch };
			render();
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			act(() => root.unmount());
			container.remove();
		},
	};
	disposers.push(() => handle.dispose());
	return handle;
}

const workClusterMessages = (thinkingText: string): UiMessage[] =>
	[
		{ id: "u-w", role: "user", content: [{ type: "text", text: "查看过程" }], timestamp: 1000 },
		{
			id: "a-w",
			role: "assistant",
			content: [
				{ type: "thinking", thinking: thinkingText },
				{ type: "toolCall", id: "tc-w", name: "bash", arguments: { command: "echo hi" } },
			],
			timestamp: 1100,
		},
	] as unknown as UiMessage[];

const dispatchTouch = (target: EventTarget, type: string, x: number, y: number) => {
	const ev = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(ev, "touches", {
		value: type === "touchend" || type === "touchcancel" ? [] : [{ clientX: x, clientY: y }],
		configurable: true,
	});
	target.dispatchEvent(ev);
};

describe("MessageList 集成回归矩阵 — 工作小窗内层滚动", () => {
	let root: Root | null = null;

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.spyOn(document, "hidden", "get").mockReturnValue(true);
		document.documentElement.dataset.theme = "light";
		document.documentElement.style.removeProperty("--flow-inline-stream");
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		vi.stubGlobal(
			"IntersectionObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		const origScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
		Object.defineProperty(Element.prototype, "scrollIntoView", {
			configurable: true,
			writable: true,
			value: vi.fn(),
		});
		(globalThis as { __restoreScrollIntoView?: () => void }).__restoreScrollIntoView = () => {
			if (origScrollIntoView) Object.defineProperty(Element.prototype, "scrollIntoView", origScrollIntoView);
			else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
		};
		vi.stubGlobal(
			"matchMedia",
			vi.fn().mockImplementation((query: string) => ({
				matches: false,
				media: query,
				onchange: null,
				addListener: vi.fn(),
				removeListener: vi.fn(),
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
				dispatchEvent: vi.fn(),
			})),
		);
		root = null;
	});

	afterEach(() => {
		disposeAll();
		root = null;
		(globalThis as { __restoreScrollIntoView?: () => void }).__restoreScrollIntoView?.();
		delete (globalThis as { __restoreScrollIntoView?: () => void }).__restoreScrollIntoView;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it.each([
		{ label: "桌面端滚轮", mode: "wheel" as const },
		{ label: "移动端触摸", mode: "touch" as const },
	])("$label：小窗上翻锁定外层，流式增高不拉回，滑回底部后恢复外层跟随", async ({ mode }) => {
		const list = mountMessageList({ messages: workClusterMessages("初始过程"), isStreaming: true });
		const outer = list.messagesEl;
		const workScroll = list.container.querySelector<HTMLElement>(".work-cluster-scroll")!;
		expect(outer).not.toBeNull();
		expect(workScroll).not.toBeNull();
		const outerM = defineClampedMetrics(outer, 1200, 600, 600);
		defineClampedMetrics(workScroll, 600, 300, 300);

		// 等过工作小窗自动吸底的 80ms 程序化滚动保护窗
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 120));
		});

		if (mode === "wheel") {
			act(() => {
				workScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
				workScroll.scrollTop = 0;
				workScroll.dispatchEvent(new Event("scroll"));
			});
		} else {
			act(() => {
				dispatchTouch(workScroll, "touchstart", 100, 200);
				dispatchTouch(workScroll, "touchmove", 100, 260);
				workScroll.scrollTop = 0;
				workScroll.dispatchEvent(new Event("scroll"));
			});
		}
		expect(list.chip, "小窗上翻后外层应显示回到底部浮标").not.toBeNull();
		expect(outerM.st, "外层阅读位置被锁定").toBe(600);

		// 流式正文持续增高：外层仍被小窗锁定，不得被自动拉到底部
		outerM.setScrollHeight(1800);
		list.rerender({ messages: workClusterMessages("初始过程\n流式正文持续增长"), isStreaming: true });
		expect(outerM.st).toBe(600);
		expect(list.chip).not.toBeNull();

		// 滑回小窗底部：恢复外层跟随并重新对齐到最新底部
		if (mode === "wheel") {
			act(() => {
				workScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }));
				workScroll.scrollTop = 300;
				workScroll.dispatchEvent(new Event("scroll"));
			});
		} else {
			act(() => {
				dispatchTouch(workScroll, "touchmove", 100, 150);
				workScroll.scrollTop = 300;
				workScroll.dispatchEvent(new Event("scroll"));
			});
			expect(list.chip, "触摸中尚未松手，浮标暂不消失").not.toBeNull();
			act(() => {
				dispatchTouch(workScroll, "touchend", 100, 150);
			});
		}
		expect(list.chip, "小窗滑回底部后浮标应消失").toBeNull();
		expect(outerM.st, "外层应恢复跟随并重新对齐到底部").toBe(1200);
		expect(outerM.gap).toBe(0);
	});

	it("小窗内横向滑动（代码块/表格）不脱离小窗吸底、不误显示回底浮标", async () => {
		const list = mountMessageList({ messages: workClusterMessages("过程内容"), isStreaming: true });
		const outer = list.messagesEl;
		const workScroll = list.container.querySelector<HTMLElement>(".work-cluster-scroll")!;
		expect(workScroll).not.toBeNull();
		const outerM = defineClampedMetrics(outer, 1200, 600, 600);
		defineClampedMetrics(workScroll, 600, 300, 300);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 120));
		});

		// 构造小窗内部可横向滚动的子容器（模拟代码块/宽表格）
		const hChild = document.createElement("div");
		hChild.style.overflowX = "auto";
		Object.defineProperty(hChild, "scrollWidth", { value: 900, configurable: true });
		Object.defineProperty(hChild, "clientWidth", { value: 220, configurable: true });
		workScroll.appendChild(hChild);

		act(() => {
			dispatchTouch(hChild, "touchstart", 100, 200);
			dispatchTouch(hChild, "touchmove", 170, 202);
			dispatchTouch(hChild, "touchmove", 180, 240);
			dispatchTouch(hChild, "touchend", 180, 240);
		});
		expect(list.chip, "横向滑动不应误显示回到底部浮标").toBeNull();
		expect(outerM.st).toBe(600);

		// 吸底态未被破坏：外层继续流式增长时自动跟随
		outerM.setScrollHeight(1600);
		list.rerender({ messages: workClusterMessages("过程继续增长"), isStreaming: true });
		expect(outerM.st).toBe(1000);
		expect(outerM.gap).toBe(0);
	});

	it("消息区横向滑动不误触发回底浮标、不破坏吸底态", () => {
		const list = mountMessageList({ messages: streamingThinkingMessages("过程"), isStreaming: true });
		const outer = list.messagesEl;
		const outerM = defineClampedMetrics(outer, 1200, 600, 600);
		act(() => {
			dispatchTouch(outer, "touchstart", 100, 300);
			dispatchTouch(outer, "touchmove", 170, 302);
			dispatchTouch(outer, "touchmove", 180, 350);
			dispatchTouch(outer, "touchend", 180, 350);
		});
		expect(list.chip).toBeNull();
		expect(outerM.st).toBe(600);

		// 吸底态未被破坏：流式增长继续跟随到底部
		outerM.setScrollHeight(1800);
		list.rerender({ messages: streamingThinkingMessages("过程继续增长"), isStreaming: true });
		expect(outerM.st).toBe(1200);
		expect(outerM.gap).toBe(0);
	});
});

describe.each(SCROLL_ENVS)("MessageList 集成回归矩阵 [$label] — 首屏与切会话直达底部", (env) => {
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.spyOn(document, "hidden", "get").mockReturnValue(true);
		document.documentElement.dataset.theme = "light";
		document.documentElement.style.removeProperty("--flow-inline-stream");
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		vi.stubGlobal(
			"IntersectionObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		const origScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
		Object.defineProperty(Element.prototype, "scrollIntoView", {
			configurable: true,
			writable: true,
			value: vi.fn(),
		});
		(globalThis as { __restoreScrollIntoView?: () => void }).__restoreScrollIntoView = () => {
			if (origScrollIntoView) Object.defineProperty(Element.prototype, "scrollIntoView", origScrollIntoView);
			else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
		};
		vi.stubGlobal(
			"matchMedia",
			vi.fn().mockImplementation((query: string) => ({
				matches: false,
				media: query,
				onchange: null,
				addListener: vi.fn(),
				removeListener: vi.fn(),
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
				dispatchEvent: vi.fn(),
			})),
		);
	});

	afterEach(() => {
		disposeAll();
		(globalThis as { __restoreScrollIntoView?: () => void }).__restoreScrollIntoView?.();
		delete (globalThis as { __restoreScrollIntoView?: () => void }).__restoreScrollIntoView;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("首屏异步补齐消息后直达底部且不显示回底浮标", () => {
		const list = mountMessageList({
			conversationId: `conv-first-${env.label}`,
			sessionId: "sess-first",
			messages: [],
		});
		const outer = list.messagesEl;
		const m = defineClampedMetrics(outer, env.initialHeight, env.initialHeight, 0);
		m.setScrollHeight(env.scrollHeight + 600);

		list.rerender({ messages: finalReplyMessages() });

		expect(m.st).toBe(env.scrollHeight + 600 - env.initialHeight);
		expect(m.gap).toBe(0);
		expect(list.chip).toBeNull();
	});

	it("从自由浏览态切换会话后直达新会话底部并隐藏浮标", () => {
		const list = mountMessageList({
			conversationId: `conv-a-${env.label}`,
			sessionId: "sess-a",
			sessionFile: "a.jsonl",
			messages: finalReplyMessages(),
		});
		const outer = list.messagesEl;
		const sh0 = env.scrollHeight + 600;
		const m = defineClampedMetrics(outer, sh0, env.initialHeight, sh0 - env.initialHeight);

		// 上滑脱离跟随进入自由浏览
		act(() => {
			outer.scrollTop = m.maxTop - 400;
			outer.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
			outer.dispatchEvent(new Event("scroll"));
		});
		expect(list.chip, "上滑后应显示回到底部浮标").not.toBeNull();

		const shB = env.scrollHeight + 1200;
		m.setScrollHeight(shB);
		list.rerender({
			conversationId: `conv-b-${env.label}`,
			sessionId: "sess-b",
			sessionFile: "b.jsonl",
			messages: finalReplyMessages(),
		});

		expect(m.st).toBe(shB - env.initialHeight);
		expect(m.gap).toBe(0);
		expect(list.chip).toBeNull();
	});
});
