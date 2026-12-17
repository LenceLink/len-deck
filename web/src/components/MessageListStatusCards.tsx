import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import type { CSSProperties } from "react";
import { FiChevronDown, FiChevronRight, FiX } from "react-icons/fi";
import type { UiMessage, UiState } from "../types";
import { formatTime, MessageModel, MessageTime, roleLabel } from "./Message";
import { splitTurnWork } from "./message-cluster";
import { formatTokens } from "../format-tokens";
import { useFloatingPanel } from "../use-floating-panel";
import { useT } from "../i18n";
import { formatWorkDuration, useTurnWorkMetrics } from "../hooks/useMessageListExtras";
import { getServerNow } from "../server-clock";
import { noteUserLayoutChange } from "./scroll-viewport-controller";
import { classifyTouchStepAxis } from "./scroll-classify";

interface TurnWorkClusterProps {
	/** 工作聚类稳定 ID：用于向 MessageList 上报小窗滚动是否脱离底部 */
	clusterId: string;
	msgs: readonly UiMessage[];
	isWorking: boolean;
	isLatestTurn: boolean;
	turnTiming?: UiState["turnTiming"];
	prevUserTs?: number;
	fallbackModel?: string | null;
	forceOpen?: boolean;
	searchActive?: boolean;
	/** 用户已脱离底部跟随（自由浏览）：本轮结束时推迟收起，避免塌陷抬走阅读位置 */
	readAway?: boolean;
	/** 外层点击「回到底部」时递增，用于通知已展开的工作小窗同步滚到底并恢复吸底 */
	scrollBottomNonce?: number;
	/** 小窗内部是否脱离底部：外层据此显示「回到底部」浮标 */
	onWorkAwayChange?: (clusterId: string, away: boolean) => void;
	/** 触摸可滚动工作小窗并锁定外层滚动时回调：通知外层脱离自动贴底，避免流式吐字与防穿透锁拉锯闪烁 */
	onWorkTouchLock?: () => void;
	/** 与外层滚动控制器共享的程序化滚动宽限截止时间：放行外层合法程序化滚动补偿，避免互搏 */
	outerProgUntilRef?: { current: number };
	renderCard: (m: UiMessage, isDenseCluster?: boolean) => ReactNode;
}

/**
 * 首包到达前的等待占位块：复用与 TurnWorkCluster 一致的 `.work-cluster.is-working` 头部样式，
 * 每秒刷新已用时长（如 `Working 5s`）并提示 `等待首字…`，首包到达后无缝衔接至工作聚类。
 */
export const StreamingWaitLine = memo(function StreamingWaitLine({
	startedAt,
	model,
}: {
	startedAt?: number;
	model?: string | null;
}) {
	const t = useT();
	const fallbackStartRef = useRef<number>(getServerNow());
	const [nowTick, setNowTick] = useState(() => getServerNow());
	useEffect(() => {
		fallbackStartRef.current = getServerNow();
		setNowTick(getServerNow());
		const timer = window.setInterval(() => setNowTick(getServerNow()), 1000);
		return () => window.clearInterval(timer);
	}, [startedAt]);
	const startTs = typeof startedAt === "number" ? startedAt : fallbackStartRef.current;
	return (
		<div className="work-cluster is-working" role="status">
			<div className="msg-meta work-cluster-meta">
				<span className="msg-role">{roleLabel("assistant", t)}</span>
				{model && <MessageModel model={model} />}
				<MessageTime timestamp={startTs} />
			</div>
			<div className="work-cluster-head">
				<div className="work-cluster-toggle is-static">
					<span className="work-cluster-pulse" aria-hidden="true" />
					<span className="work-cluster-label">{`Working ${formatWorkDuration(Math.max(0, nowTick - startTs))}`}</span>
				</div>
				<span className="work-cluster-speed">{t("workClusterWaitingFirstToken")}</span>
			</div>
		</div>
	);
});

/**
 * 同一轮中间思考/工具调用的折叠聚类组件：
 * 工作进行中展开并自动滚底，完成后自动收起为 `Worked Xs` 头部，并在右侧展示 OTPS 与 TTFT。
 */
