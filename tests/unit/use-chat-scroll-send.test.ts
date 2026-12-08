// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { useChatScroll, type UseChatScrollReturn } from "../../web/src/components/use-chat-scroll";
import { computeFinalReplyPinTop } from "../../web/src/components/chat-scroll-helpers";
import type { UiMessage } from "../../web/src/types";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * 回归：重新发送 / 编辑重发（userPromptNonce 增加）必须强制贴底，且流式期间不得提前启用「最终回复停靠」。
 * edit_message 没有乐观 echo，nonce 触发时列表末尾仍是上一轮的最终回复；
 * 若走非强制贴底会被「最终回复停靠」拦在旧回复顶部，并把 escaped/stick 置为脱离吸底。
 */
describe("useChatScroll — 用户发送后的强制贴底", () => {
	let container: HTMLDivElement | null = null;
	let root: ReturnType<typeof createRoot> | null = null;

	afterEach(() => {
		if (root) act(() => root?.unmount());
		container?.remove();
		root = null;
		container = null;
	});

	function mountHarness(opts: { messages: UiMessage[]; isStreaming?: boolean; nonce?: number }) {
		const scrollEl = document.createElement("div");
		let st = 0;
		Object.defineProperty(scrollEl, "scrollHeight", { value: 2000, configurable: true });
		Object.defineProperty(scrollEl, "clientHeight", { value: 600, configurable: true });
		Object.defineProperty(scrollEl, "scrollTop", {
			get: () => st,
			set: (v: number) => {
				st = v;
			},
			configurable: true,
		});
		scrollEl.getBoundingClientRect = () =>
			({ top: 0, left: 0, right: 0, bottom: 600, width: 0, height: 600, x: 0, y: 0 }) as DOMRect;

		// 最终回复的绝对顶部为 1200px：直接贴底时其开头会被推出视口，正是刹车逻辑会拦下的场景
		const msgEl = document.createElement("div");
		msgEl.setAttribute("data-msg-id", "a1");
		msgEl.getBoundingClientRect = () => {
			const top = 1200 - st;
			return { top, left: 0, right: 0, bottom: top + 180, width: 0, height: 180, x: 0, y: top } as DOMRect;
		};
		scrollEl.appendChild(msgEl);

		let latest: UseChatScrollReturn | null = null;
		function Harness(props: { messages: UiMessage[]; isStreaming?: boolean; nonce?: number }) {
			const scrollRef = useRef<HTMLDivElement | null>(scrollEl);
			latest = useChatScroll({
				scrollRef,
				messages: props.messages,
				isStreaming: props.isStreaming,
				questions: [],
				hasEarlier: false,
				loadEarlier: () => {},
				scheduleActiveFromScroll: () => {},
				scheduleSweep: () => {},
				userPromptNonce: props.nonce ?? 0,
			});
			return createElement("div");
		}

		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		const render = (props: { messages: UiMessage[]; isStreaming?: boolean; nonce?: number }) => {
			act(() => {
				root?.render(createElement(Harness, props));
			});
		};
		render(opts);
		return {
			get api() {
				return latest!;
			},
			getScrollTop: () => st,
			scrollEl,
			render,
		};
	}

	const messages: UiMessage[] = [
		{ id: "u1", role: "user", content: [{ type: "text", text: "hello" }] } as unknown as UiMessage,
		{ id: "a1", role: "assistant", content: [{ type: "text", text: "long answer" }] } as unknown as UiMessage,
	];

	it("userPromptNonce 增加时即使末尾是旧最终回复也贴到列表底部，且保持吸底", () => {
		const h = mountHarness({ messages, nonce: 0 });

		// 前提自检：刹车确实会把落点算到旧回复顶部（1188），而不是列表底部（2000）
		expect(computeFinalReplyPinTop(h.scrollEl, "a1")).toBe(1188);

		h.render({ messages, nonce: 1 });

		expect(h.getScrollTop()).toBe(2000);
		expect(h.api.escapedRef.current).toBe(false);
		expect(h.api.stickRef.current).toBe(true);
	});

	it("流式期间不启用最终回复停靠（持续吸底），流式结束后才停到回复顶部", () => {
		const userOnly = messages.slice(0, 1);
		const h = mountHarness({ messages: userOnly, isStreaming: true });
		h.render({ messages, isStreaming: true });

		act(() => {
			h.api.pinToBottom();
		});
		expect(h.getScrollTop()).toBe(2000);

		h.render({ messages, isStreaming: false });
		expect(h.getScrollTop()).toBe(1188);
		expect(h.api.escapedRef.current).toBe(true);
		expect(h.api.stickRef.current).toBe(false);
	});
});
