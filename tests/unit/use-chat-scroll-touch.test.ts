// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { createChatScrollFsmState, type ChatScrollFsmState } from "../../web/src/components/chat-scroll-fsm";
import { useChatScroll, type UseChatScrollReturn } from "../../web/src/components/use-chat-scroll";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * 手机端触摸滚动：步进增量方向判定、重新吸底距离阈值、长惯性续期、内层可滚动容器隔离。
 * harness 用可控 scrollTop/scrollHeight 的伪滚动元素驱动 useChatScroll 的命令式入口。
 */
describe("useChatScroll — 触摸步进方向 / 吸底距离 / 长惯性续期", () => {
	let container: HTMLDivElement | null = null;
	let root: ReturnType<typeof createRoot> | null = null;

	afterEach(() => {
		if (root) act(() => root?.unmount());
		container?.remove();
		root = null;
		container = null;
		vi.useRealTimers();
	});

	function mountHarness(overrides?: {
		hasEarlier?: boolean;
		loadEarlier?: () => void;
		fsmRef?: { current: ChatScrollFsmState };
	}) {
		let latest: UseChatScrollReturn | null = null;
		const scrollEl = document.createElement("div");
		let st = 500;
		let sh = 2000;
		Object.defineProperty(scrollEl, "scrollHeight", { get: () => sh, configurable: true });
		Object.defineProperty(scrollEl, "clientHeight", { value: 600, configurable: true });
		Object.defineProperty(scrollEl, "scrollTop", {
			get: () => st,
			set: (v: number) => {
				st = v;
			},
			configurable: true,
		});

		function Harness() {
			const scrollRef = useRef<HTMLDivElement | null>(scrollEl);
			latest = useChatScroll({
				scrollRef,
				messages: [],
				questions: [],
				hasEarlier: overrides?.hasEarlier ?? false,
				loadEarlier: overrides?.loadEarlier ?? (() => {}),
				fsmRef: overrides?.fsmRef,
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
			setScrollTop(v: number) {
				st = v;
			},
			setScrollHeight(v: number) {
				sh = v;
			},
			getScrollTop() {
				return st;
			},
		};
	}

	const touch = (clientY: number) => ({ touches: [{ clientY }] }) as any;

	it("[修复] 单指往返：先向下滑脱离吸底，再回推向上（步进 <= -4）切回向下意图；距底 60px 不提前吸底", () => {
		const h = mountHarness();
		act(() => {
			h.api.handleTouchStart(touch(300));
		});
		// 距底设为 60px（旧阈值 96 内会被吸底，新阈值 36 外应保持脱离）
		h.setScrollTop(1340);

		act(() => {
			h.api.handleTouchMove(touch(330));
		});
		expect(h.api.escapedRef.current).toBe(true);
		expect(h.api.stickRef.current).toBe(false);

		// 回推：相对上一步 -30px，方向切换为向下
		act(() => {
			h.api.handleTouchMove(touch(300));
		});
		// 距底 60px → 不吸底（修复前 <96 会吸）
		expect(h.api.stickRef.current).toBe(false);
		expect(h.api.escapedRef.current).toBe(true);
	});

	it("向上滑到距底 < 36px 允许重新吸底", () => {
		const h = mountHarness();
		act(() => {
			h.api.handleTouchStart(touch(300));
			h.api.handleTouchMove(touch(330));
		});
		expect(h.api.escapedRef.current).toBe(true);
		h.setScrollTop(1370); // 距底 30px
		act(() => {
			h.api.handleTouchMove(touch(300));
		});
		expect(h.api.stickRef.current).toBe(true);
		expect(h.api.escapedRef.current).toBe(false);
	});

	it("[修复] 微颤 < 4px 不切换方向：向上滑脱离后，手指回抖 3px 不触发向下意图/吸底判定", () => {
		const h = mountHarness();
		act(() => {
			h.api.handleTouchStart(touch(300));
			h.api.handleTouchMove(touch(330));
		});
		expect(h.api.escapedRef.current).toBe(true);

		h.setScrollTop(1370); // 距底 30px，若误切向下会吸底
		act(() => {
			h.api.handleTouchMove(touch(327));
		});
		// 微颤被忽略：步进基准未推进，仍视为向上意图
		expect(h.api.escapedRef.current).toBe(true);
		expect(h.api.stickRef.current).toBe(false);
	});

	it("[修复] 长惯性：touchend 后 >1800ms 仍持续 dSt<0 惯性滚动，保护窗随滚动续期，不被拉回底", () => {
		vi.useFakeTimers();
		vi.setSystemTime(20000);
		const h = mountHarness();

		act(() => {
			h.api.handleTouchStart(touch(300));
			h.api.handleTouchMove(touch(360));
			window.dispatchEvent(new Event("touchend"));
		});
		expect(h.api.escapedRef.current).toBe(true);

		// 先在保护窗内滚一段，让 prevStRef 对齐当前 scrollTop
		h.setScrollTop(480);
		act(() => {
			h.api.onScroll();
		});

		// 以 500ms 步长持续向上惯性滚 4000ms（远超 1800ms 保护窗），每步 dSt<0
		for (let i = 0; i < 8; i++) {
			vi.advanceTimersByTime(500);
			h.setScrollTop(480 - (i + 1) * 20);
			act(() => {
				h.api.onScroll();
			});
			expect(h.api.escapedRef.current).toBe(true);
			expect(h.api.stickRef.current).toBe(false);
			expect(h.getScrollTop()).toBe(480 - (i + 1) * 20);
		}
	});

	it("惯性停止后保护窗不再续期：>1800ms 无滚动后再被布局抖动拉扯可重新吸底", () => {
		vi.useFakeTimers();
		vi.setSystemTime(30000);
		const h = mountHarness();

		act(() => {
			h.api.handleTouchStart(touch(300));
			h.api.handleTouchMove(touch(360));
			window.dispatchEvent(new Event("touchend"));
		});
		expect(h.api.escapedRef.current).toBe(true);

		h.setScrollTop(480);
		act(() => {
			h.api.onScroll();
		});
		// 无滚动 2000ms，保护窗自然过期
		vi.advanceTimersByTime(2000);
		// 距底 < 36 时向下滚动触发吸底（非程序化，无向上意图）
		h.setScrollTop(1370);
		act(() => {
			h.api.onScroll();
		});
		expect(h.api.stickRef.current).toBe(true);
	});

	it("[修复] touchstart 命中可滚动内层容器（工具输出 pre）且内层 scrollTop > 0 时，本次触摸不脱离外层吸底", () => {
		const h = mountHarness();
		// 选择器是 ".toolcall-output pre"：pre 嵌在 .toolcall-output 容器内且自身可滚动、尚未回滚到顶
		const wrap = document.createElement("div");
		wrap.className = "toolcall-output";
		const pre = document.createElement("pre");
		Object.defineProperty(pre, "scrollHeight", { value: 500, configurable: true });
		Object.defineProperty(pre, "clientHeight", { value: 100, configurable: true });
		Object.defineProperty(pre, "scrollTop", { value: 120, writable: true, configurable: true });
		wrap.appendChild(pre);

		act(() => {
			h.api.handleTouchStart({ touches: [{ clientY: 300 }], target: pre } as any);
			h.api.handleTouchMove({ touches: [{ clientY: 350 }], target: pre } as any);
		});
		expect(h.api.escapedRef.current).toBe(false);
		expect(h.api.stickRef.current).toBe(true);
	});

	it("[修复] touchstart 命中可滚动内层容器但内层已到顶（scrollTop === 0）时，手指下滑正常脱离外层吸底", () => {
		const h = mountHarness();
		const wrap = document.createElement("div");
		wrap.className = "toolcall-output";
		const pre = document.createElement("pre");
		Object.defineProperty(pre, "scrollHeight", { value: 500, configurable: true });
		Object.defineProperty(pre, "clientHeight", { value: 100, configurable: true });
		Object.defineProperty(pre, "scrollTop", { value: 0, writable: true, configurable: true });
		wrap.appendChild(pre);

		act(() => {
			h.api.handleTouchStart({ touches: [{ clientY: 300 }], target: pre } as any);
			h.api.handleTouchMove({ touches: [{ clientY: 350 }], target: pre } as any);
		});
		expect(h.api.escapedRef.current).toBe(true);
		expect(h.api.stickRef.current).toBe(false);
	});

	it("[修复] 流式期间手指刚按住屏幕尚未拖动时，非强制 pinToBottom 严禁写 scrollTop 抢占手势", () => {
		const h = mountHarness();
		h.setScrollHeight(2000);
		h.setScrollTop(1400);

		act(() => {
			h.api.handleTouchStart(touch(300));
		});
		// 流式新文本到达撑高 scrollHeight，此时手指仍按在屏幕上，非强制 pinToBottom 必须静默让权
		h.setScrollHeight(2200);
		act(() => {
			h.api.pinToBottom();
		});
		expect(h.getScrollTop()).toBe(1400);

		// 松手且未脱离吸底后，下一帧流式追加恢复正常贴底
		act(() => {
			window.dispatchEvent(new Event("touchend"));
		});
		act(() => {
			h.api.pinToBottom();
		});
		expect(h.getScrollTop()).toBe(2200);
	});

	it("touchstart 命中不可滚动内层容器（内容未溢出）时，仍正常脱离外层吸底", () => {
		const h = mountHarness();
		const pre = document.createElement("pre");
		pre.className = "codemode-code";
		Object.defineProperty(pre, "scrollHeight", { value: 100, configurable: true });
		Object.defineProperty(pre, "clientHeight", { value: 100, configurable: true });
		document.body.appendChild(pre);

		act(() => {
			h.api.handleTouchStart({ touches: [{ clientY: 300 }], target: pre } as any);
			h.api.handleTouchMove({ touches: [{ clientY: 350 }], target: pre } as any);
		});
		expect(h.api.escapedRef.current).toBe(true);
		expect(h.api.stickRef.current).toBe(false);
	});

	it("[修复] 手势滑回距底 < 36px 重新吸底时，统一状态机同步回归 stick-bottom", () => {
		const fsmRef = { current: createChatScrollFsmState() };
		const h = mountHarness({ fsmRef });
		act(() => {
			h.api.handleTouchStart(touch(300));
			h.api.handleTouchMove(touch(340)); // 脱离吸底
		});
		expect(h.api.stickRef.current).toBe(false);
		expect(fsmRef.current.mode).toBe("user-free");

		h.setScrollTop(1380); // 距底 20px < 36px
		act(() => {
			h.api.handleTouchMove(touch(320)); // 回推向下
		});
		expect(h.api.stickRef.current).toBe(true);
		expect(fsmRef.current.mode).toBe("stick-bottom");
	});

	it("[修复] 内容折叠导致 scrollHeight 回缩（dSh < 0）触发浏览器钳位 dSt < 0 时，不误触发 loadEarlier", () => {
		const loadEarlier = vi.fn();
		const h = mountHarness({ hasEarlier: true, loadEarlier });
		h.setScrollHeight(1200);
		h.setScrollTop(600);
		act(() => {
			h.api.onScroll();
		});
		loadEarlier.mockClear();

		// 模拟工具卡/思考块自动折叠：内容变矮 300px，浏览器强制钳位 scrollTop 同步减 300px
		h.setScrollHeight(900);
		h.setScrollTop(300);
		act(() => {
			h.api.onScroll();
		});
		expect(loadEarlier).not.toHaveBeenCalled();
	});

	it("滑动中途距顶 > 600px 时不抢跑触发 loadEarlier", () => {
		vi.useFakeTimers();
		const loadEarlier = vi.fn();
		const h = mountHarness({ hasEarlier: true, loadEarlier });
		h.setScrollTop(720);
		act(() => {
			h.api.handleTouchStart(touch(300));
			h.api.handleTouchMove(touch(380));
			h.api.onScroll();
			h.api.handleTouchEnd();
		});
		vi.advanceTimersByTime(300);
		expect(loadEarlier).not.toHaveBeenCalled();
	});

	it("桌面端滚轮距顶 <= 600px 时 0ms 立即自动触发 loadEarlier", () => {
		const loadEarlier = vi.fn();
		const h = mountHarness({ hasEarlier: true, loadEarlier });
		h.setScrollTop(500);
		act(() => {
			h.api.handleWheel({ deltaY: -80, target: document.createElement("div") } as any);
		});
		expect(loadEarlier).toHaveBeenCalledTimes(1);
	});

	it("触屏按住停在距顶 <= 600px 时不触发 loadEarlier，松手后持续惯性滚动推迟计时，停稳 50ms 触发", () => {
		vi.useFakeTimers();
		const loadEarlier = vi.fn();
		const h = mountHarness({ hasEarlier: true, loadEarlier });

		h.setScrollTop(400);
		act(() => {
			h.api.handleTouchStart(touch(200));
			h.api.handleTouchMove(touch(260));
			h.api.onScroll();
		});
		// 手指仍按在屏幕上，即使超过 300ms 也不抢跑
		vi.advanceTimersByTime(300);
		expect(loadEarlier).not.toHaveBeenCalled();

		// 松手后 30ms 内仍在惯性滑行，重置 50ms 防抖
		act(() => {
			h.api.handleTouchEnd();
		});
		vi.advanceTimersByTime(30);
		expect(loadEarlier).not.toHaveBeenCalled();
		h.setScrollTop(200);
		act(() => {
			h.api.onScroll();
		});
		vi.advanceTimersByTime(49);
		expect(loadEarlier).not.toHaveBeenCalled();

		// 彻底停稳满 50ms 后自动触发一次
		vi.advanceTimersByTime(2);
		expect(loadEarlier).toHaveBeenCalledTimes(1);
	});

	it("[修复] 工作小窗 .work-cluster-scroll 内滚轮向上/向下且内层仍可滚时，不脱离外层吸底也不触发 loadEarlier", () => {
		const loadEarlier = vi.fn();
		const h = mountHarness({ hasEarlier: true, loadEarlier });
		h.setScrollTop(100);
		const workScroll = document.createElement("div");
		workScroll.className = "work-cluster-scroll";
		const inner = document.createElement("div");
		workScroll.appendChild(inner);
		Object.defineProperty(workScroll, "scrollHeight", { value: 600, configurable: true });
		Object.defineProperty(workScroll, "clientHeight", { value: 200, configurable: true });
		Object.defineProperty(workScroll, "scrollTop", { value: 150, writable: true, configurable: true });

		// 向上滚轮：内层 scrollTop=150 > 0，应由内层消费，不脱离外层吸底也不触发 loadEarlier
		act(() => {
			h.api.handleWheel({ deltaY: -60, target: inner } as any);
		});
		expect(h.api.escapedRef.current).toBe(false);
		expect(h.api.stickRef.current).toBe(true);
		expect(loadEarlier).not.toHaveBeenCalled();

		// 向下滚轮：内层距离底部仍有 250px，同样由内层消费，不误改外层状态
		act(() => {
			h.api.handleWheel({ deltaY: 60, target: inner } as any);
		});
		expect(h.api.escapedRef.current).toBe(false);
		expect(h.api.stickRef.current).toBe(true);
	});

	it("嵌套内层滚动容器（工作小窗内嵌思考块）：仅当整条祖先链均到顶时才放行外层脱离吸底", () => {
		const loadEarlier = vi.fn();
		const h = mountHarness({ hasEarlier: true, loadEarlier });
		h.setScrollTop(100);
		const workScroll = document.createElement("div");
		workScroll.className = "work-cluster-scroll";
		const thinkingBody = document.createElement("div");
		thinkingBody.className = "thinking-body";
		const leaf = document.createElement("span");
		thinkingBody.appendChild(leaf);
		workScroll.appendChild(thinkingBody);

		Object.defineProperty(workScroll, "scrollHeight", { value: 600, configurable: true });
		Object.defineProperty(workScroll, "clientHeight", { value: 200, configurable: true });
		Object.defineProperty(workScroll, "scrollTop", { value: 120, writable: true, configurable: true });

		Object.defineProperty(thinkingBody, "scrollHeight", { value: 300, configurable: true });
		Object.defineProperty(thinkingBody, "clientHeight", { value: 100, configurable: true });
		Object.defineProperty(thinkingBody, "scrollTop", { value: 0, writable: true, configurable: true });

		// 思考块已到顶，但外层工作小窗 scrollTop=120 仍可向上滚：触摸/滚轮都不应提前脱离外层吸底
		act(() => {
			h.api.handleTouchStart({ touches: [{ clientX: 100, clientY: 200 }], target: leaf } as any);
			h.api.handleTouchMove({ touches: [{ clientX: 100, clientY: 230 }], target: leaf } as any);
		});
		expect(h.api.escapedRef.current).toBe(false);
		expect(h.api.stickRef.current).toBe(true);

		act(() => {
			h.api.handleWheel({ deltaY: -60, target: leaf } as any);
		});
		expect(h.api.escapedRef.current).toBe(false);

		// 两者均到顶（含浮点容差 <=1px）：放行外层脱离吸底
		workScroll.scrollTop = 0.4;
		act(() => {
			h.api.handleTouchStart({ touches: [{ clientX: 100, clientY: 200 }], target: leaf } as any);
			h.api.handleTouchMove({ touches: [{ clientX: 100, clientY: 230 }], target: leaf } as any);
		});
		expect(h.api.escapedRef.current).toBe(true);
		expect(h.api.stickRef.current).toBe(false);

		// 内层思考块仅 3px 亚像素溢出（<=4px 视为不可滚），应跳过它直接命中可滚祖先 workScroll（向下仍可滚）
		Object.defineProperty(thinkingBody, "scrollHeight", { value: 103, configurable: true });
		thinkingBody.scrollTop = 0;
		workScroll.scrollTop = 100;
		vi.useFakeTimers();
		try {
			h.api.scrollToBottom();
			act(() => {
				h.api.handleTouchStart({ touches: [{ clientX: 100, clientY: 200 }], target: leaf } as any);
				h.api.handleTouchMove({ touches: [{ clientX: 100, clientY: 160 }], target: leaf } as any);
				h.api.handleTouchEnd();
			});
			vi.advanceTimersByTime(60);
			expect(loadEarlier, "仅在小窗内触摸松手不应误触发外层 loadEarlier").not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}

		// touchstart 时小窗尚未溢出、touchmove 前流式撑高：应实时识别内层可滚，不误驱动外层
		Object.defineProperty(workScroll, "scrollHeight", { value: 200, configurable: true });
		workScroll.scrollTop = 0;
		act(() => {
			h.api.handleTouchStart({ touches: [{ clientX: 100, clientY: 200 }], target: leaf } as any);
		});
		Object.defineProperty(workScroll, "scrollHeight", { value: 600, configurable: true });
		workScroll.scrollTop = 120;
		act(() => {
			h.api.handleTouchMove({ touches: [{ clientX: 100, clientY: 240 }], target: leaf } as any);
		});
		expect(h.api.escapedRef.current).toBe(false);
	});
});
