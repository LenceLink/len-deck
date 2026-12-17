// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { CollapsibleHead } from "../../web/src/components/CollapsibleHead.js";
import { userLayoutChangeGeneration } from "../../web/src/components/scroll-viewport-controller.js";

/**
 * 调用链守卫：消息流里用户可点的折叠头（工具卡 / 思考 / skill 卡 / compaction 卡共用 CollapsibleHead）
 * 展开/收起时必须登记「用户显式改布局」，否则自由浏览态下的阅读锚点补偿会把刚展开的内容整块顶出视口。
 */
let root: Root | null = null;

afterEach(() => {
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
});

function mountHead(onToggle: () => void) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(
			createElement(CollapsibleHead, {
				open: false,
				onToggle,
				headClassName: "toolcall-head",
				titleText: "展开",
				icon: "▸",
				children: "标题",
			}),
		);
	});
	return container;
}

describe("CollapsibleHead 用户显式改布局登记", () => {
	it("点击头部会登记一次，并照常触发 onToggle", () => {
		let calls = 0;
		const container = mountHead(() => {
			calls += 1;
		});
		const genBefore = userLayoutChangeGeneration();
		const head = container.querySelector<HTMLElement>(".chead")!;
		act(() => head.click());
		expect(calls).toBe(1);
		expect(userLayoutChangeGeneration()).toBe(genBefore + 1);
	});

	it("键盘 Enter 触发也会登记", () => {
		let calls = 0;
		const container = mountHead(() => {
			calls += 1;
		});
		const genBefore = userLayoutChangeGeneration();
		const head = container.querySelector<HTMLElement>(".chead")!;
		act(() => {
			head.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(calls).toBe(1);
		expect(userLayoutChangeGeneration()).toBe(genBefore + 1);
	});

	it("内置折叠按钮点击只登记一次（不因冒泡双记）", () => {
		let calls = 0;
		const container = mountHead(() => {
			calls += 1;
		});
		const genBefore = userLayoutChangeGeneration();
		const toggleBtn = container.querySelector<HTMLButtonElement>(".chead-toggle")!;
		act(() => toggleBtn.click());
		expect(calls).toBe(1);
		expect(userLayoutChangeGeneration()).toBe(genBefore + 1);
	});
});
