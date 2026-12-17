// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { createChatScrollFsmState, type ChatScrollFsmState } from "../../web/src/components/chat-scroll-fsm";
import { useChatScroll, type UseChatScrollReturn } from "../../web/src/components/use-chat-scroll";
import { KBD_DISMISS_HOLD_EVENT } from "../../web/src/hooks/useAppHostBridges";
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
	}) {
		const scrollEl = document.createElement("div");
		let st = 0;
		let clientHeight = 600;
		Object.defineProperty(scrollEl, "scrollHeight", { value: 2000, configurable: true });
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
			msgEl = document.createElement("div");
			msgEl.setAttribute("data-msg-id", "a1");
			msgEl.getBoundingClientRect = () => {
				const top = 1200 - st;
				return { top, left: 0, right: 0, bottom: top + 180, width: 0, height: 180, x: 0, y: top } as DOMRect;
			};
			scrollEl.appendChild(msgEl);
		}

		let latest: UseChatScrollReturn | null = null;
		function Harness() {
			const scrollRef = useRef<HTMLDivElement | null>(scrollEl);
			latest = useChatScroll({
				scrollRef,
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

	it("软键盘收起压回高度（kbd-dismiss-hold）：吸底态同步补回 scrollTop，非底部浏览态保持不动", () => {
		// 吸底态：模拟视口先拉高导致浏览器把 scrollTop 钳位变小，随后注入 --kbd-dismiss-pad 派发同步事件
		const hStick = mountHarness({ messages: [] });
		hStick.setScrollTop(1100);
		act(() => {
			window.dispatchEvent(new Event(KBD_DISMISS_HOLD_EVENT));
		});
		expect(hStick.getScrollTop()).toBe(2000);

		// 卸载后再测非底部停靠态（pinned-reply-top）：不应被拉到底部
		if (root) act(() => root?.unmount());
		container?.remove();
		root = null;
		container = null;

		const fsmRef = { current: createChatScrollFsmState() };
		const hPinned = mountHarness({ messages, isStreaming: true, fsmRef, withFinalReplyEl: true });
		expect(fsmRef.current.mode).toBe("pinned-reply-top");
		expect(hPinned.getScrollTop()).toBe(1197);
		act(() => {
			window.dispatchEvent(new Event(KBD_DISMISS_HOLD_EVENT));
		});
		expect(hPinned.getScrollTop()).toBe(1197);
	});
});
