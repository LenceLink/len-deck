/** 行位置快照（布局测量用） */
export interface RowPosition {
	top: number;
	isRunning: boolean;
}

/**
 * 左栏行位置 FLIP 动画（原 LeftPanel useLayoutEffect 主体原样抽离）。
 * 只按行序签名触发，避免流式快照高频推送时重复测量。
 * 返回本次测量到的行位置快照，供下一次调用比对。
 */
export function runLeftPanelLayoutAnimation(
	container: HTMLDivElement | null,
	prevPositions: Map<string, RowPosition>,
): Map<string, RowPosition> {
	if (!container) return prevPositions;

	const rows = container.querySelectorAll<HTMLElement>(".lp-row[data-session-key]");
	const currentPositions = new Map<string, { top: number; isRunning: boolean; el: HTMLElement }>();

	rows.forEach((row) => {
		const key = row.getAttribute("data-session-key");
		if (!key) return;
		const isRunning = !row.closest(".lp-history-collapsible");
		const rect = row.getBoundingClientRect();
		currentPositions.set(key, { top: rect.top, isRunning, el: row });
	});

	let promotedKey: string | null = null;
	let promotedDeltaY = 0;

	for (const [key, curr] of currentPositions.entries()) {
		const prev = prevPositions.get(key);
		if (prev && !prev.isRunning && curr.isRunning) {
			const deltaY = prev.top - curr.top;
			if (deltaY > 4) {
				promotedKey = key;
				promotedDeltaY = deltaY;
				break;
			}
		}
	}

	if (promotedKey) {
		const target = currentPositions.get(promotedKey);
		if (target) {
			const el = target.el;
			el.style.transform = `translateY(${promotedDeltaY}px)`;
			el.style.transition = "none";
			el.style.zIndex = "10";
			el.style.willChange = "transform";
			el.classList.add("session-row-promoting");

			void el.offsetHeight;

			requestAnimationFrame(() => {
				el.style.transition = "transform 0.38s cubic-bezier(0.16, 1, 0.3, 1)";
				el.style.transform = "translateY(0)";

				const onEnd = () => {
					el.style.transform = "";
					el.style.transition = "";
					el.style.zIndex = "";
					el.style.willChange = "";
					el.classList.remove("session-row-promoting");
					el.removeEventListener("transitionend", onEnd);
				};
				el.addEventListener("transitionend", onEnd, { once: true });
				setTimeout(onEnd, 420);
			});
		}

		for (const [key, curr] of currentPositions.entries()) {
			if (key === promotedKey) continue;
			const prev = prevPositions.get(key);
			if (prev && !prev.isRunning && !curr.isRunning) {
				const deltaY = prev.top - curr.top;
				if (deltaY > 4 && deltaY < 80) {
					const el = curr.el;
					el.style.transform = `translateY(${deltaY}px)`;
					el.style.transition = "none";
					void el.offsetHeight;
					requestAnimationFrame(() => {
						el.style.transition = "transform 0.32s cubic-bezier(0.16, 1, 0.3, 1)";
						el.style.transform = "translateY(0)";
						const onEnd = () => {
							el.style.transform = "";
							el.style.transition = "";
						};
						el.addEventListener("transitionend", onEnd, { once: true });
						setTimeout(onEnd, 360);
					});
				}
			} else if (prev && prev.isRunning && curr.isRunning) {
				const deltaY = prev.top - curr.top;
				if (Math.abs(deltaY) > 4 && Math.abs(deltaY) < 120) {
					const el = curr.el;
					el.style.transform = `translateY(${deltaY}px)`;
					el.style.transition = "none";
					void el.offsetHeight;
					requestAnimationFrame(() => {
						el.style.transition = "transform 0.32s cubic-bezier(0.16, 1, 0.3, 1)";
						el.style.transform = "translateY(0)";
						const onEnd = () => {
							el.style.transform = "";
							el.style.transition = "";
						};
						el.addEventListener("transitionend", onEnd, { once: true });
						setTimeout(onEnd, 360);
					});
				}
			}
		}
	}

	const nextMap = new Map<string, RowPosition>();
	for (const [key, val] of currentPositions.entries()) {
		nextMap.set(key, { top: val.top, isRunning: val.isRunning });
	}
	return nextMap;
}