export const TurnWorkCluster = memo(function TurnWorkCluster({
	clusterId,
	msgs,
	isWorking,
	isLatestTurn,
	turnTiming,
	prevUserTs,
	fallbackModel,
	forceOpen = false,
	searchActive = false,
	readAway = false,
	scrollBottomNonce = 0,
	onWorkAwayChange,
	onWorkTouchLock,
	outerProgUntilRef,
	renderCard,
}: TurnWorkClusterProps) {
	const t = useT();
	const [manualOpen, setManualOpen] = useState<boolean | null>(null);
	// 用户不在底部阅读时推迟本轮结束的收起：瞬时塌陷会把整屏内容抬走（实测 320px 上跳）
	const [holdOpen, setHoldOpen] = useState(false);
	// 记录用户是否在工作区内部主动展开/翻看过条目，用于保留展开状态与滚动位置
	const userInspectedRef = useRef(false);
	// 渲染期同步处理 isWorking: true -> false 的展开态收敛，避免先在首轮渲染卸载 .work-cluster-scroll
	// （引发外层 scrollTop 上移与内层 scrollTop 归零）再在 useEffect 中重新挂载造成小窗闪入视野后瞬消
	const [prevWorking, setPrevWorking] = useState(isWorking);
	let effectiveManualOpen = manualOpen;
	if (prevWorking !== isWorking) {
		setPrevWorking(isWorking);
		if (prevWorking && !isWorking) {
			if (userInspectedRef.current) {
				effectiveManualOpen = manualOpen === null ? true : manualOpen;
				if (effectiveManualOpen !== manualOpen) setManualOpen(effectiveManualOpen);
			} else if (readAway && manualOpen === null) {
				// 用户正在上方阅读：本轮结束先不收起，等回到跟随态再收敛
				setHoldOpen(true);
			}
		}
	}
	// 回到跟随态（用户回到底部/主动回底）后再收起：此时 scrollTop 贴底，塌陷只会被浏览器钳位，不会抬走阅读位置
	if (!readAway && holdOpen) setHoldOpen(false);

	const [nowTick, setNowTick] = useState(() => getServerNow());
	useEffect(() => {
		if (!isWorking) return;
		setNowTick(getServerNow());
		const timer = window.setInterval(() => setNowTick(getServerNow()), 1000);
		return () => window.clearInterval(timer);
	}, [isWorking]);

	const split = useMemo(() => splitTurnWork(msgs), [msgs]);
	// 流式期间的划分快照：收尾重分类会把正文从 final 区挪进工作小窗（实测整屏位移 227px）。
	// 用户正在上方阅读时冻结该划分，回到跟随态（贴底）后再重分类，此时浏览器钳位不会抬走阅读位置。
	// 仅在「流式结束且用户尚未回底」窗口内使用快照：一旦回底就用当前划分刷新，
	// 否则用户下次上滑会拿到过期划分（最终回答被藏进折叠区，且切换瞬间高度突变）。
	const streamingSplitRef = useRef(split);
	const prevSplit = streamingSplitRef.current;
	// 仅当“旧快照已有最终正文，且新划分把该正文挪进折叠区或移走”时才冻结，防止整屏位移；
	// 若收尾只是新增最终正文或补齐同一条最终正文的尾字/错误信息，必须放行最新划分。
	const movedFinIntoWork = Boolean(prevSplit.fin && (!split.fin || split.fin.id !== prevSplit.fin.id));
	if (isWorking || !readAway || !movedFinIntoWork) {
		streamingSplitRef.current = split;
	}
	const effectiveSplit = !isWorking && readAway && movedFinIntoWork ? streamingSplitRef.current : split;
	const hasWork = effectiveSplit.work.length > 0;
	const expanded = Boolean(
		effectiveManualOpen !== null ? effectiveManualOpen : holdOpen || isWorking || forceOpen || searchActive,
	);

	// 展开过的轮次在收起后仍保留 DOM：直接卸载会让 320px 工作区瞬间塌陷，
	// 外层滚动锚定把小窗头部拽进视野后又立刻消失（流式结束时的"闪现"）
	const mountedOnceRef = useRef(expanded);
	if (expanded) mountedOnceRef.current = true;

	const workScrollRef = useRef<HTMLDivElement>(null);
	const workContentRef = useRef<HTMLDivElement>(null);
	const stickWorkBottomRef = useRef(true);
	const workAwayRef = useRef(false);
	const workTouchingRef = useRef(false);
	const workTouchLastYRef = useRef<number | null>(null);
	const workTouchStartXRef = useRef<number | null>(null);
	const workTouchStartYRef = useRef<number | null>(null);
	const workTouchLastXRef = useRef<number | null>(null);
	const workTouchHorizontalLockedRef = useRef(false);
	const workProgUntilRef = useRef(0);
	const lastWorkScrollTopRef = useRef(0);
	const reportWorkAway = useCallback(
		(away: boolean) => {
			if (workAwayRef.current === away) return;
			workAwayRef.current = away;
			onWorkAwayChange?.(clusterId, away);
		},
		[clusterId, onWorkAwayChange],
	);
	const setWorkStick = useCallback(
		(stick: boolean) => {
			stickWorkBottomRef.current = stick;
			reportWorkAway(!stick);
		},
		[reportWorkAway],
	);
	// 回调挂载时同步当前贴底状态；卸载/回调撤销时清除上报，避免外层浮标被已消失的小窗永久占住
	useEffect(() => {
		if (!onWorkAwayChange) return;
		onWorkAwayChange(clusterId, !stickWorkBottomRef.current);
		return () => onWorkAwayChange(clusterId, false);
	}, [clusterId, onWorkAwayChange]);
	// 小窗收起后内部滚动区不再存在，恢复贴底并撤销上报
	useEffect(() => {
		if (!expanded) {
			setWorkStick(true);
			lastWorkScrollTopRef.current = 0;
		}
	}, [expanded, setWorkStick]);
	const syncWorkScrollBottom = useCallback(() => {
		if (!stickWorkBottomRef.current || workTouchingRef.current) return;
		const el = workScrollRef.current;
		if (!el) return;
		const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
		// 用户通过拖动滚动条滑块或键盘翻页把 scrollTop 往回拉时，立即让权脱离吸底；
		// 内容折叠变矮导致浏览器钳位 scrollTop 时实际仍贴底，不误判为往回拉
		if (el.scrollTop < lastWorkScrollTopRef.current - 4 && maxTop - el.scrollTop > 1) {
			setWorkStick(false);
			userInspectedRef.current = true;
			return;
		}
		if (maxTop - el.scrollTop <= 1) {
			lastWorkScrollTopRef.current = el.scrollTop;
			return;
		}
		workProgUntilRef.current = performance.now() + 80;
		el.scrollTop = el.scrollHeight;
		lastWorkScrollTopRef.current = el.scrollTop;
	}, [setWorkStick]);
	useLayoutEffect(() => {
		if (!expanded || !isWorking) return;
		syncWorkScrollBottom();
	}, [expanded, isWorking, msgs, syncWorkScrollBottom]);
	// 流式思考在 msgs 到达后仍会按帧平滑吐字撑高 DOM；监听内部包裹层高度变化同步吸底，避免底部被顶出边界。
	// 已展开的非流式小窗同样监听：内容收缩（如折叠条目）导致实际贴底时也要恢复吸底并撤销外层浮标；
	// 但已完成小窗不主动拉到底（避免手动展开时初始回调把历史过程滚走），触摸中不抢先恢复吸底。
	useEffect(() => {
		if (!expanded) return;
		const contentEl = workContentRef.current;
		if (!contentEl || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => {
			if (workTouchingRef.current) return;
			const el = workScrollRef.current;
			if (el && !stickWorkBottomRef.current) {
				const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
				if (gap <= 1) setWorkStick(true);
			}
			if (isWorking) syncWorkScrollBottom();
		});
		ro.observe(contentEl);
		return () => ro.disconnect();
	}, [expanded, isWorking, setWorkStick, syncWorkScrollBottom]);

	const prevScrollBottomNonceRef = useRef(scrollBottomNonce);
	useLayoutEffect(() => {
		if (scrollBottomNonce === prevScrollBottomNonceRef.current) return;
		prevScrollBottomNonceRef.current = scrollBottomNonce;
		if (!expanded) return;
		// 点击「回到底部」视为用户不再检查历史过程，允许本轮结束后自动收起
		userInspectedRef.current = false;
		if (stickWorkBottomRef.current) return;
		setWorkStick(true);
		const el = workScrollRef.current;
		if (!el) return;
		workProgUntilRef.current = performance.now() + 80;
		el.scrollTop = el.scrollHeight;
		lastWorkScrollTopRef.current = el.scrollTop;
	}, [scrollBottomNonce, expanded, setWorkStick]);

	const handleWorkScroll = () => {
		const el = workScrollRef.current;
		if (!el) return;
		const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
		if (performance.now() < workProgUntilRef.current) {
			// 程序化保护窗内忽略自身滚动触发的判脱离，但彻底贴底且未往回拉时恢复吸底（幂等），
			// 避免与保护窗内的滚轮上翻意图冲突
			if (gap <= 1 && el.scrollTop >= lastWorkScrollTopRef.current - 0.5) setWorkStick(true);
			return;
		}
		if (workTouchingRef.current) {
			if (gap >= 12) {
				setWorkStick(false);
				userInspectedRef.current = true;
			}
			return;
		}
		const nearBottom = gap < 12;
		setWorkStick(nearBottom);
		if (!nearBottom) userInspectedRef.current = true;
	};

	const handleWorkTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
		const el = workScrollRef.current;
		if (el && el.scrollHeight - el.clientHeight > 1) {
			e.stopPropagation();
		}
		workTouchingRef.current = true;
		const x = e.touches[0]?.clientX;
		const y = e.touches[0]?.clientY;
		workTouchStartXRef.current = x ?? null;
		workTouchStartYRef.current = y ?? null;
		workTouchLastXRef.current = x ?? null;
		workTouchLastYRef.current = y ?? null;
		workTouchHorizontalLockedRef.current = false;
	};

	const handleWorkTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
		const el = workScrollRef.current;
		if (el && el.scrollHeight - el.clientHeight > 1) {
			e.stopPropagation();
		}
		const x = e.touches[0]?.clientX;
		const y = e.touches[0]?.clientY;
		if (x === undefined || y === undefined) return;
		const prevX = workTouchLastXRef.current;
		const prevY = workTouchLastYRef.current;
		const startX = workTouchStartXRef.current ?? x;
		const startY = workTouchStartYRef.current ?? y;
		const decision = classifyTouchStepAxis({
			stepX: prevX === null ? 0 : x - prevX,
			stepY: prevY === null ? 0 : y - prevY,
			totalDx: x - startX,
			totalDy: y - startY,
			horizontalLocked: workTouchHorizontalLockedRef.current,
		});
		workTouchLastXRef.current = x;
		workTouchLastYRef.current = y;
		if (decision.horizontalLocked) {
			// 横向手势（如滑开侧栏抽屉）锁定后整个手势不再脱离小窗吸底
			workTouchHorizontalLockedRef.current = true;
			return;
		}
		if (decision.suppressed) return;
		// 手指向下划（想往上翻看历史过程卡片）时立即脱离吸底，绝不再被流式思考强拉回底
		if (decision.direction === "up") {
			setWorkStick(false);
			userInspectedRef.current = true;
		}
	};

	const handleWorkTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
		const el = workScrollRef.current;
		if (el && el.scrollHeight - el.clientHeight > 1) {
			e.stopPropagation();
		}
		workTouchingRef.current = false;
		workTouchLastYRef.current = null;
		workTouchStartXRef.current = null;
		workTouchStartYRef.current = null;
		workTouchLastXRef.current = null;
		workTouchHorizontalLockedRef.current = false;
		// 触摸期间 handleWorkScroll 不恢复吸底，松手时必须重新判定底部，否则滑回底部后外层浮标常驻
		if (el) {
			const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
			if (gap < 12) {
				const wasAway = workAwayRef.current;
				setWorkStick(true);
				// 触摸小窗时 onWorkTouchLock 会让外层脱离吸底；即使此前未上报脱离，松手贴底时也补发通知让外层恢复跟随
				if (!wasAway) onWorkAwayChange?.(clusterId, false);
			} else {
				// 松手时未贴底：同步为脱离态，避免触摸锁已挂起外层但小窗未上报 away 导致外层无法回收
				setWorkStick(false);
				userInspectedRef.current = true;
			}
		}
	};

	// 移动端小窗已到顶/底后再次起手滑动、或同一手势内滑过边界时，浏览器会跳过 overscroll-behavior: contain
	// 把手势/惯性路由给外层消息列表；用非 passive touchmove（含手势方向锁与高分屏容差）+ 外层 scrollTop 锁定双保险
	const onWorkTouchLockRef = useRef(onWorkTouchLock);
	onWorkTouchLockRef.current = onWorkTouchLock;
	const outerProgUntilRefHolder = useRef(outerProgUntilRef);
	outerProgUntilRefHolder.current = outerProgUntilRef;
	const workMounted = hasWork && mountedOnceRef.current;
	useEffect(() => {
		if (!workMounted) return;
		const el = workScrollRef.current;
		if (!el) return;
		let startX = 0;
		let startY = 0;
		let lastY = 0;
		let lockedAxis: "x" | "y" | null = null;
		let workLockNotified = false;
		let hasHorizChild = false;
		let outerEl: HTMLElement | null = null;
		let outerLockedTop = 0;
		let outerLockActive = false;
		let outerUnlockTimer: number | null = null;

		// 检查触摸目标到小窗之间是否存在可横向滚动的子容器（如长代码行）
		const detectHorizontalChild = (target: EventTarget | null): boolean => {
			let node = target instanceof HTMLElement ? target : null;
			while (node && node !== el) {
				if (node.scrollWidth - node.clientWidth > 1) {
					const overflowX = window.getComputedStyle(node).overflowX;
					if (overflowX === "auto" || overflowX === "scroll") return true;
				}
				node = node.parentElement;
			}
			return false;
		};

		// 检查触摸目标到小窗之间是否存在在当前方向仍可滚动的内层子容器（如展开的代码块）
		const hasScrollableChild = (target: EventTarget | null, dy: number): boolean => {
			let node = target instanceof HTMLElement ? target : null;
			while (node && node !== el) {
				const max = node.scrollHeight - node.clientHeight;
				// 忽略 1~4px 的亚像素/行高舍入误差，避免误判为可滚动子容器而放行
				if (max > 4) {
					const overflowY = window.getComputedStyle(node).overflowY;
					if (overflowY === "auto" || overflowY === "scroll") {
						if ((dy > 0 && node.scrollTop > 1) || (dy < 0 && node.scrollTop < max - 1)) {
							return true;
						}
					}
				}
				node = node.parentElement;
			}
			return false;
		};

		const onOuterScroll = () => {
			if (!outerLockActive || !outerEl || (hasHorizChild && lockedAxis === "x")) return;
			// 放行外层合法的程序化滚动（阅读锚点补偿/前插补偿/显式回底等），同步推进锁定基线，杜绝双向覆盖闪烁
			const progUntil = outerProgUntilRefHolder.current?.current ?? 0;
			if (progUntil > 0 && Date.now() < progUntil) {
				outerLockedTop = outerEl.scrollTop;
				return;
			}
			if (Math.abs(outerEl.scrollTop - outerLockedTop) > 0.5) {
				outerEl.scrollTop = outerLockedTop;
			}
		};

		// 用户在小窗外（外层消息流）发起新触摸或滚轮时，立即解除小窗残留的惯性锁定
		const onOuterNewGesture = (ev: Event) => {
			if (ev.target instanceof Node && el.contains(ev.target)) return;
			releaseOuterLock();
		};

		const releaseOuterLock = () => {
			if (outerUnlockTimer !== null) {
				window.clearTimeout(outerUnlockTimer);
				outerUnlockTimer = null;
			}
			if (outerEl) {
				outerEl.removeEventListener("scroll", onOuterScroll);
				outerEl.removeEventListener("touchstart", onOuterNewGesture, true);
				outerEl.removeEventListener("wheel", onOuterNewGesture, true);
				outerEl = null;
			}
			outerLockActive = false;
		};

		const onTouchStart = (e: TouchEvent) => {
			if (e.touches.length !== 1) return;
			releaseOuterLock();
			startX = e.touches[0].clientX;
			startY = e.touches[0].clientY;
			lastY = startY;
			lockedAxis = null;
			workLockNotified = false;
			hasHorizChild = detectHorizontalChild(e.target);

			const maxScroll = el.scrollHeight - el.clientHeight;
			if (maxScroll > 1) {
				const outer = el.closest<HTMLElement>(".messages");
				if (outer) {
					// 触摸可滚动工作小窗时先锁外层位置；确认纵向手势后再通知外层脱离自动贴底，
					// 避免横向左/右滑开抽屉时起手就误脱离吸底
					outerEl = outer;
					outerLockedTop = outer.scrollTop;
					outerLockActive = true;
					outer.addEventListener("scroll", onOuterScroll, { passive: true });
					outer.addEventListener("touchstart", onOuterNewGesture, { capture: true, passive: true });
					outer.addEventListener("wheel", onOuterNewGesture, { capture: true, passive: true });
				}
			}
		};

		const onTouchMove = (e: TouchEvent) => {
			if (e.touches.length !== 1) return;
			const curX = e.touches[0].clientX;
			const curY = e.touches[0].clientY;
			const totalDx = curX - startX;
			const totalDy = curY - startY;
			const dy = curY - lastY;
			lastY = curY;

			if (lockedAxis === null) {
				if (hasHorizChild && Math.abs(totalDx) >= 6 && Math.abs(totalDx) > Math.abs(totalDy) * 1.2) {
					lockedAxis = "x";
					outerLockActive = false;
				} else if (!hasHorizChild && Math.abs(totalDx) >= 12 && Math.abs(totalDx) > Math.abs(totalDy) * 2.5) {
					lockedAxis = "x";
				} else if (Math.abs(totalDy) >= 6 && Math.abs(totalDy) >= Math.abs(totalDx)) {
					lockedAxis = "y";
				} else if (hasHorizChild && Math.abs(totalDx) > Math.abs(totalDy)) {
					// 内部确有可横向滚动容器时，slop 期内水平趋势暂不拦截，避免误杀横向滚动
					return;
				}
			}
			if (lockedAxis === "x") return;

			// 首次确认为纵向手势时通知外层脱离自动贴底（保持原有防穿透锁与流式撑高不拉锯语义）
			if (lockedAxis === "y" && !workLockNotified) {
				const maxScroll = el.scrollHeight - el.clientHeight;
				if (maxScroll > 1) {
					workLockNotified = true;
					onWorkTouchLockRef.current?.();
				}
			}

			const effDy = dy !== 0 ? dy : totalDy;
			if (effDy === 0) return;

			const maxScroll = el.scrollHeight - el.clientHeight;
			// 小窗自身不可滚动且内部无竖向可滚子容器时，放行给外层消息流
			if (maxScroll <= 1 && !hasScrollableChild(e.target, effDy)) return;
			if (hasScrollableChild(e.target, effDy)) return;

			const atTop = el.scrollTop <= 1;
			const atBottom = el.scrollTop >= maxScroll - 1;
			if ((effDy > 0 && atTop) || (effDy < 0 && atBottom)) {
				if (e.cancelable) e.preventDefault();
			}
		};

		const onTouchEnd = () => {
			if (!outerLockActive) return;
			// 覆盖松手后惯性滚动尾部穿透，若用户在此期间触摸小窗外部则由 onOuterNewGesture 立即释放
			outerUnlockTimer = window.setTimeout(releaseOuterLock, 400);
		};

		el.addEventListener("touchstart", onTouchStart, { passive: true });
		el.addEventListener("touchmove", onTouchMove, { passive: false });
		el.addEventListener("touchend", onTouchEnd, { passive: true });
		el.addEventListener("touchcancel", onTouchEnd, { passive: true });
		return () => {
			releaseOuterLock();
			el.removeEventListener("touchstart", onTouchStart);
			el.removeEventListener("touchmove", onTouchMove);
			el.removeEventListener("touchend", onTouchEnd);
			el.removeEventListener("touchcancel", onTouchEnd);
		};
	}, [workMounted]);

	const handleWorkWheel = (e: React.WheelEvent<HTMLDivElement>) => {
		if (e.deltaY < 0) {
			setWorkStick(false);
			userInspectedRef.current = true;
		}
	};

	const handleWorkClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
		const target = e.target as HTMLElement | null;
		if (!target) return;
		const disclosure = target.closest("[aria-expanded]");
		const isExpanding =
			disclosure?.getAttribute("aria-expanded") === "false" || Boolean(target.closest(".thinking-tr-btn"));
		if (isExpanding) {
			// 用户主动展开内部思考/工具条目时，暂停自动吸底并保留工作区展开状态
			userInspectedRef.current = true;
			setWorkStick(false);
		}
	};

	const firstMsg = msgs[0];
	const lastMsg = msgs[msgs.length - 1];
	const headModel = useMemo(() => {
		for (let i = msgs.length - 1; i >= 0; i--) {
			if (msgs[i].model) return msgs[i].model;
		}
		return firstMsg?.model || (isWorking ? fallbackModel : null) || undefined;
	}, [msgs, firstMsg?.model, isWorking, fallbackModel]);
	const headTs = firstMsg?.timestamp;

	const { validTurnTiming, durLabel, stepUsages, cacheHitRate, speedMeta, liveLastMetrics, summedTurnMetrics } =
		useTurnWorkMetrics({
			msgs,
			isWorking,
			isLatestTurn,
			turnTiming,
			prevUserTs,
			firstMsg,
			lastMsg,
			nowTick,
			hasWork,
		});

	const cacheBtnRef = useRef<HTMLButtonElement>(null);
	const [cachePopOpen, setCachePopOpen] = useState(false);
	const [sheetDragY, setSheetDragY] = useState(0);
	const [sheetDragging, setSheetDragging] = useState(false);
	const sheetDragRef = useRef<{ startY: number; startAt: number; active: boolean }>({
		startY: 0,
		startAt: 0,
		active: false,
	});
	const [isMobileCacheSheet, setIsMobileCacheSheet] = useState(() =>
		typeof window !== "undefined" && typeof window.matchMedia === "function"
			? window.matchMedia("(max-width: 640px)").matches
			: false,
	);
	useEffect(() => {
		if (!cachePopOpen) {
			setSheetDragY(0);
			setSheetDragging(false);
			sheetDragRef.current.active = false;
			cacheBtnRef.current?.blur();
			return;
		}
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
		const mq = window.matchMedia("(max-width: 640px)");
		const sync = () => setIsMobileCacheSheet(mq.matches);
		sync();
		mq.addEventListener?.("change", sync);
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setCachePopOpen(false);
		};
		window.addEventListener("keydown", onKey);
		return () => {
			mq.removeEventListener?.("change", sync);
			window.removeEventListener("keydown", onKey);
		};
	}, [cachePopOpen]);
	const {
		panelRef: cachePanelRef,
		style: cachePanelStyle,
		measure: cachePanelMeasure,
	} = useFloatingPanel({
		open: cachePopOpen && !isMobileCacheSheet,
		anchor: cacheBtnRef,
		side: "bottom",
		align: "right",
		onClose: () => setCachePopOpen(false),
	});
	useLayoutEffect(() => {
		if (cachePopOpen && !isMobileCacheSheet) cachePanelMeasure();
	});

	const isDenseWork = effectiveSplit.work.length >= 4;
	const hasSpeedBar = Boolean(speedMeta.prefix || speedMeta.cacheText || speedMeta.waiting);
	const canShowCachePop = Boolean(
		stepUsages.length > 0 || validTurnTiming?.lastRequestUsage || validTurnTiming?.turnUsage,
	);

	return (
		<div className={`work-cluster${expanded ? " is-open" : ""}${isWorking ? " is-working" : ""}`}>
			<div className="msg-meta work-cluster-meta">
				<span className="msg-role">{roleLabel(firstMsg?.role ?? "assistant", t)}</span>
				{headModel && <MessageModel model={headModel} />}
				{typeof headTs === "number" && <MessageTime timestamp={headTs} />}
			</div>
			{(durLabel || hasSpeedBar) && (
				<div className="work-cluster-head">
					{hasWork ? (
						<button
							type="button"
							className="work-cluster-toggle"
							aria-expanded={expanded}
							onClick={() => {
								// 展开/收起工作簇是用户显式改布局：不参与自由浏览阅读锚点补偿
								noteUserLayoutChange();
								setManualOpen(!expanded);
							}}
						>
							{isWorking && <span className="work-cluster-pulse" aria-hidden="true" />}
							<span className="work-cluster-label">{durLabel || "Worked"}</span>
							<span className="work-cluster-chevron" aria-hidden="true">
								{expanded ? <FiChevronDown /> : <FiChevronRight />}
							</span>
						</button>
					) : (
						<div className="work-cluster-toggle is-static">
							{isWorking && <span className="work-cluster-pulse" aria-hidden="true" />}
							<span className="work-cluster-label">{durLabel}</span>
						</div>
					)}
					{hasSpeedBar && (
						<span className="work-cluster-speed">
							{speedMeta.waiting ? (
								t("workClusterWaitingFirstToken")
							) : (
								<>
									{speedMeta.prefix}
									{speedMeta.prefix && speedMeta.cacheText ? " · " : ""}
									{speedMeta.cacheText &&
										(canShowCachePop ? (
											<button
												ref={cacheBtnRef}
												type="button"
												className="work-cluster-cache-btn"
												title={t("workClusterCachePopTitle")}
												aria-expanded={cachePopOpen}
												onClick={(e) => {
													e.stopPropagation();
													setCachePopOpen((v) => !v);
												}}
											>
												{speedMeta.cacheText}
											</button>
										) : (
											speedMeta.cacheText
										))}
								</>
							)}
						</span>
					)}
				</div>
			)}
			{cachePopOpen &&
				canShowCachePop &&
				createPortal(
					(() => {
						const hasSummary =
							Boolean(isWorking && liveLastMetrics) ||
							Boolean(summedTurnMetrics && (stepUsages.length > 1 || isWorking));
						const handleSheetTouchStart = (e: React.TouchEvent) => {
							if (!isMobileCacheSheet || e.touches.length !== 1) return;
							sheetDragRef.current = {
								startY: e.touches[0].clientY,
								startAt: Date.now(),
								active: true,
							};
							setSheetDragging(true);
						};
						const handleSheetTouchMove = (e: React.TouchEvent) => {
							if (!sheetDragRef.current.active || e.touches.length !== 1) return;
							const dy = e.touches[0].clientY - sheetDragRef.current.startY;
							if (dy > 0) {
								setSheetDragY(dy);
							} else {
								setSheetDragY(0);
							}
						};
						const handleSheetTouchEnd = (e: React.TouchEvent) => {
							if (!sheetDragRef.current.active) return;
							sheetDragRef.current.active = false;
							const endY = e.changedTouches[0]?.clientY ?? sheetDragRef.current.startY;
							const dy = Math.max(0, endY - sheetDragRef.current.startY);
							const dt = Math.max(1, Date.now() - sheetDragRef.current.startAt);
							const velocity = dy / dt; // px/ms
							setSheetDragging(false);
							if (dy >= 64 || (dy >= 24 && velocity >= 0.45)) {
								e.preventDefault();
								setSheetDragY(0);
								setCachePopOpen(false);
								cacheBtnRef.current?.blur();
							} else {
								setSheetDragY(0);
							}
						};
						const sheetStyle: CSSProperties | undefined = isMobileCacheSheet
							? {
									transform: sheetDragY > 0 ? `translateY(${sheetDragY}px)` : undefined,
									transition: sheetDragging ? "none" : "transform 180ms ease-out",
								}
							: cachePanelStyle;
						const panelNode = (
							<div
								ref={isMobileCacheSheet ? undefined : cachePanelRef}
								style={sheetStyle}
								className={`context-usage-panel work-cluster-cache-panel${isMobileCacheSheet ? " is-sheet" : ""}`}
								role="dialog"
								aria-label={t("workClusterCachePanelTitle")}
								onClick={(e) => e.stopPropagation()}
							>
								<div
									className="work-cluster-cache-drag-zone"
									onTouchStart={handleSheetTouchStart}
									onTouchMove={handleSheetTouchMove}
									onTouchEnd={handleSheetTouchEnd}
									onTouchCancel={handleSheetTouchEnd}
								>
									{isMobileCacheSheet && <div className="work-cluster-cache-handle" aria-hidden="true" />}
									<header className="context-usage-header work-cluster-cache-header">
										<h3>{t("workClusterCachePanelTitle")}</h3>
										<div className="work-cluster-cache-header-right">
											<span>
												{cacheHitRate !== null
													? t("workClusterCacheTotal", { pct: (cacheHitRate * 100).toFixed(1) })
													: "--"}
											</span>
											{isMobileCacheSheet && (
												<button
													type="button"
													className="work-cluster-cache-close"
													aria-label={t("close")}
													onClick={() => setCachePopOpen(false)}
												>
													<FiX />
												</button>
											)}
										</div>
									</header>
								</div>
								<ul className="context-usage-categories work-cluster-cache-list">
									{stepUsages.map((st, idx) => (
										<li key={st.id} className={`work-cluster-cache-row${st.source === "bili" ? " is-bili" : ""}`}>
											<span
												className="context-usage-label work-cluster-cache-step"
												title={st.source === "bili" ? `[bili] ${st.label}` : st.label}
											>
												<span className="work-cluster-cache-idx">{`#${idx + 1}`}</span>
												{st.source === "bili" && <span className="work-cluster-cache-badge">bili</span>}
												<span className="work-cluster-cache-name">{st.label}</span>
											</span>
											<span className="context-usage-value work-cluster-cache-val">
												<span className="work-cluster-cache-pct">{`${(st.hitRate * 100).toFixed(1)}%`}</span>
												<span className="work-cluster-cache-tok">
													{t("workClusterCacheTokens", {
														read: formatTokens(st.cacheRead),
														input: formatTokens(st.totalInput),
														output: formatTokens(st.output),
													})}
												</span>
											</span>
										</li>
									))}
								</ul>
								{hasSummary && (
									<div className="work-cluster-cache-footer">
										{isWorking && liveLastMetrics && (
											<div className="work-cluster-cache-row is-summary">
												<span className="context-usage-label work-cluster-cache-step">最新一次调用</span>
												<span className="context-usage-value work-cluster-cache-val">
													<span className="work-cluster-cache-pct">{`${(liveLastMetrics.hitRate * 100).toFixed(1)}%`}</span>
													<span className="work-cluster-cache-tok">
														{t("workClusterCacheTokens", {
															read: formatTokens(liveLastMetrics.read),
															input: formatTokens(liveLastMetrics.totalInput),
															output: formatTokens(liveLastMetrics.output),
														})}
													</span>
												</span>
											</div>
										)}
										{summedTurnMetrics && (stepUsages.length > 1 || isWorking) && (
											<div className="work-cluster-cache-row is-summary">
												<span className="context-usage-label work-cluster-cache-step">本轮累计</span>
												<span className="context-usage-value work-cluster-cache-val">
													<span className="work-cluster-cache-pct">{`${(summedTurnMetrics.hitRate * 100).toFixed(1)}%`}</span>
													<span className="work-cluster-cache-tok">
														{t("workClusterCacheTokens", {
															read: formatTokens(summedTurnMetrics.read),
															input: formatTokens(summedTurnMetrics.totalInput),
															output: formatTokens(summedTurnMetrics.output),
														})}
													</span>
												</span>
											</div>
										)}
									</div>
								)}
							</div>
						);
						return isMobileCacheSheet ? (
							<div className="work-cluster-cache-backdrop" onClick={() => setCachePopOpen(false)}>
								{panelNode}
							</div>
						) : (
							panelNode
						);
					})(),
					document.body,
				)}
			{hasWork && mountedOnceRef.current && (
				<div
					className={`work-cluster-scroll${expanded ? (effectiveManualOpen === true ? " is-manual-open" : "") : " is-collapsed"}`}
					ref={workScrollRef}
					aria-hidden={!expanded}
					inert={!expanded}
					onScroll={handleWorkScroll}
					onTouchStart={handleWorkTouchStart}
					onTouchMove={handleWorkTouchMove}
					onTouchEnd={handleWorkTouchEnd}
					onTouchCancel={handleWorkTouchEnd}
					onWheel={handleWorkWheel}
					onClickCapture={handleWorkClickCapture}
				>
					<div className="work-cluster-scroll-inner" ref={workContentRef}>
						{effectiveSplit.work.map((m) => renderCard(m, isDenseWork))}
					</div>
				</div>
			)}
			{effectiveSplit.fin && <div className="work-cluster-final">{renderCard(effectiveSplit.fin, false)}</div>}
		</div>
	);
});
