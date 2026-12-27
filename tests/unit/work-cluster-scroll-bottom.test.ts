// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MessageList } from "../../web/src/components/MessageList.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import type { UiMessage, UiState } from "../../web/src/types.js";

let root: Root;
let container: HTMLDivElement;
const empty = new Map();

function renderList(messages: UiMessage[], isStreaming: boolean, userPromptNonce?: number) {
	const state = {
		conversationId: "pi-work-cluster-scroll",
		sessionId: "pi-work-cluster-scroll-session",
		messages,
		streamingMessage: null,
		isStreaming,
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
					liveOutputs: empty,
					toolStatuses: empty,
					toolsWrap: true,
					mergeWorkCluster: true,
					minimalNewChat: true,
					userPromptNonce,
				}),
			),
		),
	);
}

function defineScrollMetrics(el: HTMLElement, scrollHeight: number, clientHeight: number, scrollTop = scrollHeight) {
	Object.defineProperty(el, "scrollHeight", { value: scrollHeight, configurable: true });
	Object.defineProperty(el, "clientHeight", { value: clientHeight, configurable: true });
	Object.defineProperty(el, "scrollTop", {
		get: () => scrollTop,
		set: (v: number) => {
			scrollTop = v;
		},
		configurable: true,
	});
}

function fireScroll(el: HTMLElement) {
	act(() => {
		el.dispatchEvent(new Event("scroll", { bubbles: false }));
	});
}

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
	Element.prototype.scrollIntoView = vi.fn();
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
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("工作小窗内部滚离底部时显示「回到底部」浮标，点击后小窗滚回底部并隐藏浮标", async () => {
	const userMsg = {
		id: "u1",
		role: "user",
		content: [{ type: "text", text: "跑一个长任务" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const assistantToolCall = {
		id: "a1",
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "准备执行" },
			{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "sleep 10" } },
		],
		timestamp: 1100,
	} as unknown as UiMessage;

	renderList([userMsg, assistantToolCall], true);

	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll");
	expect(workScroll).not.toBeNull();
	defineScrollMetrics(workScroll!, 500, 100);

	// 等过工作小窗自动吸底的 80ms 程序化滚动保护窗
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 120));
	});

	// 用户在小窗内向上翻看历史过程：距底 400px
	workScroll!.scrollTop = 0;
	fireScroll(workScroll!);

	const button = container.querySelector<HTMLButtonElement>(".scroll-bottom");
	expect(button, "小窗未到底部时外层应显示回到底部浮标").not.toBeNull();

	act(() => button!.click());
	expect(workScroll!.scrollTop).toBe(500);
	expect(container.querySelector(".scroll-bottom")).toBeNull();
});

it("已完成的工作小窗手动展开后滚离底部，同样显示「回到底部」浮标", async () => {
	const userMsg = {
		id: "u2",
		role: "user",
		content: [{ type: "text", text: "查看历史过程" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const assistantToolCall = {
		id: "a2",
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "历史思考" },
			{ type: "toolCall", id: "tc2", name: "bash", arguments: { command: "echo done" } },
		],
		timestamp: 1100,
	} as unknown as UiMessage;

	renderList([userMsg, assistantToolCall], false);
	const toggle = container.querySelector<HTMLButtonElement>(".work-cluster-toggle");
	expect(toggle).not.toBeNull();
	act(() => toggle!.click());

	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll");
	expect(workScroll).not.toBeNull();
	defineScrollMetrics(workScroll!, 500, 100);

	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
	workScroll!.scrollTop = 0;
	fireScroll(workScroll!);

	const button = container.querySelector<HTMLButtonElement>(".scroll-bottom");
	expect(button, "已完成小窗未到底部时也应显示回到底部浮标").not.toBeNull();

	act(() => button!.click());
	expect(workScroll!.scrollTop).toBe(500);
	expect(container.querySelector(".scroll-bottom")).toBeNull();
});

it("工作小窗翻看后流式结束时保持同一 DOM 节点不卸载重挂，避免闪入视野后瞬消", async () => {
	const userMsg = {
		id: "u3",
		role: "user",
		content: [{ type: "text", text: "检查更新" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const assistantToolCall = {
		id: "a3-work",
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "分析历史提交" },
			{ type: "toolCall", id: "tc3", name: "bash", arguments: { command: "git log -n 5" } },
		],
		timestamp: 1100,
	} as unknown as UiMessage;
	const assistantFinal = {
		id: "a3-final",
		role: "assistant",
		content: [{ type: "text", text: "结论：本次无需更新。" }],
		timestamp: 1200,
	} as unknown as UiMessage;

	renderList([userMsg, assistantToolCall, assistantFinal], true);

	const workScrollBefore = container.querySelector<HTMLElement>(".work-cluster-scroll");
	expect(workScrollBefore).not.toBeNull();
	defineScrollMetrics(workScrollBefore!, 500, 100, 400);

	// 等过 80ms 自动吸底保护窗后，模拟用户在小窗内翻看过历史过程（userInspectedRef = true）
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 120));
	});
	workScrollBefore!.scrollTop = 180;
	fireScroll(workScrollBefore!);

	// 流式结束（isWorking: true -> false）：同帧保持展开，不先卸载再由 useEffect 重挂
	renderList([userMsg, assistantToolCall, assistantFinal], false);

	const workScrollAfter = container.querySelector<HTMLElement>(".work-cluster-scroll");
	expect(workScrollAfter).not.toBeNull();
	expect(workScrollAfter, "小窗 DOM 节点不应在流式结束瞬间经历卸载重挂").toBe(workScrollBefore);
	expect(workScrollAfter!.scrollTop, "小窗内部滚动位置不应因重挂而归零").toBe(180);
});

