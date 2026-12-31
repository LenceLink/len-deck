import type { UiMessage } from "../types";
import type { QuietItem } from "../quiet-fold";
import { estimateClusterHeight } from "./message-cluster";

/** 低于该项数时全量渲染，常规短对话零虚拟化开销。 */
export const VIRTUALIZE_MIN_ITEMS = 60;
/** 视口上下缓冲像素（约 1.5 屏），兼顾快速滚动防白屏与 DOM 体积控制。 */
export const DEFAULT_OVERSCAN_PX = 1200;
/** 始终保持挂载的尾部项数，确保流式末尾气泡、最新工作簇与最新 TurnDiff 不被卸载。 */
export const DEFAULT_TAIL_PIN_COUNT = 3;

export interface VirtualEstimateOptions {
	mergeWorkCluster?: boolean;
	quietExpanded?: ReadonlySet<string>;
	quietStyle?: string;
}

export interface VirtualLayout {
	count: number;
	/** 长度为 count，每项采用的实测或估算高度（px）。 */
	heights: Float64Array;
	/** 长度为 count + 1，offsets[i] 为第 i 项顶部偏移，offsets[count] 为总高度。 */
	offsets: Float64Array;
	totalHeight: number;
}

export type VirtualRenderSegment = { kind: "spacer"; key: string; height: number } | { kind: "item"; index: number };

export interface VirtualWindowPlan {
	enabled: boolean;
	start: number;
	end: number;
	renderIndices: number[];
	segments: VirtualRenderSegment[];
	totalHeight: number;
}

/** 估算单条普通消息的初始高度（仅在尚未实测 DOM 高度前使用）。 */
function estimateSingleMessageHeight(message: UiMessage): number {
	const blocks = Array.isArray(message.content) ? message.content : [];
	let textChars = 0;
	let extraHeight = 0;
	for (const block of blocks) {
		if (!block || typeof block !== "object") continue;
		const rec = block as Record<string, unknown>;
		if (rec.type === "text" && typeof rec.text === "string") {
			textChars += rec.text.length;
		} else if (rec.type === "image") {
			extraHeight += 220;
		} else if (rec.type === "toolCall") {
			extraHeight += 54;
		} else if (rec.type === "thinking") {
			extraHeight += 42;
		} else {
			extraHeight += 48;
		}
	}
	const base = message.role === "user" ? 64 : 84;
	const textLines = Math.ceil(textChars / 72);
	const estimated = base + Math.min(480, textLines * 22) + extraHeight;
	return Math.max(48, Math.min(960, estimated));
}

/** 估算消息流中单个聚类/折叠/消息项的高度。 */
export function estimateVirtualItemHeight(item: QuietItem, opts?: VirtualEstimateOptions): number {
	if (item.type === "quiet_fold") {
		const isZero = opts?.quietStyle === "zero";
		const base = isZero ? 18 : 44;
		if (opts?.quietExpanded?.has(item.id)) {
			return base + estimateClusterHeight(item.messages, false);
		}
		return base;
	}
	if (item.type === "tool_cluster") {
		return estimateClusterHeight(item.messages, Boolean(opts?.mergeWorkCluster));
	}
	return estimateSingleMessageHeight(item.message);
}

/** 基于实测高度缓存与估算高度构建前缀和布局表，O(N) 且零对象数组分配。 */
export function buildVirtualLayout(
	keys: readonly string[],
	estimates: readonly number[],
	measured: ReadonlyMap<string, number>,
): VirtualLayout {
	const count = keys.length;
	const heights = new Float64Array(count);
	const offsets = new Float64Array(count + 1);
	let acc = 0;
	for (let i = 0; i < count; i++) {
		const m = measured.get(keys[i]!);
		const raw = typeof m === "number" && Number.isFinite(m) && m > 0 ? m : (estimates[i] ?? 80);
		const h = Math.max(12, raw);
		heights[i] = h;
		offsets[i] = acc;
		acc += h;
	}
	offsets[count] = acc;
	return { count, heights, offsets, totalHeight: acc };
}

/** 二分查找包含目标垂直偏移 `offset` 的项索引，O(log N)。 */
export function findItemIndexAtOffset(offsets: ArrayLike<number>, count: number, offset: number): number {
	if (count <= 0) return 0;
	if (offset <= 0) return 0;
	if (offset >= offsets[count]!) return count - 1;
	let lo = 0;
	let hi = count - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (offsets[mid]! <= offset) lo = mid;
		else hi = mid - 1;
	}
	return lo;
}

