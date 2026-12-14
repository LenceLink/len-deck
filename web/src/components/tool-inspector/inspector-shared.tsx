import {
	useEffect,
	useLayoutEffect,
	useRef,
	type ReactNode,
	type TouchEvent,
	type UIEvent,
	type WheelEvent,
} from "react";
import { useT } from "../../i18n";
import type { ToolInspectorState } from "../../tool-inspector-state";
import { formatDuration, formatTimeFull } from "../../tool-time";
export function InspectorTimeText({ state }: { state: ToolInspectorState }): ReactNode {
	const t = useT();
	const start =
		state.startTimestamp ??
		(state.resultTimestamp !== undefined && state.durationMs !== undefined
			? state.resultTimestamp - state.durationMs
			: undefined);
	const end = state.endTimestamp ?? state.resultTimestamp;
	const dur = state.durationMs;
	let text = "";
	if (start !== undefined && end !== undefined && dur !== undefined) {
		try {
			text = t("toolTimeRange", {
				start: formatTimeFull(start),
				end: formatTimeFull(end),
				duration: formatDuration(dur),
			});
		} catch {
			text = "";
		}
	} else if (end !== undefined) {
		text = formatTimeFull(end);
	} else if (start !== undefined) {
		text = formatTimeFull(start);
	}
	if (!text) return null;
	return (
		<>
			<span className="inspector-time" title={text}>
				{text}
			</span>
			<span className="meta-sep">|</span>
		</>
	);
}

export function resolveInspectorStatus(
	state: ToolInspectorState,
	t: ReturnType<typeof useT>,
): {
	isRunning: boolean;
	badgeClass: "run" | "err" | "ok";
	statusIcon: string;
	badgeText: string;
	footerText: string;
} {
	const isError = state.isError ?? false;
	const isRunning = state.statusClass === "run" && !isError;
	const badgeClass: "run" | "err" | "ok" = isError ? "err" : isRunning ? "run" : "ok";
	const statusIcon = isError ? "✕" : isRunning ? "⟳" : "✓";

	let badgeText: string;
	if (isError) {
		badgeText = state.duration ? `${t("error")} (${state.duration})` : t("error");
	} else if (isRunning) {
		badgeText = state.status || t("running");
	} else if (state.duration) {
		badgeText = `${t("done")} (${state.duration})`;
	} else {
		badgeText = state.status || t("done");
	}

	let footerText: string;
	if (isError) {
		footerText = state.exitHint || t("toolInspectorExecutionFailed");
	} else if (isRunning) {
		footerText = state.exitHint || t("running");
	} else {
		footerText = state.exitHint || t("toolInspectorExecutionDone");
	}

	return { isRunning, badgeClass, statusIcon, badgeText, footerText };
}

/**
 * 检查器弹窗流式输出自动吸底 Hook：
 * - 运行/流式期间默认跟随底部；
 * - 用户通过滚轮、触摸、拖动滚动条或键盘向上翻看时立即让权，不再强拉回底；
 * - 用户滚回底部附近（< 24px）自动恢复跟随。
 */
export function useInspectorAutoScroll<T extends HTMLElement>({
	active,
	content,
	resetKey,
}: {
	active: boolean;
	content: string;
	resetKey?: string;
}) {
	const scrollRef = useRef<T>(null);
	const stickRef = useRef(true);
	const touchLastYRef = useRef<number | null>(null);
	const progUntilRef = useRef(0);
	const lastScrollTopRef = useRef(0);

	useEffect(() => {
		stickRef.current = true;
		lastScrollTopRef.current = 0;
	}, [resetKey]);

	useLayoutEffect(() => {
		if (!active || !stickRef.current) return;
		const el = scrollRef.current;
		if (!el) return;
		progUntilRef.current = performance.now() + 80;
		el.scrollTop = el.scrollHeight;
		lastScrollTopRef.current = el.scrollTop;
	}, [active, content]);

	return {
		ref: scrollRef,
		onWheel: (e: WheelEvent<T>) => {
			if (e.deltaY < 0) {
				stickRef.current = false;
			} else if (e.deltaY > 0 && scrollRef.current) {
				const el = scrollRef.current;
				if (el.scrollHeight - el.scrollTop - el.clientHeight < 32) {
					stickRef.current = true;
				}
			}
		},
		onTouchStart: (e: TouchEvent<T>) => {
			touchLastYRef.current = e.touches.length > 0 ? e.touches[0].clientY : null;
		},
		onTouchMove: (e: TouchEvent<T>) => {
			if (e.touches.length === 0 || touchLastYRef.current === null) return;
			const curY = e.touches[0].clientY;
			const dy = curY - touchLastYRef.current;
			if (dy > 4) {
				stickRef.current = false;
				touchLastYRef.current = curY;
			} else if (dy < -4 && scrollRef.current) {
				const el = scrollRef.current;
				if (el.scrollHeight - el.scrollTop - el.clientHeight < 32) {
					stickRef.current = true;
				}
				touchLastYRef.current = curY;
			}
		},
		onTouchEnd: () => {
			touchLastYRef.current = null;
		},
		onTouchCancel: () => {
			touchLastYRef.current = null;
		},
		onScroll: (e: UIEvent<T>) => {
			const el = e.currentTarget;
			const prevTop = lastScrollTopRef.current;
			lastScrollTopRef.current = el.scrollTop;
			if (performance.now() < progUntilRef.current) return;
			const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
			if (gap < 24) {
				stickRef.current = true;
			} else if (el.scrollTop < prevTop - 2) {
				stickRef.current = false;
			}
		},
	};
}