it("未翻看小窗时流式结束收起也不卸载 DOM，只加折叠类让高度过渡塌陷", () => {
	const userMsg = {
		id: "u4",
		role: "user",
		content: [{ type: "text", text: "检查更新" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const assistantToolCall = {
		id: "a4-work",
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "分析历史提交" },
			{ type: "toolCall", id: "tc4", name: "bash", arguments: { command: "git log -n 5" } },
		],
		timestamp: 1100,
	} as unknown as UiMessage;
	const assistantFinal = {
		id: "a4-final",
		role: "assistant",
		content: [{ type: "text", text: "结论：本次无需更新。" }],
		timestamp: 1200,
	} as unknown as UiMessage;

	renderList([userMsg, assistantToolCall, assistantFinal], true);
	const workScrollBefore = container.querySelector<HTMLElement>(".work-cluster-scroll");
	expect(workScrollBefore).not.toBeNull();
	expect(workScrollBefore!.classList.contains("is-collapsed")).toBe(false);

	// 用户只滚动外层正文、没在小窗内翻看：流式结束应收起，但保留同一 DOM 节点走高度过渡，
	// 否则 320px 工作区瞬间塌陷会让外层滚动锚定把小窗头部拽进视野后立刻消失
	renderList([userMsg, assistantToolCall, assistantFinal], false);

	const workScrollAfter = container.querySelector<HTMLElement>(".work-cluster-scroll");
	expect(workScrollAfter, "收起后小窗滚动区不应被卸载").toBe(workScrollBefore);
	expect(workScrollAfter!.classList.contains("is-collapsed"), "收起后应加折叠类触发高度过渡").toBe(true);
	expect(workScrollAfter!.getAttribute("aria-hidden")).toBe("true");
});

it("用户已上滑脱离跟随（自由浏览）时流式结束不收起工作小窗，回到底部后才收起", () => {
	const userMsg = {
		id: "u5",
		role: "user",
		content: [{ type: "text", text: "检查更新" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const assistantToolCall = {
		id: "a5-work",
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "分析历史提交" },
			{ type: "toolCall", id: "tc5", name: "bash", arguments: { command: "git log -n 5" } },
		],
		timestamp: 1100,
	} as unknown as UiMessage;
	const assistantFinal = {
		id: "a5-final",
		role: "assistant",
		content: [{ type: "text", text: "结论：本次无需更新。" }],
		timestamp: 1200,
	} as unknown as UiMessage;
	const msgs = [userMsg, assistantToolCall, assistantFinal];

	renderList(msgs, true);
	const messagesEl = container.querySelector<HTMLElement>(".messages");
	expect(messagesEl).not.toBeNull();
	// 视口高 600、内容高 2000，当前 scrollTop=900（距底 500px，非贴底）
	defineScrollMetrics(messagesEl!, 2000, 600, 900);
	// 向上滚轮：状态机切入 user-free（自由浏览），此时外层绝不再自动写 scrollTop
	act(() => {
		messagesEl!.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
	});

	// 流式结束：用户正在上方阅读，工作小窗必须保持展开，否则 320px 塌陷会把阅读位置整屏抬走
	renderList(msgs, false);
	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll");
	expect(workScroll).not.toBeNull();
	expect(workScroll!.classList.contains("is-collapsed"), "自由浏览态收尾不应收起工作小窗").toBe(false);

	// 用户向下滚回底部：进入跟随态后才收起（此时 scrollTop 贴底，浏览器钳位不会抬走阅读位置）
	messagesEl!.scrollTop = 1400;
	act(() => {
		messagesEl!.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }));
	});
	const collapsed = container.querySelector<HTMLElement>(".work-cluster-scroll");
	expect(collapsed, "收起后小窗滚动区不应被卸载").toBe(workScroll);
	expect(collapsed!.classList.contains("is-collapsed"), "回到跟随态后应收起").toBe(true);
});

it("回到底部后刷新划分快照：再次上滑不会把最终回答从工作小窗里挪出来", () => {
	const userMsg = {
		id: "u6",
		role: "user",
		content: [{ type: "text", text: "看下工作区状态" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const workMsg = {
		id: "a6-work",
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "先跑 git status" },
			{ type: "toolCall", id: "tc6", name: "bash", arguments: { command: "git status" } },
		],
		timestamp: 1100,
	} as unknown as UiMessage;
	const finalText = {
		id: "a6-final",
		role: "assistant",
		content: [{ type: "text", text: "结论：工作区干净。" }],
		timestamp: 1200,
	} as unknown as UiMessage;
	// 收尾追加的尾部工具消息：末条非正文 → 重分类把上面的正文挪进工作小窗
	const trailingTool = {
		id: "a6-tail",
		role: "assistant",
		content: [{ type: "toolCall", id: "tc6b", name: "bash", arguments: { command: "git log -1" } }],
		timestamp: 1300,
	} as unknown as UiMessage;

	// 流式中：末条是正文，划分出 final 区
	renderList([userMsg, workMsg, finalText], true);
	expect(container.querySelector(".work-cluster-final")?.textContent ?? "").toContain("工作区干净");

	const messagesEl = container.querySelector<HTMLElement>(".messages");
	expect(messagesEl).not.toBeNull();
	defineScrollMetrics(messagesEl!, 2000, 600, 900);
	// 上滑进入自由浏览态
	act(() => {
		messagesEl!.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
	});

	// 收尾重分类：自由浏览态冻结划分，正文不得被挪走（否则整屏位移）
	renderList([userMsg, workMsg, finalText, trailingTool], false);
	expect(container.querySelector(".work-cluster-final")?.textContent ?? "").toContain("工作区干净");

	// 回到底部：跟随态按当前划分渲染，正文进入工作小窗
	messagesEl!.scrollTop = 1400;
	act(() => {
		messagesEl!.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }));
	});
	expect(container.querySelector(".work-cluster-final")).toBeNull();

	// 再次上滑：必须沿用当前划分，不能拿过期的流式快照把正文又挪回 final 区
	messagesEl!.scrollTop = 900;
	act(() => {
		messagesEl!.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
	});
	expect(container.querySelector(".work-cluster-final")).toBeNull();
});

