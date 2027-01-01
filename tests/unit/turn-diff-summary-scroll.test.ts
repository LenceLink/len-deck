// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { UiMessage, UiTurnDiff } from "../../server/protocol";
import { TurnDiffSummaryCard } from "../../web/src/components/TurnDiffSummaryCard";
import {
	indexTurnDiffsAfterItems,
	partitionTurnDiffs,
	splitTailTurnMessages,
	type MessageClusterItem,
} from "../../web/src/components/message-cluster";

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

	it("超长卡片在底部展开高度超过视口时，最多滚到卡片顶部距视口顶部 8px，绝不把卡片头部顶出视口", () => {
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
		// 展开后卡片从 top=300 伸展到 bottom=1500（高度 1200px 远超视口 600px）
		cardEl.getBoundingClientRect = () =>
			({ top: 300, left: 0, right: 400, bottom: 1500, width: 400, height: 1200, x: 0, y: 300 }) as DOMRect;
		sh = 2200;

		const toggleBtn = host.querySelector<HTMLButtonElement>(".turn-diff-card-toggle")!;
		act(() => {
			toggleBtn.click();
		});

		// maxDown = 300 - 0 - 8 = 292，绝不拉到底部 1600
		expect(st).toBe(692);
	});
});

function singleItem(message: UiMessage): MessageClusterItem {
	return { type: "single", message };
}

describe("turnDiff 锚定与末尾流式孤岛边界", () => {
	it("anchorUserId 留在前缀、附件与 AI 回复在孤岛时，turnDiff 归入孤岛并挂在 AI 回复末尾而非夹在文本与附件之间", () => {
		const u1: UiMessage = { id: "u1", role: "user", content: [{ type: "text", text: "第一轮" }], timestamp: 100 };
		const a1: UiMessage = { id: "a1", role: "assistant", content: [{ type: "text", text: "回复一" }], timestamp: 110 };
		const u2: UiMessage = {
			id: "u2",
			role: "user",
			content: [{ type: "text", text: "展开后不会自动贴到底部" }],
			timestamp: 200,
		};
		const u2Att: UiMessage = {
			id: "u2-att",
			role: "custom",
			customType: "file",
			content: [{ type: "text", text: "video" }],
			timestamp: 200,
		};
		const a2: UiMessage = { id: "a2", role: "assistant", content: [{ type: "text", text: "回复二" }], timestamp: 210 };

		const { prefixMessages, tailCommittedMessages, anchorUserId } = splitTailTurnMessages([u1, a1, u2, u2Att, a2]);
		expect(anchorUserId).toBe("u2");

		const d1 = { turnId: "td-1", userMessageId: "u1", anchorUserMessageId: "u1" };
		const d2 = { turnId: "td-2", userMessageId: "u1", anchorUserMessageId: "u2" };
		const prefixItems = prefixMessages.map(singleItem);
		const tailItems = tailCommittedMessages.map(singleItem);

		const { turnDiffAfterItemIndex, tailTurnDiffs } = partitionTurnDiffs(
			[d1, d2],
			prefixItems,
			tailCommittedMessages,
			anchorUserId,
		);

		// d1 锚定在前缀的 a1（index 1）之后，绝不挂在 u2（index 2）之后
		expect(turnDiffAfterItemIndex.get(1)).toBe(d1);
		expect(turnDiffAfterItemIndex.has(2)).toBe(false);
		// d2 归入孤岛，并挂在孤岛的 a2（index 1，即附件 u2Att 之后的 AI 回复末尾）
		expect(tailTurnDiffs).toEqual([d2]);
		const tailMap = indexTurnDiffsAfterItems(tailTurnDiffs, tailItems, anchorUserId);
		expect(tailMap.get(1)).toBe(d2);
		expect(tailMap.has(0)).toBe(false);
	});

	it("孤岛内续发新一轮用户消息时，anchorUserId 与新一轮的 turnDiff 各自停在对应 AI 回复末尾", () => {
		const u2: UiMessage = { id: "u2", role: "user", content: [{ type: "text", text: "问题2" }], timestamp: 200 };
		const a2: UiMessage = { id: "a2", role: "assistant", content: [{ type: "text", text: "回复2" }], timestamp: 210 };
		const u3: UiMessage = { id: "u3", role: "user", content: [{ type: "text", text: "问题3" }], timestamp: 300 };
		const a3: UiMessage = { id: "a3", role: "assistant", content: [{ type: "text", text: "回复3" }], timestamp: 310 };

		const { prefixMessages, tailCommittedMessages, anchorUserId } = splitTailTurnMessages([u2, a2, u3, a3], "u2");
		const d2 = { turnId: "td-2", userMessageId: "u2", anchorUserMessageId: "u2" };
		const d3 = { turnId: "td-3", userMessageId: "u3", anchorUserMessageId: "u3" };
		const prefixItems = prefixMessages.map(singleItem);
		const tailItems = tailCommittedMessages.map(singleItem);

		const { turnDiffAfterItemIndex, tailTurnDiffs } = partitionTurnDiffs(
			[d2, d3],
			prefixItems,
			tailCommittedMessages,
			anchorUserId,
		);
		expect(turnDiffAfterItemIndex.size).toBe(0);
		expect(tailTurnDiffs).toEqual([d2, d3]);

		const tailMap = indexTurnDiffsAfterItems(tailTurnDiffs, tailItems, anchorUserId);
		expect(tailMap.get(0)).toBe(d2); // a2
		expect(tailMap.get(2)).toBe(d3); // a3
	});
});
