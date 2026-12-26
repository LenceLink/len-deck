// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { createChatScrollFsmState, type ChatScrollFsmState } from "../../web/src/components/chat-scroll-fsm";
import { useChatScroll, type UseChatScrollReturn } from "../../web/src/components/use-chat-scroll";
import type { UiMessage } from "../../web/src/types";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type ROCallback = ResizeObserverCallback;

describe("useChatScroll — 视口变矮（软键盘弹起）滚动同步", () => {
	let container: HTMLDivElement | null = null;
	let root: ReturnType<typeof createRoot> | null = null;
	let roCallbacks: Map<Element, ROCallback>;

	class FakeResizeObserver {
		private cb: ROCallback;
		constructor(cb: ROCallback) {
			this.cb = cb;
		}
		observe(target: Element) {
			roCallbacks.set(target, this.cb);
		}
		unobserve(target: Element) {
			roCallbacks.delete(target);
		}
		disconnect() {
			for (const [target, cb] of roCallbacks) {
				if (cb === this.cb) roCallbacks.delete(target);
			}
		}
	}

	beforeEach(() => {
		roCallbacks = new Map();
		vi.stubGlobal("ResizeObserver", FakeResizeObserver);
	});

	afterEach(() => {
		if (root) act(() => root?.unmount());
		container?.remove();
		root = null;
		container = null;
		vi.unstubAllGlobals();
	});

	function mountHarness(opts: {
		messages: UiMessage[];
		isStreaming?: boolean;
		fsmRef?: { current: ChatScrollFsmState };
		withFinalReplyEl?: boolean;
		msgDocTop?: number;
		msgHeight?: number;
	}) {
		const scrollEl = document.createElement("div");
		const contentEl = document.createElement("div");
		let st = 0;
		let clientHeight = 600;
		let scrollHeight = 2000;
		Object.defineProperty(scrollEl, "scrollHeight", {
			get: () => scrollHeight,
			configurable: true,
		});
		Object.defineProperty(scrollEl, "clientHeight", {
			get: () => clientHeight,
			configurable: true,
		});
		Object.defineProperty(scrollEl, "scrollTop", {
			get: () => st,
			set: (v: number) => {
				st = v;
			},
			configurable: true,
		});
		scrollEl.getBoundingClientRect = () =>
			({ top: 0, left: 0, right: 0, bottom: clientHeight, width: 0, height: clientHeight, x: 0, y: 0 }) as DOMRect;

		let msgEl: HTMLDivElement | null = null;
		if (opts.withFinalReplyEl) {
			const docTop = opts.msgDocTop ?? 1200;
			const msgHeight = opts.msgHeight ?? 180;
			msgEl = document.createElement("div");
			msgEl.setAttribute("data-msg-id", "a1");
			msgEl.getBoundingClientRect = () => {
				const top = docTop - st;
				return {
					top,
					left: 0,
					right: 0,
					bottom: top + msgHeight,
					width: 0,
					height: msgHeight,
					x: 0,
					y: top,
				} as DOMRect;
			};
			scrollEl.appendChild(msgEl);
		}

		let latest: UseChatScrollReturn | null = null;
		function Harness() {
			const scrollRef = useRef<HTMLDivElement | null>(scrollEl);
			const contentRef = useRef<HTMLDivElement | null>(contentEl);
			latest = useChatScroll({
				scrollRef,
				contentRef,
				fsmRef: opts.fsmRef,
				messages: opts.messages,
				isStreaming: opts.isStreaming,
				questions: [],
				hasEarlier: false,
				loadEarlier: () => {},
				scheduleActiveFromScroll: () => {},
			});
			return createElement("div");
		}

		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		act(() => {
			root?.render(createElement(Harness));
		});
		return {
			get api() {
				return latest!;
			},
			getScrollTop: () => st,
			setScrollTop: (v: number) => {
				st = v;
			},
			scrollEl,
			msgEl,
			shrinkTo: (h: number) => {
				clientHeight = h;
				const cb = roCallbacks.get(scrollEl);
				expect(cb).toBeTypeOf("function");
				act(() => {
					cb?.([], {} as ResizeObserver);
				});
			},
			growContentTo: (sh: number) => {
				scrollHeight = sh;
				const cb = roCallbacks.get(contentEl);
				expect(cb).toBeTypeOf("function");
				act(() => {
					cb?.([], {} as ResizeObserver);
				});
			},
		};
	}

	const messages: UiMessage[] = [
		{ id: "u1", role: "user", content: [{ type: "text", text: "hello" }] } as unknown as UiMessage,
		{ id: "a1", role: "assistant", content: [{ type: "text", text: "long answer" }] } as unknown as UiMessage,
	];

	it("非底部停靠态（pinned-reply-top）视口变矮时不改 scrollTop，消息区不被顶走", () => {
		const fsmRef = { current: createChatScrollFsmState() };
		const h = mountHarness({ messages, isStreaming: true, fsmRef, withFinalReplyEl: true });
		expect(fsmRef.current.mode).toBe("pinned-reply-top");
		expect(h.getScrollTop()).toBe(1197);

		// 模拟当前最终回复节点失配（pinToBottom 会回退到底部）：旧逻辑会在视口变矮时把 scrollTop 拉到底部
		h.msgEl?.setAttribute("data-msg-id", "stale");
		h.shrinkTo(300);
		expect(h.getScrollTop()).toBe(1197);
		expect(fsmRef.current.mode).toBe("pinned-reply-top");
	});

	it("吸底态视口变矮时仍同步贴底", () => {
		const h = mountHarness({ messages: [] });
		// 键盘弹起前处于吸底位置（scrollHeight 2000 - clientHeight 600 = 1400）
		h.setScrollTop(1400);
		h.shrinkTo(300);
		// jsdom 假元素不做浏览器钳位，pinToBottom 写 scrollHeight(2000) 即证明已触发同步贴底
		expect(h.getScrollTop()).toBe(2000);
	});

	it("吸底态已完成回复因视口变矮超出视口时仍贴底，不跳回回复开头截断消息", () => {
		const fsmRef = { current: createChatScrollFsmState() };
		// 初始视口 600：回复占 1570..1970（400 高），整条可见 → 吸底（scrollTop 1400）
		const h = mountHarness({
			messages,
			fsmRef,
			withFinalReplyEl: true,
			msgDocTop: 1570,
			msgHeight: 400,
		});
		expect(fsmRef.current.mode).toBe("stick-bottom");
		// jsdom 假元素不做浏览器钳位：吸底写入 scrollHeight(2000)，浏览器实际为 2000 - 600 = 1400
		expect(h.getScrollTop()).toBe(2000);

		// 待回答问卷卡片出现使视口变矮到 300：回复超出视口，仍应走贴底（写 scrollHeight 2000），
		// 而不是重新启用顶部停靠跳到回复开头(1567)把尾部截断。
		h.shrinkTo(300);
		expect(h.getScrollTop()).toBe(2000);
		expect(fsmRef.current.mode).toBe("stick-bottom");
	});

	it("触屏移动端软键盘弹起（吸底态）：同步贴底不遮挡最新消息，且保留吸底态", () => {
		const origMatchMedia = window.matchMedia;
		const origInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
		const origUA = Object.getOwnPropertyDescriptor(navigator, "userAgent");
		let viewportH = 844;
		Object.defineProperty(window, "innerHeight", { configurable: true, get: () => viewportH });
		Object.defineProperty(navigator, "userAgent", {
			configurable: true,
			value: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/134.0.0.0 Mobile Safari/537.36",
		});
		(window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
			matches: q.includes("pointer: coarse") || q.includes("hover: none"),
			media: q,
			onchange: null,
			addListener: () => {},
			removeListener: () => {},
			addEventListener: () => {},
			removeEventListener: () => {},
			dispatchEvent: () => false,
		});
		try {
			const fsmRef = { current: createChatScrollFsmState() };
			const h = mountHarness({ messages: [], fsmRef });
			expect(fsmRef.current.mode).toBe("stick-bottom");
			// 弹起前贴底（scrollHeight 2000 - clientHeight 600 = 1400）
			h.setScrollTop(1400);
			// 模拟软键盘弹起：视口高度骤降 320px 且列表变矮，同步贴底保最新消息可见
			viewportH = 524;
			h.shrinkTo(280);
			expect(h.getScrollTop()).toBe(2000);
			expect(fsmRef.current.mode).toBe("stick-bottom");
		} finally {
			(window as unknown as { matchMedia: unknown }).matchMedia = origMatchMedia;
			if (origInnerHeight) Object.defineProperty(window, "innerHeight", origInnerHeight);
			if (origUA) Object.defineProperty(navigator, "userAgent", origUA);
		}
	});

	it("流式结束后底部 diff 卡片撑高内容时，吸底态同步贴底而不误触发回复顶部停靠", () => {
		const fsmRef = { current: createChatScrollFsmState() };
		// 初始视口 600、scrollHeight 2000：回复占 1430..1980（550 高），整条可见 → 吸底态
		const h = mountHarness({
			messages,
			isStreaming: false,
			fsmRef,
			withFinalReplyEl: true,
			msgDocTop: 1430,
			msgHeight: 550,
		});
		expect(fsmRef.current.mode).toBe("stick-bottom");
		expect(h.getScrollTop()).toBe(2000);

		// 模拟流式结束后底部 TurnDiffSummaryCard 异步出现，内容增高 60px（2000 -> 2060）：
		// 应直接同步贴底露出 diff 卡片，绝不误切入 pinned-reply-top 跳回回复开头(1427)。
		h.growContentTo(2060);
		expect(fsmRef.current.mode).toBe("stick-bottom");
		expect(h.getScrollTop()).toBe(2060);
	});
});