it("自由浏览态下流式收尾新增最终正文或补齐尾字时不得被旧划分吞掉", () => {
	const userMsg = {
		id: "u-fin-keep",
		role: "user",
		content: [{ type: "text", text: "给我总结" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const workMsg = {
		id: "a-fin-work",
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "先检查文件" },
			{ type: "toolCall", id: "tc-fin", name: "read", arguments: {} },
		],
		timestamp: 1100,
	} as unknown as UiMessage;
	const finalText = {
		id: "a-fin-text",
		role: "assistant",
		content: [{ type: "text", text: "这是收尾同帧到达的最终回答正文。" }],
		timestamp: 1200,
	} as unknown as UiMessage;

	renderList([userMsg, workMsg], true);
	expect(container.querySelector(".work-cluster-final")).toBeNull();

	const messagesEl = container.querySelector<HTMLElement>(".messages");
	expect(messagesEl).not.toBeNull();
	defineScrollMetrics(messagesEl!, 2000, 600, 900);
	act(() => {
		messagesEl!.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
	});

	// 流式结束同帧新增最终正文：自由浏览态下不能被旧的 fin=null 快照吞掉
	renderList([userMsg, workMsg, finalText], false);
	expect(container.querySelector(".work-cluster-final")?.textContent ?? "").toContain(
		"这是收尾同帧到达的最终回答正文。",
	);
});

it("流式吐字撑高工作小窗内部高度时 ResizeObserver 同步吸底，用户往回拉后立即让权", () => {
	const roCallbacks = new Map<Element, ResizeObserverCallback>();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			private cb: ResizeObserverCallback;
			constructor(cb: ResizeObserverCallback) {
				this.cb = cb;
			}
			observe(target: Element) {
				roCallbacks.set(target, this.cb);
			}
			unobserve(target: Element) {
				roCallbacks.delete(target);
			}
			disconnect() {
				roCallbacks.clear();
			}
		},
	);

	const userMsg = {
		id: "u-ro",
		role: "user",
		content: [{ type: "text", text: "分析代码" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const thinkingMsg = {
		id: "a-ro",
		role: "assistant",
		content: [{ type: "thinking", thinking: "正在逐步分析..." }],
		timestamp: 1100,
	} as unknown as UiMessage;

	renderList([userMsg, thinkingMsg], true);
	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll");
	const workInner = container.querySelector<HTMLElement>(".work-cluster-scroll-inner");
	expect(workScroll).not.toBeNull();
	expect(workInner).not.toBeNull();

	const roCb = roCallbacks.get(workInner!);
	expect(roCb).toBeDefined();

	// 初始已贴底：scrollHeight=400, clientHeight=300, scrollTop=100
	let scrollHeight = 400;
	let scrollTop = 100;
	Object.defineProperty(workScroll!, "scrollHeight", { get: () => scrollHeight, configurable: true });
	Object.defineProperty(workScroll!, "clientHeight", { value: 300, configurable: true });
	Object.defineProperty(workScroll!, "scrollTop", {
		get: () => scrollTop,
		set: (v: number) => {
			scrollTop = Math.min(v, Math.max(0, scrollHeight - 300));
		},
		configurable: true,
	});

	// 模拟平滑吐字撑高 DOM（msgs 未变），RO 触发后应自动同步贴底
	scrollHeight = 520;
	act(() => {
		roCb!([], {} as ResizeObserver);
	});
	expect(scrollTop).toBe(220);

	// 模拟用户拖动滚动条滑块把 scrollTop 往回拉到 80，再触发 RO 撑高时应让权脱离吸底
	scrollTop = 80;
	scrollHeight = 600;
	act(() => {
		roCb!([], {} as ResizeObserver);
	});
	expect(scrollTop).toBe(80);
	expect(container.querySelector(".scroll-bottom")).not.toBeNull();
});

it("移动端小窗起手在顶/底向外滑放行给外层，非边界撞墙拦截，中间与横向放行", () => {
	const userMsg = {
		id: "u-touch-lock",
		role: "user",
		content: [{ type: "text", text: "查看过程" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const thinkingMsg = {
		id: "a-touch-lock",
		role: "assistant",
		content: [{ type: "thinking", thinking: "过程内容" }],
		timestamp: 1100,
	} as unknown as UiMessage;

	renderList([userMsg, thinkingMsg], true);
	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll")!;
	expect(workScroll).not.toBeNull();

	let scrollTop = 0;
	Object.defineProperty(workScroll, "scrollHeight", { value: 600, configurable: true });
	Object.defineProperty(workScroll, "clientHeight", { value: 300, configurable: true });
	Object.defineProperty(workScroll, "scrollTop", {
		get: () => scrollTop,
		set: (v: number) => {
			scrollTop = v;
		},
		configurable: true,
	});

	const dispatchTouch = (type: "touchstart" | "touchmove", clientX: number, clientY: number) => {
		const ev = new Event(type, { bubbles: true, cancelable: true });
		Object.defineProperty(ev, "touches", { value: [{ clientX, clientY }], configurable: true });
		workScroll.dispatchEvent(ev);
		return ev;
	};

	// 1. 起手即到顶（scrollTop=0）时继续下拉（dy > 0）：放行给外层原生滚动
	scrollTop = 0;
	dispatchTouch("touchstart", 100, 200);
	expect(dispatchTouch("touchmove", 100, 230).defaultPrevented).toBe(false);

	// 2. 到顶时向上划（dy < 0）：放行（小窗本身可向下滚）
	dispatchTouch("touchstart", 100, 200);
	expect(dispatchTouch("touchmove", 100, 170).defaultPrevented).toBe(false);

	// 3. 起手即到底（scrollTop=300）时继续上拉（dy < 0）：放行给外层原生滚动
	scrollTop = 300;
	dispatchTouch("touchstart", 100, 200);
	expect(dispatchTouch("touchmove", 100, 170).defaultPrevented).toBe(false);

	// 4. 中间位置（scrollTop=120）垂直滑动：放行；同一笔滑到顶/底撞墙时拦截防带跑外层
	scrollTop = 120;
	dispatchTouch("touchstart", 100, 200);
	expect(dispatchTouch("touchmove", 100, 230).defaultPrevented).toBe(false);
	scrollTop = 0;
	expect(dispatchTouch("touchmove", 100, 260).defaultPrevented).toBe(true);

	scrollTop = 120;
	dispatchTouch("touchstart", 100, 200);
	expect(dispatchTouch("touchmove", 100, 170).defaultPrevented).toBe(false);
	scrollTop = 300;
	expect(dispatchTouch("touchmove", 100, 140).defaultPrevented).toBe(true);

	// 5. 到顶时横向滑动（|dx| > |dy|）：放行
	scrollTop = 0;
	dispatchTouch("touchstart", 100, 200);
	expect(dispatchTouch("touchmove", 150, 205).defaultPrevented).toBe(false);

	// 6. 起手在顶先滚离顶部再折返回高分屏浮点顶部（0.4px）且微斜抖动（dx=2, dy=1）：必须拦截
	scrollTop = 0;
	dispatchTouch("touchstart", 100, 200);
	scrollTop = 40;
	expect(dispatchTouch("touchmove", 100, 180).defaultPrevented).toBe(false);
	scrollTop = 0.4;
	expect(dispatchTouch("touchmove", 102, 181).defaultPrevented).toBe(true);

	// 7. 起手贴底期间流式吐字撑高 scrollHeight：不误清底边界门闩，向外滑继续放行且不触发 onWorkTouchLock
	let dynamicHeight = 600;
	Object.defineProperty(workScroll, "scrollHeight", { get: () => dynamicHeight, configurable: true });
	scrollTop = 300;
	dispatchTouch("touchstart", 100, 200);
	dynamicHeight = 660;
	expect(dispatchTouch("touchmove", 100, 160).defaultPrevented).toBe(false);
	expect(container.querySelector(".scroll-bottom")).toBeNull();
	// 恢复静态 scrollHeight 供后续断言复用
	Object.defineProperty(workScroll, "scrollHeight", { value: 600, configurable: true });

	// 7. 触摸小窗期间与松手后，外层若发生滚动不得被反向强写回旧 scrollTop（避免与移动端合成器滚动互搏抖动）
	const outer = container.querySelector<HTMLElement>(".messages")!;
	let outerTop = 240;
	const outerWrites: number[] = [];
	Object.defineProperty(outer, "scrollTop", {
		get: () => outerTop,
		set: (v: number) => {
			outerWrites.push(v);
			outerTop = v;
		},
		configurable: true,
	});
	scrollTop = 120;
	dispatchTouch("touchstart", 100, 200);
	dispatchTouch("touchmove", 112, 193);
	outerWrites.length = 0;
	outerTop = 190;
	outer.dispatchEvent(new Event("scroll"));
	expect(outerWrites).toEqual([]);
	expect(outerTop).toBe(190);
	workScroll.dispatchEvent(new Event("touchend", { bubbles: true }));
	outerTop = 170;
	outer.dispatchEvent(new Event("scroll"));
	expect(outerWrites).toEqual([]);
	expect(outerTop).toBe(170);
});

it("流式期间触摸可滚动工作小窗后，外层脱离自动贴底不再与防穿透锁拉锯闪烁，点击回底后放行并恢复跟随", () => {
	const userMsg = {
		id: "u-lock-1",
		role: "user",
		content: [{ type: "text", text: "分析缓存前缀" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const assistantWorkAndText = (text: string) =>
		({
			id: "a-lock-1",
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "对比压缩前后抓包..." },
				{ type: "toolCall", id: "tc-lock-1", name: "bash", arguments: { command: "python3 probe.py" } },
				{ type: "text", text },
			],
			timestamp: 1100,
		}) as unknown as UiMessage;

	renderList([userMsg, assistantWorkAndText("前缀确实变了")], true);

	const outer = container.querySelector<HTMLElement>(".messages")!;
	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll")!;
	expect(outer).not.toBeNull();
	expect(workScroll).not.toBeNull();

	defineScrollMetrics(workScroll, 600, 300, 300);

	// 追踪外层 scrollTop 写入历史，验证不会在「底部」和「锁定位置」之间往返覆盖
	let outerScrollHeight = 1200;
	let outerTop = 600;
	const outerWrites: number[] = [];
	Object.defineProperty(outer, "scrollHeight", {
		get: () => outerScrollHeight,
		configurable: true,
	});
	Object.defineProperty(outer, "clientHeight", { value: 600, configurable: true });
	Object.defineProperty(outer, "scrollTop", {
		get: () => outerTop,
		set: (v: number) => {
			outerWrites.push(v);
			outerTop = v;
		},
		configurable: true,
	});

	// 1. 触摸可滚动工作小窗并确认纵向手势：激活防穿透锁的同时，外层应立即脱离自动贴底
	const ts = new Event("touchstart", { bubbles: true, cancelable: true });
	Object.defineProperty(ts, "touches", { value: [{ clientX: 100, clientY: 200 }], configurable: true });
	act(() => {
		workScroll.dispatchEvent(ts);
	});
	const tm = new Event("touchmove", { bubbles: true, cancelable: true });
	Object.defineProperty(tm, "touches", { value: [{ clientX: 100, clientY: 230 }], configurable: true });
	act(() => {
		workScroll.dispatchEvent(tm);
	});
	outerWrites.length = 0;

	// 2. 流式正文持续吐字撑高外层内容：外层不得再执行 pinToBottom() 写到底部，也不会与 onOuterScroll 互搏
	outerScrollHeight = 1500;
	renderList([userMsg, assistantWorkAndText("前缀确实变了\n\n我直接对比了探针会话压缩前后的两个抓包")], true);
	outerScrollHeight = 1800;
	renderList([userMsg, assistantWorkAndText("前缀确实变了\n\n表格第 1 行\n表格第 2 行\n表格第 3 行")], true);

	expect(outerWrites, "触摸工作小窗后流式正文增高不应触发外层自动滚底").toEqual([]);
	expect(outerTop).toBe(600);

	// 让工作小窗停在非底部位置再松手：外层保持脱离态，等待用户点击回底
	act(() => {
		workScroll.scrollTop = 0;
		workScroll.dispatchEvent(new Event("scroll", { bubbles: false }));
	});

	// 3. 松手后仍在 400ms 防穿透锁窗口内点击「回到底部」：外层程序化滚底应被放行并同步更新锁定基线，不得拉回 600
	act(() => {
		workScroll.dispatchEvent(new Event("touchend", { bubbles: true }));
	});
	const backBtn = container.querySelector<HTMLButtonElement>(".scroll-bottom");
	expect(backBtn, "脱离跟随后应显示回到底部浮标").not.toBeNull();
	act(() => {
		backBtn!.click();
	});
	// 触发 scroll 事件模拟浏览器派发：因处于程序化宽限期内，onOuterScroll 不得将其拉回旧 outerLockedTop(600)
	act(() => {
		outer.dispatchEvent(new Event("scroll"));
	});
	expect(outerTop).toBe(1800);
});

it("移动端小窗内上翻后滑回底部松手，外层浮标消失并恢复跟随", async () => {
	const userMsg = {
		id: "u-touch-back-1",
		role: "user",
		content: [{ type: "text", text: "查看过程" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	// 仅过程消息（无最终正文）：jsdom 几何下不触发超长回复停靠，验证纯贴底恢复
	const assistantWork = {
		id: "a-touch-back-1",
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "对比压缩前后抓包..." },
			{ type: "toolCall", id: "tc-touch-back-1", name: "bash", arguments: { command: "python3 probe.py" } },
		],
		timestamp: 1100,
	} as unknown as UiMessage;

	renderList([userMsg, assistantWork], true);
	const outer = container.querySelector<HTMLElement>(".messages")!;
	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll")!;
	expect(outer).not.toBeNull();
	expect(workScroll).not.toBeNull();

	// 外层与小窗都处于贴底状态
	defineScrollMetrics(outer, 1200, 600, 600);
	defineScrollMetrics(workScroll, 600, 300, 300);

	// 等过工作小窗自动吸底的 80ms 程序化滚动保护窗
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 120));
	});

	const dispatchTouch = (type: "touchstart" | "touchmove" | "touchend", clientY: number) => {
		const ev = new Event(type, { bubbles: true, cancelable: true });
		Object.defineProperty(ev, "touches", { value: [{ clientX: 100, clientY }], configurable: true });
		workScroll.dispatchEvent(ev);
	};

	// 手指向下划上翻历史过程：小窗脱离吸底，外层同步脱离跟随并显示浮标
	act(() => {
		dispatchTouch("touchstart", 200);
		dispatchTouch("touchmove", 260);
		workScroll.scrollTop = 0;
		workScroll.dispatchEvent(new Event("scroll", { bubbles: false }));
	});
	expect(container.querySelector(".scroll-bottom"), "小窗上翻后应显示回到底部浮标").not.toBeNull();

	// 手指向上划回底部：触摸期间不恢复吸底，松手时才重新判定底部并恢复外层跟随
	act(() => {
		dispatchTouch("touchmove", 150);
		workScroll.scrollTop = 300;
		workScroll.dispatchEvent(new Event("scroll", { bubbles: false }));
	});
	expect(container.querySelector(".scroll-bottom"), "触摸中尚未松手，浮标暂不消失").not.toBeNull();
	act(() => {
		dispatchTouch("touchend", 150);
	});
	expect(container.querySelector(".scroll-bottom"), "松手时小窗与外层均已贴底，浮标应消失").toBeNull();
});

it("触摸小窗竖向手势让外层脱离跟随但小窗始终贴底，松手后恢复跟随并隐藏浮标", async () => {
	const userMsg = {
		id: "u-touch-lock-back",
		role: "user",
		content: [{ type: "text", text: "查看过程" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const thinkingMsg = {
		id: "a-touch-lock-back",
		role: "assistant",
		content: [{ type: "thinking", thinking: "过程内容" }],
		timestamp: 1100,
	} as unknown as UiMessage;

	renderList([userMsg, thinkingMsg], true);
	const outer = container.querySelector<HTMLElement>(".messages")!;
	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll")!;
	expect(outer).not.toBeNull();
	expect(workScroll).not.toBeNull();

	defineScrollMetrics(outer, 1200, 600, 600);
	defineScrollMetrics(workScroll, 600, 300, 300);

	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 120));
	});

	const dispatchTouch = (type: "touchstart" | "touchmove" | "touchend", clientY: number) => {
		const ev = new Event(type, { bubbles: true, cancelable: true });
		Object.defineProperty(ev, "touches", { value: [{ clientX: 100, clientY }], configurable: true });
		workScroll.dispatchEvent(ev);
	};

	// 1. 小窗起手已贴底时继续向上划（穿透看外层下方）：直接放行，不触发 onWorkTouchLock 锁外层
	act(() => {
		dispatchTouch("touchstart", 200);
		dispatchTouch("touchmove", 170);
		dispatchTouch("touchend", 170);
	});
	expect(container.querySelector(".scroll-bottom"), "底边界起手向外滑应放行外层，不误显浮标").toBeNull();

	// 2. 手指向下划（意图翻看小窗历史）触发 onWorkTouchLock 让外层脱离吸底，但小窗实际未离底
	act(() => {
		dispatchTouch("touchstart", 200);
		dispatchTouch("touchmove", 230);
	});
	expect(container.querySelector(".scroll-bottom"), "外层被触摸锁脱离后应显示浮标").not.toBeNull();

	// 松手时小窗仍贴底：补发贴底通知，外层恢复跟随并隐藏浮标
	act(() => {
		dispatchTouch("touchend", 230);
	});
	expect(container.querySelector(".scroll-bottom"), "松手贴底后外层浮标应消失").toBeNull();
});

it("小窗非触摸滚动滑回底部时隐藏浮标并恢复外层跟随", async () => {
	const userMsg = {
		id: "u-scroll-back",
		role: "user",
		content: [{ type: "text", text: "查看过程" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const thinkingMsg = {
		id: "a-scroll-back",
		role: "assistant",
		content: [{ type: "thinking", thinking: "过程内容" }],
		timestamp: 1100,
	} as unknown as UiMessage;

	renderList([userMsg, thinkingMsg], true);
	const outer = container.querySelector<HTMLElement>(".messages")!;
	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll")!;
	expect(outer).not.toBeNull();
	expect(workScroll).not.toBeNull();

	defineScrollMetrics(outer, 1200, 600, 600);
	defineScrollMetrics(workScroll, 600, 300, 300);

	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 120));
	});

	// 滚轮上翻：小窗与外层均脱离跟随
	act(() => {
		workScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
		workScroll.scrollTop = 0;
		workScroll.dispatchEvent(new Event("scroll", { bubbles: false }));
	});
	expect(container.querySelector(".scroll-bottom"), "小窗上翻后应显示回到底部浮标").not.toBeNull();

	// 滚轮向下回到底部：浮标消失，外层恢复跟随
	act(() => {
		workScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true }));
		workScroll.scrollTop = 300;
		workScroll.dispatchEvent(new Event("scroll", { bubbles: false }));
	});
	expect(container.querySelector(".scroll-bottom"), "小窗滑回底部后浮标应消失").toBeNull();
});

