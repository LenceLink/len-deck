import { useLayoutEffect, useRef, type KeyboardEvent, type MouseEventHandler, type ReactNode } from "react";
import { FiChevronDown, FiChevronRight } from "react-icons/fi";
import { noteUserLayoutChange } from "./scroll-viewport-controller";

export function CollapsibleHead({
	open,
	onToggle,
	headClassName,
	titleText,
	icon,
	iconClassName,
	titleClassName,
	toggleClassName,
	toggle,
	onHeadContextMenu,
	children,
	after,
}: {
	open: boolean;
	onToggle: () => void;
	headClassName: string;
	titleText: string;
	icon: ReactNode;
	iconClassName?: string;
	titleClassName?: string;
	toggleClassName?: string;
	toggle?: ReactNode;
	onHeadContextMenu?: MouseEventHandler<HTMLDivElement>;
	children: ReactNode;
	after?: ReactNode;
}) {
	const headRef = useRef<HTMLDivElement | null>(null);
	const userExpandingRef = useRef(false);

	// 头部展开/收起是用户显式改布局：原地长高/变短，不参与自由浏览阅读锚点补偿（否则刚展开的内容会被顶出视口）
	const fireToggle = () => {
		noteUserLayoutChange();
		userExpandingRef.current = !open;
		onToggle();
	};

	// 用户点击展开卡片时，data-disclosure 会暂停自动贴底 900ms；
	// 若卡片靠近视口底部，展开出的内容会被底部浮动输入框遮挡。
	// 在绘制前仅做最小量向下滚动：把展开内容露到输入框上方（短卡在列表最底时即贴底），且绝不把卡片顶部顶出视口。
	useLayoutEffect(() => {
		if (!open) {
			userExpandingRef.current = false;
			return;
		}
		if (!userExpandingRef.current) return;
		userExpandingRef.current = false;
		const cardEl = headRef.current?.parentElement;
		const scrollEl = cardEl?.closest<HTMLElement>(".messages");
		if (!cardEl || !scrollEl) return;
		const scrollRect = scrollEl.getBoundingClientRect();
		const cardRect = cardEl.getBoundingClientRect();
		const paddingBottom = Number.parseFloat(getComputedStyle(scrollEl).paddingBottom) || 0;
		const visibleBottom = scrollRect.bottom - paddingBottom;
		const overflowBottom = cardRect.bottom - visibleBottom;
		if (overflowBottom <= 1) return;
		const maxDown = Math.max(0, cardRect.top - scrollRect.top - 8);
		const delta = Math.min(overflowBottom + 8, maxDown);
		if (delta <= 0) return;
		const maxScrollTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
		scrollEl.scrollTop = Math.min(maxScrollTop, scrollEl.scrollTop + delta);
	}, [open]);

	return (
		<div
			ref={headRef}
			className={`chead ${headClassName}`}
			data-disclosure=""
			role="button"
			tabIndex={0}
			aria-expanded={open}
			title={titleText}
			onClick={fireToggle}
			onContextMenu={onHeadContextMenu}
			onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
				if (e.target !== e.currentTarget) return;
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					fireToggle();
				}
			}}
		>
			{toggle === undefined ? (
				<button
					type="button"
					className={toggleClassName ? `chead-toggle ${toggleClassName}` : "chead-toggle"}
					title={titleText}
					aria-label={titleText}
					aria-expanded={open}
					onClick={(e) => {
						e.stopPropagation();
						fireToggle();
					}}
				>
					{open ? <FiChevronDown /> : <FiChevronRight />}
				</button>
			) : (
				toggle
			)}
			<span className={iconClassName ? `chead-icon ${iconClassName}` : "chead-icon"}>{icon}</span>
			<span className={titleClassName ? `chead-title ${titleClassName}` : "chead-title"}>{children}</span>
			{after}
		</div>
	);
}
