// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useAppHostBridges } from "../../web/src/hooks/useAppHostBridges.js";
import { registerFocusSink } from "../../web/src/composer-bridge.js";
import type { ChatState } from "../../web/src/chat/chat-types.js";
import type { Translate } from "../../web/src/i18n.js";

let root: Root | null = null;

afterEach(() => {
	act(() => root?.unmount());
	root = null;
	document.body.innerHTML = "";
});

function mountProbe(chatOverrides: Partial<ChatState> = {}) {
	const chat = {
		ready: true,
		state: { conversationId: "conv-1", cwd: "/tmp/project" },
		activeConversationId: "conv-1",
		terminals: [],
		...chatOverrides,
	} as unknown as ChatState;
	const send = vi.fn(() => true);
	const terminal = { create: vi.fn(), restart: vi.fn(), select: vi.fn() };
	const setView = vi.fn();
	const setTermDrawerOpen = vi.fn();
	const t = ((key: string) => key) as Translate;

	function Probe() {
		useAppHostBridges({
			cwd: "/tmp/project",
			t,
			pushNotice: vi.fn(),
			setView,
			setActiveGroupId: vi.fn(),
			chat,
			send,
			terminal,
			setTermDrawerOpen,
		});
		return null;
	}

	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(createElement(Probe));
	});
	return { send, terminal, setView, setTermDrawerOpen };
}

function dispatch(name: string, detail: unknown) {
	act(() => {
		window.dispatchEvent(new CustomEvent(name, { detail }));
	});
}

describe("useAppHostBridges 全局命令事件", () => {
	it("plugin-run-command：新建终端并切到终端视图", () => {
		const p = mountProbe();
		dispatch("pi-web-ui:plugin-run-command", { title: "启动服务", command: "npm run dev" });

		expect(p.terminal.create).toHaveBeenCalledTimes(1);
		expect(p.terminal.create).toHaveBeenCalledWith(
			expect.objectContaining({
				conversationId: "conv-1",
				title: "启动服务",
				cwd: "/tmp/project",
				running: true,
				command: { name: "启动服务", command: "npm run dev", cwd: "${pwd}" },
			}),
		);
		expect(p.terminal.select).toHaveBeenCalledTimes(1);
		expect(p.setTermDrawerOpen).toHaveBeenCalledWith(true);
		expect(p.setView).toHaveBeenCalledWith("terminal");
	});

	it("plugin-run-command：已有同名终端时重启并复用", () => {
		const p = mountProbe({
			terminals: [
				{
					id: "term-1",
					conversationId: "conv-1",
					title: "启动服务",
					cwd: "/tmp/project",
					cols: 80,
					rows: 24,
				} as never,
			],
		});
		dispatch("pi-web-ui:plugin-run-command", { title: "启动服务", command: "npm run dev" });

		expect(p.terminal.restart).toHaveBeenCalledWith("term-1");
		expect(p.terminal.create).not.toHaveBeenCalled();
		expect(p.send).toHaveBeenCalledWith(
			expect.objectContaining({ type: "run_command", terminalId: "term-1", conversationId: "conv-1" }),
		);
		expect(p.terminal.select).toHaveBeenCalledWith("term-1");
	});

	it("switch-conversation：切回聊天并聚焦输入框", () => {
		const focus = vi.fn();
		registerFocusSink(focus);
		const p = mountProbe();
		dispatch("pi-web-ui:switch-conversation", "conv-2");

		expect(p.setView).toHaveBeenCalledWith("chat");
		expect(p.send).toHaveBeenCalledWith({ type: "switch_conversation", id: "conv-2" });
		expect(focus).toHaveBeenCalledTimes(1);
		registerFocusSink(null);
	});
});

