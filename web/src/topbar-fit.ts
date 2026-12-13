interface TopbarFitItem {
	id: string;
	/** 实测宽度；0 = 当前断点不可见，-1 = 尚未测量。 */
	width: number;
}

export const MOBILE_ASIDE_TOPBAR_IDS: ReadonlySet<string> = new Set(["host:files"]);

/**
 * 「更多」菜单排序：统一按布局序号（条目在槽位里的真实位置），不再按 align 分区。
 * 隐藏项同样参与这个序号，避免被隐藏的条目反而排到菜单最前面（或沉到最末尾）。
 * 序号取不到时由调用方给大值，落在菜单尾部；同序号保持传入顺序（sort 稳定）。
 */
export function sortOverflowMenuItems<T extends { id: string }>(
	items: readonly T[],
	rankOf: (id: string) => number,
): T[] {
	return [...items].sort((a, b) => rankOf(a.id) - rankOf(b.id));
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
	const keptVisible = items.filter((it) => keepIds.has(it.id) && it.width > 0);
	const keptWidth = keptVisible.reduce((sum, it) => sum + it.width, 0) + Math.max(0, keptVisible.length - 1) * gap;
	const budget = Math.max(0, available - Math.max(0, reserve) - keptWidth);
	let acc = 0;
	let placedCount = keptVisible.length;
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
		const need = it.width + (placedCount > 0 ? gap : 0);
		if (overflowing || acc + need > budget) {
			overflowing = true;
			drop.add(it.id);
			continue;
		}
		acc += need;
		placedCount += 1;
	}
	return drop;
}
