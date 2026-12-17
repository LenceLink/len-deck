/**
 * 会话/工作区切换过渡浮层的显示时长（单源）。
 *
 * 策略：
 * - 极快切换（< TRANSITION_SHOW_DELAY_MS，如内存缓存命中）时浮层尚未浮现，
 *   直接返回 0ms 立即清除，做到点完即开、零闪屏、零拖尾；
 * - 慢切换（>= TRANSITION_SHOW_DELAY_MS）浮层一旦浮现，则至少保底展示
 *   MIN_TRANSITION_VISIBLE_MS 且保留 TRANSITION_TAIL_MS 收尾，避免刚露头就闪灭。
 */

/** 切换超过该时长（毫秒）后浮层才真正浮现（与 CSS animation-delay 保持一致）。 */
export const TRANSITION_SHOW_DELAY_MS = 150;

/** 浮层浮现后的最短可见时长（毫秒）。 */
export const MIN_TRANSITION_VISIBLE_MS = 180;

/** done / error 之后的收尾停留（毫秒），让 100% 状态被看见。 */
export const TRANSITION_TAIL_MS = 120;

/**
 * 过渡结束（done / error）后还需保留多久再清除。
 *
 * @param now 当前时间戳（毫秒）
 * @param startedAt 过渡开始时间戳；缺失时按「已在屏上停留足够久」处理，只留收尾停留
 */
export function transitionClearDelay(
	now: number,
	startedAt: number | undefined,
	options?: { minVisible?: boolean },
): number {
	if (startedAt === undefined) {
		return TRANSITION_TAIL_MS;
	}
	const elapsed = Math.max(0, now - startedAt);
	// minVisible：共享会话等需要明确视觉反馈的切换，即使快照极快到达也保底展示一个完整过渡周期
	if (elapsed < TRANSITION_SHOW_DELAY_MS && !options?.minVisible) {
		return 0;
	}
	return Math.max(TRANSITION_TAIL_MS, TRANSITION_SHOW_DELAY_MS + MIN_TRANSITION_VISIBLE_MS - elapsed);
}