it("触摸小窗锁定外层期间流式正文增高超过 36px，松手小窗贴底仍恢复外层跟随并隐藏浮标", async () => {
	const userMsg = {
		id: "u-touch-grow-1",
		role: "user",
		content: [{ type: "text", text: "分析过程" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const thinkingMsg = (text: string) =>
		({
			id: "a-touch-grow-1",
			role: "assistant",
			content: [{ type: "thinking", thinking: text }],
			timestamp: 1100,
		}) as unknown as UiMessage;

	renderList([userMsg, thinkingMsg("过程内容")], true);
	const outer = container.querySelector<HTMLElement>(".messages")!;
	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll")!;
	expect(outer).not.toBeNull();
	expect(workScroll).not.toBeNull();

	let outerScrollHeight = 1200;
	let outerTop = 600;
	Object.defineProperty(outer, "scrollHeight", { get: () => outerScrollHeight, configurable: true });
	Object.defineProperty(outer, "clientHeight", { value: 600, configurable: true });
	Object.defineProperty(outer, "scrollTop", {
		get: () => outerTop,
		set: (v: number) => {
			outerTop = v;
		},
		configurable: true,
	});
	defineScrollMetrics(workScroll, 600, 300, 300);

	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 120));
	});

	const dispatchTouch = (type: "touchstart" | "touchmove" | "touchend", clientY: number) => {
		const ev = new Event(type, { bubbles: true, cancelable: true });
		Object.defineProperty(ev, "touches", { value: [{ clientX: 100, clientY }], configurable: true });
		workScroll.dispatchEvent(ev);
	};

	// 纵向手势触发触摸锁：外层脱离跟随，scrollTop 被锁定在 600
	act(() => {
		dispatchTouch("touchstart", 200);
		dispatchTouch("touchmove", 230);
	});
	expect(container.querySelector(".scroll-bottom")).not.toBeNull();

	// 锁定期间外层正文仍在流式增高（≥36px），但外层 scrollTop 不变
	outerScrollHeight = 1800;
	renderList([userMsg, thinkingMsg("过程内容持续吐字增长超过一屏")], true);
	expect(outerTop).toBe(600);

	// 松手时小窗贴底：即使当前距底 600px ≥36px，也应按挂起快照恢复跟随并隐藏浮标
	act(() => {
		dispatchTouch("touchend", 230);
	});
	expect(container.querySelector(".scroll-bottom"), "松手贴底后外层应恢复跟随并隐藏浮标").toBeNull();
	expect(outerTop, "外层应重新对齐到底部").toBe(1800);
});

