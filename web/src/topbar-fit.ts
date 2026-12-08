interface TopbarFitItem {
	id: string;
	/** 实测宽度；0 = 当前断点不可见，-1 = 尚未测量。 */
	width: number;
}

export const MOBILE_ASIDE_TOPBAR_IDS: ReadonlySet<string> = new Set(["host:files"]);

export function sortOverflowMenuItems<T extends { id: string; align?: string }>(
	items: readonly T[],
	rankOf: (id: string) => number,
): T[] {
	const zone = (align?: string): number => (align === "center" ? 1 : align === "end" ? 2 : 0);
	return [...items].sort((a, b) => zone(a.align) - zone(b.align) || rankOf(a.id) - rankOf(b.id));
}

/**
 * 计算需要退进「更多」菜单的条目。
 * keepIds 为两端固定项：即使宽度为 0 也保留；其余宽度为 0 的条目直接视为溢出，
 * 避免未测量条目留在主栏被 overflow: clip 裁成窄条。
 */
export function fitTopbar(
	items: TopbarFitItem[],
	available: number,
	gap: number,
	reserve: number,
	keepIds: ReadonlySet<string> = new Set(),
): Set<string> {
	const drop = new Set<string>();
	if (!Number.isFinite(available) || available <= 0) return drop;
	const keptWidth = items
		.filter((it) => keepIds.has(it.id) && it.width > 0)
		.reduce((sum, it) => sum + it.width + gap, 0);
	const budget = Math.max(0, available - Math.max(0, reserve) - keptWidth);
	let acc = 0;
	let overflowing = false;
	for (const it of items) {
		// 固定项即使当前被 CSS 隐藏（宽度 0）也保留；宽度 < 0 表示尚未测量，
		// 先保留，等第一轮 DOM 实测后再判断；实测为 0 的普通条目才进溢出。
		if (keepIds.has(it.id)) continue;
		if (it.width < 0) continue;
		if (!(it.width > 0)) {
			drop.add(it.id);
			continue;
		}
		const need = it.width + gap;
		if (overflowing || acc + need > budget) {
			overflowing = true;
			drop.add(it.id);
			continue;
		}
		acc += need;
	}
	return drop;
}
