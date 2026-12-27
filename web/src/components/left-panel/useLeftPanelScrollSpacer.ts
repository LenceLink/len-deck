import { useCallback, useEffect, useRef } from "react";
import { normalizeSessionPathKey } from "../../chat/chat-storage";

export interface UseLeftPanelScrollSpacerParams {
	filterText: string;
}

/**
 * 左栏项目列表底部滚动垫片与收起防跳顶逻辑（原 LeftPanel 内联逻辑原样抽离）。
 * - 收起内容前按即将隐藏高度垫高，避免浏览器把 scrollTop 钳位导致视口跳回上方
 * - 动画结束后 / 滚动时收敛垫片，过滤态下不垫高
 */
export function useLeftPanelScrollSpacer({ filterText }: UseLeftPanelScrollSpacerParams) {
	const projectScrollRef = useRef<HTMLDivElement | null>(null);
	const projectScrollSpacerRef = useRef<HTMLDivElement | null>(null);
	const projectScrollSettleTimerRef = useRef<number | null>(null);
	const filterTextRef = useRef(filterText);
	filterTextRef.current = filterText;

	/** 项目列表底部垫片收敛：按当前视口顶部位置把垫片收窄到恰好够用，避免收起动画后残留多余空白 */
	const settleProjectScrollSpacer = useCallback(() => {
		if (projectScrollSettleTimerRef.current !== null) {
			window.clearTimeout(projectScrollSettleTimerRef.current);
		}
		projectScrollSettleTimerRef.current = window.setTimeout(() => {
			projectScrollSettleTimerRef.current = null;
			const c = projectScrollRef.current;
			const sp = projectScrollSpacerRef.current;
			if (!c || !sp) return;
			// 过滤态或已位于顶部（scrollTop <= 0）时无需垫高：
			// 内容不足一屏时浏览器会把 scrollHeight 钳位到 clientHeight，若不先判 scrollTop <= 0 会导致垫片自锁并撑出虚假滚动条
			if (filterTextRef.current.trim() || c.scrollTop <= 0) {
				sp.style.height = "";
				return;
			}
			const natural = c.scrollHeight - sp.offsetHeight;
			const needed = Math.max(0, c.scrollTop + c.clientHeight - natural);
			sp.style.height = needed > 0 ? `${Math.ceil(needed)}px` : "";
		}, 300);
	}, []);

	/**
	 * 收起内容会缩短列表高度，若当前接近底部，浏览器会逐帧把 scrollTop 钳位到新的 maxScroll，
	 * 导致视口顶部突然跳回上方。收起前先按即将隐藏的高度在底部补出等量垫片，
	 * 让折叠动画全程 maxScroll 不低于当前 scrollTop，视口顶部保持不动；动画结束后由 settle 收敛垫片。
	 */
	const holdProjectScrollTopOnShrink = useCallback((delta: number) => {
		const c = projectScrollRef.current;
		const sp = projectScrollSpacerRef.current;
		// 仅在列表已向下滚动（scrollTop > 0）时才可能发生钳位跳顶；顶部收起无需垫高
		if (!c || !sp || delta <= 0 || c.scrollTop <= 0) return;
		const natural = c.scrollHeight - sp.offsetHeight;
		const needed = Math.max(0, c.scrollTop + c.clientHeight - (natural - delta));
		if (needed > sp.offsetHeight) {
			sp.style.height = `${Math.ceil(needed)}px`;
		}
	}, []);

	/** 测量指定项目即将隐藏的子列表高度（含上下外边距），用于收起前垫高 */
	const measureProjectChildrenHeight = useCallback((projectPath: string): number => {
		const c = projectScrollRef.current;
		if (!c) return 0;
		const target = normalizeSessionPathKey(projectPath);
		const heads = c.querySelectorAll<HTMLElement>(".lp-project-header-item[data-project-path]");
		for (const head of heads) {
			if (normalizeSessionPathKey(head.getAttribute("data-project-path") ?? "") !== target) continue;
			const children = head.closest(".lp-project-node")?.querySelector<HTMLElement>(".lp-project-tree-children");
			if (!children) return 0;
			const style = getComputedStyle(children);
			return (
				children.getBoundingClientRect().height +
				(parseFloat(style.marginTop) || 0) +
				(parseFloat(style.marginBottom) || 0)
			);
		}
		return 0;
	}, []);

	useEffect(
		() => () => {
			if (projectScrollSettleTimerRef.current !== null) {
				window.clearTimeout(projectScrollSettleTimerRef.current);
				projectScrollSettleTimerRef.current = null;
			}
		},
		[],
	);

	/** 滚动时同步收敛底部垫片：用户向上滚时及时去掉多余可滚空白，且始终不钳位当前 scrollTop */
	const handleProjectScroll = useCallback(() => {
		const c = projectScrollRef.current;
		const sp = projectScrollSpacerRef.current;
		if (!c || !sp || !sp.offsetHeight) return;
		if (c.scrollTop <= 0) {
			sp.style.height = "";
			return;
		}
		const natural = c.scrollHeight - sp.offsetHeight;
		const needed = Math.max(0, c.scrollTop + c.clientHeight - natural);
		const next = needed > 0 ? Math.ceil(needed) : 0;
		if (next !== sp.offsetHeight) {
			sp.style.height = next > 0 ? `${next}px` : "";
		}
	}, []);

	return {
		projectScrollRef,
		projectScrollSpacerRef,
		settleProjectScrollSpacer,
		holdProjectScrollTopOnShrink,
		measureProjectChildrenHeight,
		handleProjectScroll,
	};
}