/** 在聚类/折叠项列表中定位包含指定 messageId 的顶层项索引；未命中返回 -1。 */
export function findItemIndexByMessageId(items: readonly QuietItem[], messageId: string): number {
	if (!messageId) return -1;
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		if (item.type === "single") {
			if (item.message.id === messageId) return i;
		} else {
			if (item.id === messageId) return i;
			for (let j = 0; j < item.messages.length; j++) {
				if (item.messages[j]!.id === messageId) return i;
			}
		}
	}
	return -1;
}

/**
 * 计算当前视口应渲染的有序项索引及精确 spacer 分段：
 * - 非启用态或项数 <= minItems 时全量返回，无 spacer；
 * - 启用态仅渲染 `[scrollTop - overscan, scrollTop + viewportHeight + overscan]` 窗口，
 *   并始终合并 `pinnedIndices`（跳转目标 / 编辑态 / 前插锚点）与尾部 `tailPinCount` 项；
 * - 相邻未渲染间隙用精确 spacer 填充，确保每个挂载项在文档流中的垂直位置与全量渲染一致。
 */
export function computeVirtualWindow(params: {
	layout: VirtualLayout;
	scrollTop: number;
	viewportHeight: number;
	enabled: boolean;
	minItems?: number;
	overscanPx?: number;
	tailPinCount?: number;
	pinnedIndices?: readonly number[];
}): VirtualWindowPlan {
	const {
		layout,
		scrollTop,
		viewportHeight,
		enabled,
		minItems = VIRTUALIZE_MIN_ITEMS,
		overscanPx = DEFAULT_OVERSCAN_PX,
		tailPinCount = DEFAULT_TAIL_PIN_COUNT,
		pinnedIndices,
	} = params;
	const { count, offsets, totalHeight } = layout;

	if (!enabled || count <= minItems) {
		const renderIndices = new Array<number>(count);
		const segments = new Array<VirtualRenderSegment>(count);
		for (let i = 0; i < count; i++) {
			renderIndices[i] = i;
			segments[i] = { kind: "item", index: i };
		}
		return { enabled: false, start: 0, end: count, renderIndices, segments, totalHeight };
	}

	const safeViewportH = viewportHeight > 0 ? viewportHeight : 900;
	const safeScrollTop = Math.max(0, Math.min(scrollTop, totalHeight));
	const minY = Math.max(0, safeScrollTop - overscanPx);
	const maxY = Math.min(totalHeight, safeScrollTop + safeViewportH + overscanPx);

	const start = findItemIndexAtOffset(offsets, count, minY);
	const endInclusive = findItemIndexAtOffset(offsets, count, maxY);
	const end = Math.min(count, endInclusive + 1);

	const indexSet = new Set<number>();
	for (let i = start; i < end; i++) indexSet.add(i);

	// 尾部保护：流式输出气泡与最新工作簇始终挂载
	const tailStart = Math.max(0, count - Math.max(0, tailPinCount));
	for (let i = tailStart; i < count; i++) indexSet.add(i);

	// 显式锚定项（跳转目标、正在编辑的消息、前插锚点）强制保留挂载
	if (pinnedIndices) {
		for (const idx of pinnedIndices) {
			if (Number.isInteger(idx) && idx >= 0 && idx < count) {
				indexSet.add(idx);
			}
		}
	}

	const renderIndices = [...indexSet].sort((a, b) => a - b);
	const segments: VirtualRenderSegment[] = [];
	let cursor = 0;
	let spacerSeq = 0;

	for (const idx of renderIndices) {
		if (idx > cursor) {
			const gapHeight = Math.round(offsets[idx]! - offsets[cursor]!);
			if (gapHeight > 0) {
				segments.push({ kind: "spacer", key: `vspacer-${spacerSeq++}-${cursor}-${idx}`, height: gapHeight });
			}
		}
		segments.push({ kind: "item", index: idx });
		cursor = idx + 1;
	}

	if (cursor < count) {
		const tailGap = Math.round(totalHeight - offsets[cursor]!);
		if (tailGap > 0) {
			segments.push({ kind: "spacer", key: `vspacer-tail-${cursor}-${count}`, height: tailGap });
		}
	}

	return { enabled: true, start, end, renderIndices, segments, totalHeight };
}