it("外层近底自由浏览时工作小窗卸载的重复贴底通知不得拉回外层，也不清上翻保护窗", async () => {
	const userMsg = {
		id: "u-near-free-1",
		role: "user",
		content: [{ type: "text", text: "查看过程" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const thinkingMsg = {
		id: "a-near-free-1",
		role: "assistant",
		content: [{ type: "thinking", thinking: "过程内容" }],
		timestamp: 1100,
	} as unknown as UiMessage;

	renderList([userMsg, thinkingMsg], true);
	const outer = container.querySelector<HTMLElement>(".messages")!;
	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll")!;
	expect(outer).not.toBeNull();
	expect(workScroll).not.toBeNull();

	defineScrollMetrics(outer, 1200, 600, 600);
	defineScrollMetrics(workScroll, 600, 300, 300);

	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 120));
	});

	// 外层轻微上翻 10px（距底 <36px，仍处近底阈值内）进入用户自由浏览
	act(() => {
		outer.scrollTop = 590;
		outer.dispatchEvent(new WheelEvent("wheel", { deltaY: -10, bubbles: true, cancelable: true }));
	});
	expect(container.querySelector(".scroll-bottom")).not.toBeNull();

	// 工作小窗卸载触发 onWorkAwayChange(clusterId, false) 重复通知
	renderList([userMsg], false);
	expect(container.querySelector(".scroll-bottom"), "外层近底自由浏览不应被小窗贴底通知拉回").not.toBeNull();
	expect(outer.scrollTop).toBe(590);

	// 上翻保护窗内继续上滚：不得被 reassert 拉回底部
	act(() => {
		outer.scrollTop = 580;
		outer.dispatchEvent(new Event("scroll"));
	});
	expect(outer.scrollTop).toBe(580);
	expect(container.querySelector(".scroll-bottom")).not.toBeNull();
});