describe("useAppHostBridges 移动端软键盘弹起过渡", () => {
	const origUA = Object.getOwnPropertyDescriptor(navigator, "userAgent");
	const origMaxTouch = Object.getOwnPropertyDescriptor(navigator, "maxTouchPoints");
	const origInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
	const origInnerWidth = Object.getOwnPropertyDescriptor(window, "innerWidth");
	const origVV = Object.getOwnPropertyDescriptor(window, "visualViewport");
	const origMatchMedia = window.matchMedia;
	const origRaf = window.requestAnimationFrame;
	const origCancelRaf = window.cancelAnimationFrame;
	let vv: EventTarget & { height: number; width: number; offsetTop: number };
	let innerHeightValue = 844;

	beforeEach(() => {
		vi.useFakeTimers();
		Object.defineProperty(navigator, "userAgent", {
			value: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
			configurable: true,
		});
		Object.defineProperty(navigator, "maxTouchPoints", { value: 5, configurable: true });
		(window as unknown as { matchMedia: (q: string) => MediaQueryList }).matchMedia = (query: string) =>
			({
				matches: query.includes("pointer: coarse") || query.includes("hover: none"),
				media: query,
				onchange: null,
				addListener: () => {},
				removeListener: () => {},
				addEventListener: () => {},
				removeEventListener: () => {},
				dispatchEvent: () => false,
			}) as unknown as MediaQueryList;
		innerHeightValue = 844;
		Object.defineProperty(window, "innerHeight", { get: () => innerHeightValue, configurable: true });
		Object.defineProperty(window, "innerWidth", { get: () => 390, configurable: true });
		vv = Object.assign(new EventTarget(), { height: 844, width: 390, offsetTop: 0 });
		Object.defineProperty(window, "visualViewport", { value: vv, configurable: true });
		window.requestAnimationFrame = ((cb: FrameRequestCallback) =>
			window.setTimeout(() => cb(performance.now()), 16)) as unknown as typeof window.requestAnimationFrame;
		window.cancelAnimationFrame = ((id: number) => window.clearTimeout(id)) as typeof window.cancelAnimationFrame;
	});

	afterEach(() => {
		vi.useRealTimers();
		if (origUA) Object.defineProperty(navigator, "userAgent", origUA);
		if (origMaxTouch) Object.defineProperty(navigator, "maxTouchPoints", origMaxTouch);
		if (origInnerHeight) Object.defineProperty(window, "innerHeight", origInnerHeight);
		if (origInnerWidth) Object.defineProperty(window, "innerWidth", origInnerWidth);
		if (origVV) Object.defineProperty(window, "visualViewport", origVV);
		else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
		(window as unknown as { matchMedia: unknown }).matchMedia = origMatchMedia;
		window.requestAnimationFrame = origRaf;
		window.cancelAnimationFrame = origCancelRaf;
	});

	it("focusin 预锁旧高度后布局视口骤缩：不闪缩，直接从旧 px 过渡到新 px 并保留锁定", () => {
		mountProbe();
		const input = document.createElement("textarea");
		document.body.appendChild(input);
		act(() => {
			input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
		});
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("844px");

		innerHeightValue = 520;
		vv.height = 520;
		act(() => {
			vv.dispatchEvent(new Event("resize"));
		});
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("844px");
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(false);

		act(() => {
			vi.advanceTimersByTime(16);
		});
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(true);
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("520px");

		act(() => {
			vi.advanceTimersByTime(230);
		});
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(false);
		// 锁定高度保留到收起，期间键盘高度再变也不会先闪缩
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("520px");
	});

	it("未经过 focusin 预锁时布局视口骤缩仍兜底：先锁旧高度，下一帧过渡到新高度", () => {
		mountProbe();
		innerHeightValue = 520;
		vv.height = 520;
		act(() => {
			vv.dispatchEvent(new Event("resize"));
		});
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("844px");
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(false);

		act(() => {
			vi.advanceTimersByTime(16);
		});
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(true);
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("520px");

		act(() => {
			vi.advanceTimersByTime(230);
		});
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(false);
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("520px");
	});

	it("仅 visualViewport 变矮而布局视口未缩时（iOS Safari）不做弹起过渡", () => {
		mountProbe();
		const input = document.createElement("textarea");
		document.body.appendChild(input);
		act(() => {
			input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
		});
		vv.height = 520;
		act(() => {
			vv.dispatchEvent(new Event("resize"));
		});
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(false);
	});

	it("window resize 先到（布局先变）时立即启动弹起过渡，后续 visualViewport 变矮不重复触发", () => {
		mountProbe();
		innerHeightValue = 520;
		act(() => {
			window.dispatchEvent(new Event("resize"));
		});
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("844px");
		act(() => {
			vi.advanceTimersByTime(16);
		});
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(true);
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("520px");

		vv.height = 520;
		act(() => {
			vv.dispatchEvent(new Event("resize"));
		});
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("520px");
	});

	it("弹起过渡待启动时紧随的第二个 resize（window + visualViewport 同帧到达）不会抢先改锁定高度导致瞬跳", () => {
		mountProbe();
		const input = document.createElement("textarea");
		document.body.appendChild(input);
		act(() => {
			input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
		});
		innerHeightValue = 520;
		act(() => {
			window.dispatchEvent(new Event("resize"));
		});
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("844px");
		// 同一帧内 visualViewport resize 紧跟到达，rAF 还没执行
		vv.height = 520;
		act(() => {
			vv.dispatchEvent(new Event("resize"));
		});
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("844px");
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(false);

		act(() => {
			vi.advanceTimersByTime(16);
		});
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(true);
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("520px");
	});

	it("弹起过渡期间布局高度再变（如地址栏收起 +60px）：重定向目标高度并顺延过渡，避免底部留空白", () => {
		mountProbe();
		const input = document.createElement("textarea");
		document.body.appendChild(input);
		act(() => {
			input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
		});
		innerHeightValue = 520;
		vv.height = 520;
		act(() => {
			vv.dispatchEvent(new Event("resize"));
		});
		act(() => {
			vi.advanceTimersByTime(16);
		});
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(true);
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("520px");

		innerHeightValue = 580;
		vv.height = 580;
		act(() => {
			vv.dispatchEvent(new Event("resize"));
		});
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("580px");
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(true);

		act(() => {
			vi.advanceTimersByTime(230);
		});
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(false);
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("580px");
	});

	it("弹起过渡期间布局高度变化但未收到新 resize 时，过渡结束也会对齐当前布局高度", () => {
		mountProbe();
		innerHeightValue = 520;
		vv.height = 520;
		act(() => {
			vv.dispatchEvent(new Event("resize"));
		});
		act(() => {
			vi.advanceTimersByTime(16);
		});
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("520px");
		innerHeightValue = 580;
		act(() => {
			vi.advanceTimersByTime(230);
		});
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(false);
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("580px");
	});

	it("弹起过渡未结束时收起会清理锁定与弹起类并进入收起过渡", () => {
		mountProbe();
		innerHeightValue = 520;
		vv.height = 520;
		act(() => {
			vv.dispatchEvent(new Event("resize"));
		});
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("844px");

		innerHeightValue = 844;
		vv.height = 844;
		act(() => {
			vv.dispatchEvent(new Event("resize"));
		});
		expect(document.documentElement.style.getPropertyValue("--kbd-lock-h")).toBe("");
		expect(document.documentElement.classList.contains("kbd-show-anim")).toBe(false);
		expect(document.documentElement.style.getPropertyValue("--kbd-dismiss-pad")).toBe("324px");

		act(() => {
			vi.advanceTimersByTime(16);
		});
		expect(document.documentElement.classList.contains("kbd-dismiss-anim")).toBe(true);
		expect(document.documentElement.style.getPropertyValue("--kbd-dismiss-pad")).toBe("0px");

		act(() => {
			vi.advanceTimersByTime(210);
		});
		expect(document.documentElement.classList.contains("kbd-dismiss-anim")).toBe(false);
		expect(document.documentElement.style.getPropertyValue("--kbd-dismiss-pad")).toBe("");
	});
});
