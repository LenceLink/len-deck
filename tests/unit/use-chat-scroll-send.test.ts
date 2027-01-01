// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { createChatScrollFsmState, type ChatScrollFsmState } from "../../web/src/components/chat-scroll-fsm";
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

	function mountHarness(opts: {
		messages: UiMessage[];
		isStreaming?: boolean;
		nonce?: number;
		stableKeyMap?: ReadonlyMap<string, string>;
		fsmRef?: { current: ChatScrollFsmState };
	}) {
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
		function Harness(props: {
			messages: UiMessage[];
			isStreaming?: boolean;
			nonce?: number;
			stableKeyMap?: ReadonlyMap<string, string>;
		}) {
			const scrollRef = useRef<HTMLDivElement | null>(scrollEl);
			latest = useChatScroll({
				scrollRef,
				fsmRef: opts.fsmRef,
				messages: props.messages,
				isStreaming: props.isStreaming,
				stableKeyMap: props.stableKeyMap,
				questions: [],
				hasEarlier: false,
				loadEarlier: () => {},
				scheduleActiveFromScroll: () => {},
				userPromptNonce: props.nonce ?? 0,
			});
			return createElement("div");
		}

		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		const render = (props: {
			messages: UiMessage[];
			isStreaming?: boolean;
			nonce?: number;
			stableKeyMap?: ReadonlyMap<string, string>;
		}) => {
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

		// 前提自检：刹车确实会把落点算到旧回复顶部（1200 - 3 = 1197），而不是列表底部（2000）
		expect(computeFinalReplyPinTop(h.scrollEl, "a1")).toBe(1197);

		h.render({ messages, nonce: 1 });

		expect(h.getScrollTop()).toBe(2000);
		expect(h.api.escapedRef.current).toBe(false);
		expect(h.api.stickRef.current).toBe(true);
	});

	it("流式期间未超屏时吸底，超出一屏后立即钳制停在回复顶部，流式结束零回拉", () => {
		const userOnly = messages.slice(0, 1);
		const h = mountHarness({ messages: userOnly, isStreaming: true });
		// 1. 刚开始输出且仍在视口一屏内（scrollHeight=1600, clientHeight=600, bottomTop=1000 <= anchorTop=1197）：正常吸底
		Object.defineProperty(h.scrollEl, "scrollHeight", { value: 1600, configurable: true });
		h.render({ messages, isStreaming: true });
		expect(h.getScrollTop()).toBe(1600);
		expect(h.api.stickBottom).toBe(true);

		// 2. 继续流式增长至超出一屏（scrollHeight=2000, bottomTop=1400 > 1197）：立即停在 1197，不先滚到底再拖回
		Object.defineProperty(h.scrollEl, "scrollHeight", { value: 2000, configurable: true });
		act(() => {
			h.api.pinToBottom();
		});
		expect(h.getScrollTop()).toBe(1197);
		expect(h.api.stickBottom).toBe(false);
		expect(h.api.escapedRef.current).toBe(false);
		expect(h.api.stickRef.current).toBe(true);

		// 3. 流式结束时仍稳稳停在 1197，无回拉跳变
		h.render({ messages, isStreaming: false });
		expect(h.getScrollTop()).toBe(1197);
	});

	it("流式先输出超屏文本停在开头，随后出现 toolCall 时自动恢复吸底跟随", () => {
		const userOnly = messages.slice(0, 1);
		const h = mountHarness({ messages: userOnly, isStreaming: true });
		h.render({ messages, isStreaming: true });
		expect(h.getScrollTop()).toBe(1197);
		expect(h.api.stickBottom).toBe(false);

		const withTool: UiMessage[] = [
			messages[0],
			{
				id: "a1",
				role: "assistant",
				content: [
					{ type: "text", text: "long answer" },
					{ type: "toolCall", id: "tc1", name: "read", arguments: {} },
				],
			} as unknown as UiMessage,
		];
		Object.defineProperty(h.scrollEl, "scrollHeight", { value: 2300, configurable: true });
		h.render({ messages: withTool, isStreaming: true });
		expect(h.getScrollTop()).toBe(2300);
		expect(h.api.stickBottom).toBe(true);
		expect(h.api.escapedRef.current).toBe(false);
	});

	it("用户发送后非流式秒回（未经过 isStreaming=true）时，新长回复立即停靠到顶部", () => {
		const h = mountHarness({ messages: [], isStreaming: false, nonce: 0 });
		h.render({ messages: [], isStreaming: false, nonce: 1 });
		h.render({ messages, isStreaming: false, nonce: 1 });
		expect(h.getScrollTop()).toBe(1197);
		expect(h.api.stickBottom).toBe(false);
	});

	it("流式未超屏时轻微向下滚轮不提前豁免当前回复，超屏后仍正常停靠到顶部", () => {
		const h = mountHarness({ messages: messages.slice(0, 1), isStreaming: true });
		Object.defineProperty(h.scrollEl, "scrollHeight", { value: 1600, configurable: true });
		h.render({ messages, isStreaming: true });
		// 模拟贴底时轻微向下拨动滚轮（距底 < 96px）
		h.scrollEl.scrollTop = 1000;
		act(() => {
			h.api.handleWheel({ deltaY: 16 } as unknown as React.WheelEvent<HTMLDivElement>);
		});

		// 后续继续增长超出一屏时仍应停在回复顶部 1197，不能被提前豁免
		Object.defineProperty(h.scrollEl, "scrollHeight", { value: 2000, configurable: true });
		act(() => {
			h.api.pinToBottom();
		});
		expect(h.getScrollTop()).toBe(1197);

		// 当停靠在顶部时用户主动点击回到底部，则豁免当前回复并追底
		act(() => {
			h.api.scrollToBottom();
		});
		expect(h.getScrollTop()).toBe(2000);
		expect(h.api.stickBottom).toBe(true);
	});

	it("流式未超屏时触摸滑回底部不提前豁免当前回复，超屏后仍正常停靠到顶部", () => {
		const h = mountHarness({ messages: messages.slice(0, 1), isStreaming: true });
		Object.defineProperty(h.scrollEl, "scrollHeight", { value: 1600, configurable: true });
		h.render({ messages, isStreaming: true });
		// 先轻微上滑脱离，再下滑到底部（此时回复尚未超屏，scrollHeight=1600, clientHeight=600, msgTop=1200）
		h.scrollEl.scrollTop = 980;
		act(() => {
			h.api.handleTouchStart({ touches: [{ clientY: 300 }], target: h.scrollEl } as any);
			h.api.handleTouchMove({ touches: [{ clientY: 340 }], target: h.scrollEl } as any);
			h.api.handleTouchMove({ touches: [{ clientY: 300 }], target: h.scrollEl } as any);
			h.api.handleTouchEnd();
		});
		// 后续增长超屏后，仍应停靠在回复顶部 1197，不能因未超屏时的触摸回底被提前豁免
		Object.defineProperty(h.scrollEl, "scrollHeight", { value: 2200, configurable: true });
		act(() => {
			h.api.pinToBottom();
		});
		expect(h.getScrollTop()).toBe(1197);
		expect(h.api.stickBottom).toBe(false);
	});

	it("多轮对话重发截断露出上一轮长回复（isStreaming=false 中间快照）时不触发停靠，后续流式继续吸底", () => {
		const multiTurn: UiMessage[] = [
			{ id: "u1", role: "user", content: [{ type: "text", text: "q1" }] } as unknown as UiMessage,
			{ id: "a1", role: "assistant", content: [{ type: "text", text: "long answer 1" }] } as unknown as UiMessage,
			{ id: "u2", role: "user", content: [{ type: "text", text: "q2" }] } as unknown as UiMessage,
			{ id: "a2", role: "assistant", content: [{ type: "text", text: "answer 2" }] } as unknown as UiMessage,
		];
		const h = mountHarness({ messages: multiTurn, isStreaming: false, nonce: 0 });
		Object.defineProperty(h.scrollEl, "scrollHeight", { value: 3200, configurable: true });
		const a2El = document.createElement("div");
		a2El.setAttribute("data-msg-id", "a2");
		a2El.getBoundingClientRect = () => {
			const top = 2400 - h.getScrollTop();
			return { top, left: 0, right: 0, bottom: top + 180, width: 0, height: 180, x: 0, y: top } as DOMRect;
		};
		h.scrollEl.appendChild(a2El);

		// 1. 点击 u2 重新发送：nonce 递增，强制贴底
		h.render({ messages: multiTurn, isStreaming: false, nonce: 1 });
		expect(h.getScrollTop()).toBe(3200);
		expect(h.api.escapedRef.current).toBe(false);

		// 2. 服务端截断 u2/a2 后先下发 isStreaming=false 中间快照（末尾暴露出旧长回复 a1）
		Object.defineProperty(h.scrollEl, "scrollHeight", { value: 2000, configurable: true });
		h.render({ messages: multiTurn.slice(0, 2), isStreaming: false, nonce: 1 });
		expect(h.getScrollTop()).toBe(2000);
		expect(h.api.escapedRef.current).toBe(false);
		expect(h.api.stickRef.current).toBe(true);

		// 3. 紧接着开始新流式输出：必须继续吸底，不能被 a1 锁死在页面中间
		const streamingTurn: UiMessage[] = [
			...multiTurn.slice(0, 2),
			{ id: "u2-new", role: "user", content: [{ type: "text", text: "q2" }] } as unknown as UiMessage,
			{ id: "a2-new", role: "assistant", content: [{ type: "text", text: "new streaming" }] } as unknown as UiMessage,
		];
		Object.defineProperty(h.scrollEl, "scrollHeight", { value: 3400, configurable: true });
		h.render({ messages: streamingTurn, isStreaming: true, nonce: 1 });
		expect(h.getScrollTop()).toBe(3400);
		expect(h.api.escapedRef.current).toBe(false);
		expect(h.api.stickRef.current).toBe(true);
	});

	it("流式落盘换 ID 时通过 stableKeyMap 延续豁免身份，不从底部回跳回回复顶部", () => {
		const streamMsgs: UiMessage[] = [
			{ id: "u1", role: "user", content: [{ type: "text", text: "q1" }] } as unknown as UiMessage,
			{
				id: "stream-1",
				role: "assistant",
				content: [{ type: "text", text: "streaming long..." }],
			} as unknown as UiMessage,
		];
		const h = mountHarness({ messages: streamMsgs, isStreaming: true });
		// 为 stream-1 挂载对应 DOM 节点（与 a1 同位置 1200px）
		const streamEl = document.createElement("div");
		streamEl.setAttribute("data-msg-id", "stream-1");
		streamEl.getBoundingClientRect = () => {
			const top = 1200 - h.getScrollTop();
			return { top, left: 0, right: 0, bottom: top + 180, width: 0, height: 180, x: 0, y: top } as DOMRect;
		};
		h.scrollEl.appendChild(streamEl);

		// 1. 流式超屏停靠在回复顶部 1197
		act(() => {
			h.api.pinToBottom();
		});
		expect(h.getScrollTop()).toBe(1197);

		// 2. 用户主动点击回到底部，豁免 stream-1 并贴底跟随
		act(() => {
			h.api.scrollToBottom();
		});
		expect(h.getScrollTop()).toBe(2000);
		expect(h.api.stickBottom).toBe(true);

		// 3. 流式落盘换 ID：stream-1 -> a1，stableKeyMap 记录 a1 => stream-1
		const stableKeyMap = new Map<string, string>([["a1", "stream-1"]]);
		h.render({ messages, isStreaming: false, stableKeyMap });
		// 豁免必须继续有效，严禁回跳到 1197
		expect(h.getScrollTop()).toBe(2000);
		expect(h.api.stickBottom).toBe(true);
	});

	it("停靠在回复顶部时按 PageDown 立即脱离停靠，后续 pinToBottom 不再拉回顶部", () => {
		const h = mountHarness({ messages, isStreaming: true });
		act(() => {
			h.api.pinToBottom();
		});
		expect(h.getScrollTop()).toBe(1197);

		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown" }));
		});
		expect(h.api.escapedRef.current).toBe(true);

		h.scrollEl.scrollTop = 1450;
		act(() => {
			h.api.pinToBottom();
		});
		expect(h.getScrollTop()).toBe(1450);
	});

	it("外部共享 fsmRef 初始处于 switching 时，历史会话首屏直接滚到底部而不误停在旧长回复顶部", () => {
		const fsmRef = { current: createChatScrollFsmState(null, false, "conv-hist:sess-1:0") };
		expect(fsmRef.current.mode).toBe("switching");
		const h = mountHarness({ messages, isStreaming: false, fsmRef });
		expect(fsmRef.current.mode).toBe("stick-bottom");
		expect(h.getScrollTop()).toBe(2000);
		expect(h.api.stickBottom).toBe(true);
	});

	it("外部共享 fsmRef 处于 switching 的空会话直接开始流式输出时，自动退出 switching 并正常跟随/停靠", () => {
		const fsmRef = { current: createChatScrollFsmState(null, false, "conv-empty::0") };
		expect(fsmRef.current.mode).toBe("switching");
		const h = mountHarness({ messages: [], isStreaming: false, fsmRef });
		expect(fsmRef.current.mode).toBe("switching");

		h.render({ messages, isStreaming: true });
		expect(fsmRef.current.mode).toBe("pinned-reply-top");
		expect(h.getScrollTop()).toBe(1197);
	});

	it("工作小窗挂起与恢复能保持 pinned-reply-top 停靠模式", () => {
		const h = mountHarness({ messages, isStreaming: true });
		act(() => {
			h.api.pinToBottom();
		});
		expect(h.getScrollTop()).toBe(1197);
		expect(h.api.stickBottom).toBe(false);
		expect(h.api.stickRef.current).toBe(true);

		act(() => {
			h.api.suspendStickForWork();
		});
		expect(h.api.stickRef.current).toBe(false);
		expect(h.api.escapedRef.current).toBe(true);

		// 挂起期间外层 scrollTop 未变：恢复后重新对齐停靠点并回到 pinned-reply-top
		act(() => {
			h.api.resumeStickAfterWork();
		});
		expect(h.getScrollTop()).toBe(1197);
		expect(h.api.stickBottom).toBe(false);
		expect(h.api.stickRef.current).toBe(true);
		expect(h.api.escapedRef.current).toBe(false);
	});

	it("工作小窗挂起期间外层被用户滚动改动，恢复时不得拉回", () => {
		const h = mountHarness({ messages, isStreaming: true });
		act(() => {
			h.api.pinToBottom();
		});
		expect(h.getScrollTop()).toBe(1197);

		act(() => {
			h.api.suspendStickForWork();
		});
		h.scrollEl.scrollTop = 1150;
		act(() => {
			h.api.resumeStickAfterWork();
		});
		expect(h.getScrollTop()).toBe(1150);
		expect(h.api.stickRef.current).toBe(false);
		expect(h.api.escapedRef.current).toBe(true);
	});

	it("无挂起快照时 resumeStickAfterWork 不清除外层上翻保护窗", () => {
		const h = mountHarness({ messages: messages.slice(0, 1), isStreaming: true });
		// 外层近底轻微上翻（距底 10px <36px）进入用户自由浏览并开启上翻保护窗
		h.scrollEl.scrollTop = 1390;
		act(() => {
			h.api.handleWheel({ deltaY: -10 } as unknown as React.WheelEvent<HTMLDivElement>);
		});
		expect(h.api.escapedRef.current).toBe(true);

		// 无工作小窗挂起快照时的重复贴底通知不得清保护窗
		act(() => {
			h.api.resumeStickAfterWork();
		});
		expect(h.api.escapedRef.current).toBe(true);

		// 即便状态回到跟随，500ms 保护窗内 pinToBottom 仍应尊重上翻意图，不拉回底部
		act(() => {
			h.api.dispatchFsm({
				type: "USER_REACH_BOTTOM",
				finalReplyId: null,
				explicitDownward: false,
				canExempt: false,
			});
		});
		expect(h.api.stickRef.current).toBe(true);
		act(() => {
			h.api.pinToBottom();
		});
		expect(h.getScrollTop()).toBe(1390);
	});

	it("发送后 120ms 内新回复超屏到达时，延迟补偿定时器不得用 force=true 将新回复硬拉到底再弹回", async () => {
		const h = mountHarness({ messages: [], isStreaming: false, nonce: 0 });
		// 1. 用户发送消息：触发 scrollToBottom() 并埋下 120ms 补偿定时器
		h.render({ messages: [], isStreaming: false, nonce: 1 });
		// 2. 120ms 内新回复超屏到达：立即停在回复顶部 1197
		h.render({ messages, isStreaming: true, nonce: 1 });
		expect(h.getScrollTop()).toBe(1197);
		expect(h.api.stickBottom).toBe(false);

		// 3. 等待超过 120ms 让补偿定时器执行：必须仍稳稳停在 1197，不能被拉到底部 2000
		await act(async () => {
			await new Promise((r) => setTimeout(r, 150));
		});
		expect(h.getScrollTop()).toBe(1197);
		expect(h.api.stickBottom).toBe(false);
	});

	it("流式已结束且已贴底时，后续非流式 messages 刷新不会新启用顶部停靠把视口拉回回复开头", () => {
		// 初始非流式且未超屏（scrollHeight=1600, bottomTop=1000 <= 1197）：处于 stick-bottom
		const h = mountHarness({ messages: messages.slice(0, 1), isStreaming: false, nonce: 0 });
		Object.defineProperty(h.scrollEl, "scrollHeight", { value: 1600, configurable: true });
		h.render({ messages, isStreaming: false, nonce: 0 });
		expect(h.api.stickBottom).toBe(true);

		// 流式已结束，外部异步卡片/内容撑高至超屏（scrollHeight=2000）并触发 messages 引用刷新：仅贴底，不跳回 1197
		Object.defineProperty(h.scrollEl, "scrollHeight", { value: 2000, configurable: true });
		h.render({ messages: [...messages], isStreaming: false, nonce: 0 });
		expect(h.getScrollTop()).toBe(2000);
		expect(h.api.stickBottom).toBe(true);
	});

	it("尚未进入 pinned-reply-top 且视口已滚过同一条回复 stopTop 下方时，pinToBottom 不得倒车拉回回复顶部", () => {
		const h = mountHarness({ messages, isStreaming: true });
		// 先模拟该回复因 force=true 滚到底部（scrollHeight=2000, clientHeight=600 -> 有效 scrollTop=1400 > 1197）
		Object.defineProperty(h.scrollEl, "scrollHeight", { value: 2000, configurable: true });
		act(() => {
			(h.api.pinToBottom as (force?: boolean) => void)(true);
		});
		expect(h.getScrollTop()).toBe(2000);
		expect(h.api.stickBottom).toBe(true);

		// 随后同一条回复再次触发普通 pinToBottom()（且尚未豁免）：因视口已越过 1197 下方，禁止倒车拉回 1197
		act(() => {
			h.api.pinToBottom();
		});
		expect(h.getScrollTop()).toBe(2000);
		expect(h.api.stickBottom).toBe(true);
	});
});