it("已完成工作小窗手动展开时初始 RO 回调不拉底，内容收缩实际贴底时才恢复吸底", () => {
	const roCallbacks = new Map<Element, ResizeObserverCallback>();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			private cb: ResizeObserverCallback;
			constructor(cb: ResizeObserverCallback) {
				this.cb = cb;
			}
			observe(target: Element) {
				roCallbacks.set(target, this.cb);
			}
			unobserve(target: Element) {
				roCallbacks.delete(target);
			}
			disconnect() {
				roCallbacks.clear();
			}
		},
	);

	const userMsg = {
		id: "u-done-expand-1",
		role: "user",
		content: [{ type: "text", text: "查看历史过程" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const thinkingMsg = {
		id: "a-done-expand-1",
		role: "assistant",
		content: [{ type: "thinking", thinking: "历史思考" }],
		timestamp: 1100,
	} as unknown as UiMessage;

	renderList([userMsg, thinkingMsg], false);
	const toggle = container.querySelector<HTMLButtonElement>(".work-cluster-toggle")!;
	expect(toggle).not.toBeNull();
	act(() => toggle.click());

	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll")!;
	const workInner = container.querySelector<HTMLElement>(".work-cluster-scroll-inner")!;
	expect(workScroll).not.toBeNull();
	expect(workInner).not.toBeNull();
	const roCb = roCallbacks.get(workInner);
	expect(roCb).toBeDefined();

	let scrollHeight = 600;
	let scrollTop = 0;
	Object.defineProperty(workScroll, "scrollHeight", { get: () => scrollHeight, configurable: true });
	Object.defineProperty(workScroll, "clientHeight", { value: 300, configurable: true });
	Object.defineProperty(workScroll, "scrollTop", {
		get: () => scrollTop,
		set: (v: number) => {
			scrollTop = Math.min(v, Math.max(0, scrollHeight - 300));
		},
		configurable: true,
	});

	// 初始 RO 回调：已完成小窗不应把内部滚动从顶部拉到底部
	act(() => roCb!([], {} as ResizeObserver));
	expect(scrollTop, "已完成小窗展开时初始 RO 回调不应拉底").toBe(0);

	// 用户手动滚离底部：上报脱离并显示外层浮标
	act(() => {
		workScroll.scrollTop = 100;
		workScroll.dispatchEvent(new Event("scroll", { bubbles: false }));
	});
	expect(container.querySelector(".scroll-bottom")).not.toBeNull();

	// 内容收缩到实际贴底（gap<=1）：RO 应恢复吸底并隐藏外层浮标
	scrollHeight = 400;
	act(() => roCb!([], {} as ResizeObserver));
	expect(scrollTop).toBe(100);
	expect(container.querySelector(".scroll-bottom"), "内容收缩实际贴底后应恢复吸底").toBeNull();
});

it("触摸小窗期间 RO 不得抢先恢复吸底撤销外层浮标，松手贴底才恢复", async () => {
	const roCallbacks = new Map<Element, ResizeObserverCallback>();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			private cb: ResizeObserverCallback;
			constructor(cb: ResizeObserverCallback) {
				this.cb = cb;
			}
			observe(target: Element) {
				roCallbacks.set(target, this.cb);
			}
			unobserve(target: Element) {
				roCallbacks.delete(target);
			}
			disconnect() {
				roCallbacks.clear();
			}
		},
	);

	const userMsg = {
		id: "u-touch-ro-1",
		role: "user",
		content: [{ type: "text", text: "查看过程" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const thinkingMsg = {
		id: "a-touch-ro-1",
		role: "assistant",
		content: [{ type: "thinking", thinking: "过程内容" }],
		timestamp: 1100,
	} as unknown as UiMessage;

	renderList([userMsg, thinkingMsg], true);
	const outer = container.querySelector<HTMLElement>(".messages")!;
	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll")!;
	const workInner = container.querySelector<HTMLElement>(".work-cluster-scroll-inner")!;
	expect(outer).not.toBeNull();
	expect(workScroll).not.toBeNull();
	expect(workInner).not.toBeNull();
	const roCb = roCallbacks.get(workInner);
	expect(roCb).toBeDefined();

	defineScrollMetrics(outer, 1200, 600, 600);
	defineScrollMetrics(workScroll, 600, 300, 300);

	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 120));
	});

	const dispatchTouch = (type: "touchstart" | "touchmove" | "touchend", clientY: number) => {
		const ev = new Event(type, { bubbles: true, cancelable: true });
		Object.defineProperty(ev, "touches", { value: [{ clientX: 100, clientY }], configurable: true });
		workScroll.dispatchEvent(ev);
	};

	act(() => {
		dispatchTouch("touchstart", 200);
		dispatchTouch("touchmove", 230);
	});
	expect(container.querySelector(".scroll-bottom")).not.toBeNull();

	// 触摸中内容贴底并触发 RO：不得抢先 setWorkStick(true) 撤销外层浮标
	act(() => roCb!([], {} as ResizeObserver));
	expect(container.querySelector(".scroll-bottom"), "触摸中 RO 不得抢先恢复吸底").not.toBeNull();

	// 松手时小窗贴底才恢复外层跟随并隐藏浮标
	act(() => {
		dispatchTouch("touchend", 230);
	});
	expect(container.querySelector(".scroll-bottom")).toBeNull();
});

