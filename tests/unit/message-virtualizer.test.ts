import { describe, expect, it } from "vitest";
import type { UiMessage } from "../../web/src/types";
import type { QuietItem } from "../../web/src/quiet-fold";
import {
	buildVirtualLayout,
	computeVirtualWindow,
	estimateVirtualItemHeight,
	findItemIndexAtOffset,
	findItemIndexByMessageId,
	VIRTUALIZE_MIN_ITEMS,
} from "../../web/src/components/message-virtualizer";

function makeMsg(id: string, role: "user" | "assistant" = "assistant", text = "hello"): UiMessage {
	return {
		id,
		role,
		content: [{ type: "text", text }],
		timestamp: 1_700_000_000_000,
	};
}

function makeSingleItems(count: number): { items: QuietItem[]; keys: string[]; estimates: number[] } {
	const items: QuietItem[] = [];
	const keys: string[] = [];
	const estimates: number[] = [];
	for (let i = 0; i < count; i++) {
		const msg = makeMsg(`m-${i}`, i % 2 === 0 ? "user" : "assistant", `message body ${i}`);
		const item: QuietItem = { type: "single", message: msg };
		items.push(item);
		keys.push(msg.id);
		estimates.push(100);
	}
	return { items, keys, estimates };
}

describe("message-virtualizer (DF-04b)", () => {
	it("短对话（<= VIRTUALIZE_MIN_ITEMS）或禁用态退化为全量渲染且无 spacer", () => {
		const { keys, estimates } = makeSingleItems(VIRTUALIZE_MIN_ITEMS);
		const layout = buildVirtualLayout(keys, estimates, new Map());

		const shortPlan = computeVirtualWindow({
			layout,
			scrollTop: 500,
			viewportHeight: 800,
			enabled: true,
		});
		expect(shortPlan.enabled).toBe(false);
		expect(shortPlan.renderIndices).toHaveLength(VIRTUALIZE_MIN_ITEMS);
		expect(shortPlan.segments.every((s) => s.kind === "item")).toBe(true);

		const big = makeSingleItems(200);
		const bigLayout = buildVirtualLayout(big.keys, big.estimates, new Map());
		const disabledPlan = computeVirtualWindow({
			layout: bigLayout,
			scrollTop: 5000,
			viewportHeight: 800,
			enabled: false,
		});
		expect(disabledPlan.enabled).toBe(false);
		expect(disabledPlan.renderIndices).toHaveLength(200);
		expect(disabledPlan.segments.every((s) => s.kind === "item")).toBe(true);
	});

	it("长对话仅渲染可见窗口 + overscan + 尾部保护，且 spacer 高度与绝对偏移精确一致", () => {
		const { keys, estimates } = makeSingleItems(200); // 每项 100px，总高 20000px
		const layout = buildVirtualLayout(keys, estimates, new Map());

		const plan = computeVirtualWindow({
			layout,
			scrollTop: 5000,
			viewportHeight: 800,
			overscanPx: 400,
			tailPinCount: 3,
			enabled: true,
		});

		expect(plan.enabled).toBe(true);
		// [5000-400, 5000+800+400] = [4600, 6200] -> index 46..62
		expect(plan.start).toBe(46);
		expect(plan.end).toBe(63);
		// 尾部 3 项（197, 198, 199）必须保留挂载（流式气泡保护）
		expect(plan.renderIndices.slice(-3)).toEqual([197, 198, 199]);
		expect(plan.renderIndices.length).toBeLessThan(25);

		// 验证所有分段总高度精确等于 layout.totalHeight
		let totalSegHeight = 0;
		for (const seg of plan.segments) {
			totalSegHeight += seg.kind === "spacer" ? seg.height : layout.heights[seg.index]!;
		}
		expect(totalSegHeight).toBe(layout.totalHeight);
	});

	it("跨视口锚点跳转：pinnedIndices 强制挂载目标项并保持精确前置 spacer 偏移", () => {
		const { items, keys, estimates } = makeSingleItems(200);
		// 模拟第 12 项被静默折叠或位于工具簇中
		items[12] = {
			type: "tool_cluster",
			id: "cluster-12",
			messages: [makeMsg("tool-12a"), makeMsg("tool-12b")],
		};
		items[15] = {
			type: "quiet_fold",
			id: "quiet-15",
			messages: [makeMsg("quiet-15a")],
		};
		expect(findItemIndexByMessageId(items, "tool-12b")).toBe(12);
		expect(findItemIndexByMessageId(items, "quiet-15a")).toBe(15);
		expect(findItemIndexByMessageId(items, "missing")).toBe(-1);

		const layout = buildVirtualLayout(keys, estimates, new Map());
		const plan = computeVirtualWindow({
			layout,
			scrollTop: 15000,
			viewportHeight: 800,
			overscanPx: 300,
			pinnedIndices: [12],
			enabled: true,
		});

		expect(plan.renderIndices).toContain(12);
		// 项 12 前方的 spacer 高度精确等于 offsets[12] = 1200px
		expect(plan.segments[0]).toMatchObject({ kind: "spacer", height: 1200 });
		expect(plan.segments[1]).toEqual({ kind: "item", index: 12 });
	});

	it("顶部前插（hasEarlier）时，锚点项右移后仍保留挂载且前缀偏移准确累加", () => {
		const base = makeSingleItems(120);
		const measured = new Map<string, number>([["m-5", 240]]);
		const beforeLayout = buildVirtualLayout(base.keys, base.estimates, measured);
		expect(beforeLayout.offsets[6] - beforeLayout.offsets[5]).toBe(240);

		// 模拟顶部前插 30 条历史消息（每条估算 100px）
		const prependedKeys = Array.from({ length: 30 }, (_, i) => `old-${i}`);
		const prependedEstimates = Array.from({ length: 30 }, () => 100);
		const nextKeys = [...prependedKeys, ...base.keys];
		const nextEstimates = [...prependedEstimates, ...base.estimates];
		const afterLayout = buildVirtualLayout(nextKeys, nextEstimates, measured);

		// 原 m-5 现在位于索引 35，实测高度缓存 240px 仍生效
		const anchorNewIdx = 35;
		expect(afterLayout.heights[anchorNewIdx]).toBe(240);
		expect(afterLayout.offsets[anchorNewIdx] - beforeLayout.offsets[5]).toBe(3000);

		// 将锚点项加入 pinnedIndices，即使当前 scrollTop 尚未同步调整也不会卸载该锚点 DOM
		const plan = computeVirtualWindow({
			layout: afterLayout,
			scrollTop: 0,
			viewportHeight: 800,
			overscanPx: 400,
			pinnedIndices: [anchorNewIdx],
			enabled: true,
		});
		expect(plan.renderIndices).toContain(anchorNewIdx);
	});

	it("二分查找边界与安静模式 quiet_fold 高度估算正确", () => {
		const offsets = [0, 100, 250, 400];
		expect(findItemIndexAtOffset(offsets, 3, -10)).toBe(0);
		expect(findItemIndexAtOffset(offsets, 3, 0)).toBe(0);
		expect(findItemIndexAtOffset(offsets, 3, 99)).toBe(0);
		expect(findItemIndexAtOffset(offsets, 3, 100)).toBe(1);
		expect(findItemIndexAtOffset(offsets, 3, 250)).toBe(2);
		expect(findItemIndexAtOffset(offsets, 3, 999)).toBe(2);

		const quietItem: QuietItem = {
			type: "quiet_fold",
			id: "qf-1",
			messages: [makeMsg("a"), makeMsg("b"), makeMsg("c")],
		};
		const zeroH = estimateVirtualItemHeight(quietItem, { quietStyle: "zero" });
		const foldH = estimateVirtualItemHeight(quietItem, { quietStyle: "fold" });
		const openH = estimateVirtualItemHeight(quietItem, {
			quietStyle: "fold",
			quietExpanded: new Set(["qf-1"]),
		});
		expect(zeroH).toBeLessThan(foldH);
		expect(openH).toBeGreaterThan(foldH);
	});
});
