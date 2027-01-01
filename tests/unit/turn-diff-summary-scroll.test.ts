// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { UiTurnDiff } from "../../server/protocol";
import { TurnDiffSummaryCard } from "../../web/src/components/TurnDiffSummaryCard";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeDiff(): UiTurnDiff {
	return {
		turnId: "turn-1",
		createdAt: 1000,
		files: [
			{
				path: "web/src/components/use-chat-scroll.ts",
				displayPath: "web/src/components/use-chat-scroll.ts",
				status: "modified",
				additions: 10,
				deletions: 2,
				patch: "",
				reverted: false,
			},
			{
				path: "tests/unit/use-chat-scroll-send.test.ts",
				displayPath: "tests/unit/use-chat-scroll-send.test.ts",
				status: "modified",
				additions: 20,
				deletions: 0,
				patch: "",
				reverted: false,
			},
		],
	};
}

describe("TurnDiffSummaryCard 展开自动露出/贴底", () => {
	let scrollEl: HTMLDivElement | null = null;
	let root: ReturnType<typeof createRoot> | null = null;

	afterEach(() => {
		if (root) act(() => root?.unmount());
		scrollEl?.remove();
		root = null;
		scrollEl = null;
	});

	it("卡片在列表底部展开溢出输入框上方可见区时，自动向下滚动贴到底部露出展开内容", () => {
		scrollEl = document.createElement("div");
		scrollEl.className = "messages";
		scrollEl.style.paddingBottom = "120px";
		let st = 400;
		let sh = 1000;
		Object.defineProperty(scrollEl, "clientHeight", { value: 600, configurable: true });
		Object.defineProperty(scrollEl, "scrollHeight", { get: () => sh, configurable: true });
		Object.defineProperty(scrollEl, "scrollTop", {
			get: () => st,
			set: (v: number) => {
				st = v;
			},
			configurable: true,
		});
		scrollEl.getBoundingClientRect = () =>
			({ top: 0, left: 0, right: 400, bottom: 600, width: 400, height: 600, x: 0, y: 0 }) as DOMRect;

		const host = document.createElement("div");
		scrollEl.appendChild(host);
		document.body.appendChild(scrollEl);
		root = createRoot(host);

		act(() => {
			root?.render(createElement(TurnDiffSummaryCard, { diff: makeDiff(), isStreaming: false }));
		});

		const cardEl = host.querySelector<HTMLElement>(".turn-diff-card")!;
		// 展开后卡片从 440..560（超出 visibleBottom = 600 - 120 = 480 共 80px），scrollHeight 同步增长 80px 至 1080
		cardEl.getBoundingClientRect = () =>
			({ top: 440, left: 0, right: 400, bottom: 560, width: 400, height: 120, x: 0, y: 440 }) as DOMRect;
		sh = 1080;

		const toggleBtn = host.querySelector<HTMLButtonElement>(".turn-diff-card-toggle")!;
		act(() => {
			toggleBtn.click();
		});

		// maxScrollTop = 1080 - 600 = 480；st 从 400 精确滚动到 480（贴底）
		expect(st).toBe(480);
	});

	it("卡片在历史中部展开后仍在可见区内时，保持 scrollTop 不动不误拉到底部", () => {
		scrollEl = document.createElement("div");
		scrollEl.className = "messages";
		scrollEl.style.paddingBottom = "120px";
		let st = 200;
		Object.defineProperty(scrollEl, "clientHeight", { value: 600, configurable: true });
		Object.defineProperty(scrollEl, "scrollHeight", { value: 2000, configurable: true });
		Object.defineProperty(scrollEl, "scrollTop", {
			get: () => st,
			set: (v: number) => {
				st = v;
			},
			configurable: true,
		});
		scrollEl.getBoundingClientRect = () =>
			({ top: 0, left: 0, right: 400, bottom: 600, width: 400, height: 600, x: 0, y: 0 }) as DOMRect;

		const host = document.createElement("div");
		scrollEl.appendChild(host);
		document.body.appendChild(scrollEl);
		root = createRoot(host);

		act(() => {
			root?.render(createElement(TurnDiffSummaryCard, { diff: makeDiff(), isStreaming: false }));
		});

		const cardEl = host.querySelector<HTMLElement>(".turn-diff-card")!;
		// 展开后仍在 120..240，远在 visibleBottom = 480 之上
		cardEl.getBoundingClientRect = () =>
			({ top: 120, left: 0, right: 400, bottom: 240, width: 400, height: 120, x: 0, y: 120 }) as DOMRect;

		const toggleBtn = host.querySelector<HTMLButtonElement>(".turn-diff-card-toggle")!;
		act(() => {
			toggleBtn.click();
		});

		expect(st).toBe(200);
	});
});