it("程序化滚动保护窗内滚轮微上翻不得被彻底贴底恢复覆盖", async () => {
	const nowSpy = vi.spyOn(performance, "now");
	nowSpy.mockReturnValue(1000);

	const userMsg = {
		id: "u-prog-wheel-1",
		role: "user",
		content: [{ type: "text", text: "查看过程" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const thinkingMsg = (text: string) =>
		({
			id: "a-prog-wheel-1",
			role: "assistant",
			content: [{ type: "thinking", thinking: text }],
			timestamp: 1100,
		}) as unknown as UiMessage;

	renderList([userMsg, thinkingMsg("初始")], true);
	const outer = container.querySelector<HTMLElement>(".messages")!;
	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll")!;
	expect(outer).not.toBeNull();
	expect(workScroll).not.toBeNull();

	let outerTop = 600;
	Object.defineProperty(outer, "scrollHeight", { value: 1200, configurable: true });
	Object.defineProperty(outer, "clientHeight", { value: 600, configurable: true });
	Object.defineProperty(outer, "scrollTop", {
		get: () => outerTop,
		set: (v: number) => {
			outerTop = Math.min(v, 600);
		},
		configurable: true,
	});

	let scrollHeight = 600;
	let scrollTop = 300;
	Object.defineProperty(workScroll, "scrollHeight", { get: () => scrollHeight, configurable: true });
	Object.defineProperty(workScroll, "clientHeight", { value: 300, configurable: true });
	Object.defineProperty(workScroll, "scrollTop", {
		get: () => scrollTop,
		set: (v: number) => {
			scrollTop = Math.min(v, Math.max(0, scrollHeight - 300));
		},
		configurable: true,
	});

	// 流式吐字撑高小窗内容：useLayoutEffect 同步吸底并进入 80ms 程序化保护窗
	scrollHeight = 700;
	renderList([userMsg, thinkingMsg("初始+新增内容")], true);
	expect(scrollTop).toBe(400);

	// 保护窗内滚轮微上翻 0.8px：不得因 gap<=1 被恢复吸底覆盖而撤销脱离态
	act(() => {
		workScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true, cancelable: true }));
		scrollTop = 399.2;
		workScroll.dispatchEvent(new Event("scroll", { bubbles: false }));
	});
	expect(container.querySelector(".scroll-bottom"), "滚轮微上翻意图不应被保护窗恢复吸底覆盖").not.toBeNull();
});

