/**
 * 会话/工作区切换过渡浮层的显示时长（单源）。
 *
 * 背景：内存里切换会话（服务端复用已打开的对话）往往几十毫秒就回 `done`，
 * 若收到结束就立刻清除浮层，进度条只闪一帧，用户会以为「什么都没发生」，
 * 表现为「磁盘打开的会话有加载动画、内存里切换的没有」。
 * 这里统一保证每次切换至少完整放一次动画，快慢只影响进度爬升的速度。
 */

/** 过渡浮层的最短可见时长（毫秒，自 transition_start 起算）。
 *  420 覆盖「浮层弹入 140ms + 进度条爬满 220ms」的完整视觉过程，
 *  再留一点让 100% 状态被看见；再低就会在手机上闪一下就消失。 */
export const MIN_TRANSITION_VISIBLE_MS = 420;

/** done / error 之后的收尾停留（毫秒），让 100% 状态被看见。 */
export const TRANSITION_TAIL_MS = 180;

/**
 * 过渡结束（done / error）后还需保留多久再清除。
 *
 * @param now 当前时间戳（毫秒）
 * @param startedAt 过渡开始时间戳；缺失时按「已在屏上停留足够久」处理，只留收尾停留
 */
export function transitionClearDelay(now: number, startedAt: number | undefined): number {
	const elapsed = startedAt ? Math.max(0, now - startedAt) : Number.POSITIVE_INFINITY;
	return Math.max(TRANSITION_TAIL_MS, MIN_TRANSITION_VISIBLE_MS - elapsed);
}
