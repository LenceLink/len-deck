// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLeftPanelScrollSpacer } from "../../web/src/components/left-panel/useLeftPanelScrollSpacer";

type SpacerApi = ReturnType<typeof useLeftPanelScrollSpacer>;

function setupScrollMocks(
	container: HTMLElement,
	spacer: HTMLElement,
	state: { clientHeight: number; contentHeight: number; scrollTop: number },
) {
	Object.defineProperty(spacer, "offsetHeight", {
		configurable: true,
		get: () => Number.parseFloat(spacer.style.height) || 0,
	});
	Object.defineProperty(container, "clientHeight", {
		configurable: true,
		get: () => state.clientHeight,
	});
	Object.defineProperty(container, "scrollHeight", {
		configurable: true,
		// 模拟浏览器真实行为：内容 + 垫片不足一屏时 scrollHeight 下限被钳位为 clientHeight
		get: () => Math.max(state.clientHeight, state.contentHeight + (Number.parseFloat(spacer.style.height) || 0)),
	});
	Object.defineProperty(container, "scrollTop", {
		configurable: true,
		get: () => state.scrollTop,
		set: (v: number) => {
			state.scrollTop = v;
		},
	});
}

describe("useLeftPanelScrollSpacer", () => {
	let host: HTMLDivElement;
	let root: ReturnType<typeof createRoot>;
	let api: SpacerApi;

	beforeEach(() => {
		vi.useFakeTimers();
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		host.remove();
		vi.useRealTimers();
	});

	function mountSpacer(filterText = "") {
		function Harness() {
			api = useLeftPanelScrollSpacer({ filterText });
			return createElement(
				"div",
				{ ref: api.projectScrollRef, onScroll: api.handleProjectScroll },
				createElement("div", { ref: api.projectScrollSpacerRef }),
			);
		}
		act(() => {
			root.render(createElement(Harness));
		});
		return {
			container: api.projectScrollRef.current!,
			spacer: api.projectScrollSpacerRef.current!,
		};
	}

	it("内容不足一屏且位于顶部时，收起/展开不垫高也不自锁撑出滚动条", () => {
		const { container, spacer } = mountSpacer();
		const state = { clientHeight: 900, contentHeight: 500, scrollTop: 0 };
		setupScrollMocks(container, spacer, state);

		// 收起一个 180px 的项目子列表
		api.holdProjectScrollTopOnShrink(180);
		state.contentHeight = 320;
		expect(spacer.style.height).toBe("");

		api.settleProjectScrollSpacer();
		vi.advanceTimersByTime(350);
		expect(spacer.style.height).toBe("");

		// 再展开一个 350px 的项目，总高 670px < 900px，垫片仍为空
		state.contentHeight = 670;
		api.settleProjectScrollSpacer();
		vi.advanceTimersByTime(350);
		expect(spacer.style.height).toBe("");
		expect(container.scrollHeight).toBe(900);
	});

	it("已向下滚动时收起项目正常垫片防跳顶，滚回顶部后立即清零垫片", () => {
		const { container, spacer } = mountSpacer();
		const state = { clientHeight: 600, contentHeight: 1000, scrollTop: 350 };
		setupScrollMocks(container, spacer, state);

		// 收起 200px：natural(1000) - 200 = 800，而 scrollTop(350) + clientHeight(600) = 950，需垫高 150px
		api.holdProjectScrollTopOnShrink(200);
		expect(spacer.style.height).toBe("150px");
		state.contentHeight = 800;

		api.settleProjectScrollSpacer();
		vi.advanceTimersByTime(350);
		expect(spacer.style.height).toBe("150px");

		// 用户滚回顶部，垫片立即清零
		state.scrollTop = 0;
		api.handleProjectScroll();
		expect(spacer.style.height).toBe("");
	});
});