it("发送新消息时清理旧工作小窗脱离记录并隐藏浮标", async () => {
	const userMsg = {
		id: "u-nonce-clear-1",
		role: "user",
		content: [{ type: "text", text: "查看过程" }],
		timestamp: 1000,
	} as unknown as UiMessage;
	const thinkingMsg = {
		id: "a-nonce-clear-1",
		role: "assistant",
		content: [{ type: "thinking", thinking: "过程内容" }],
		timestamp: 1100,
	} as unknown as UiMessage;

	renderList([userMsg, thinkingMsg], true);
	const outer = container.querySelector<HTMLElement>(".messages")!;
	const workScroll = container.querySelector<HTMLElement>(".work-cluster-scroll")!;
	expect(outer).not.toBeNull();
	expect(workScroll).not.toBeNull();

	defineScrollMetrics(outer, 1200, 600, 600);
	defineScrollMetrics(workScroll, 600, 300, 300);

	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 120));
	});

	// 小窗上翻脱离：外层显示浮标
	act(() => {
		workScroll.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }));
		workScroll.scrollTop = 0;
		workScroll.dispatchEvent(new Event("scroll", { bubbles: false }));
	});
	expect(container.querySelector(".scroll-bottom")).not.toBeNull();

	// 用户发送新消息（userPromptNonce 递增）：清理脱离记录并隐藏浮标
	renderList([userMsg, thinkingMsg], true, 1);
	expect(container.querySelector(".scroll-bottom"), "发送新消息后旧小窗脱离浮标应消失").toBeNull();
});
