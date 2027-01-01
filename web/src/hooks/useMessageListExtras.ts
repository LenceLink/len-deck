import {
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	type Dispatch,
	type RefObject,
	type SetStateAction,
} from "react";

import type { UiMessage, UiState } from "../types";
import { isExportableMessage, setExportMessageCatalog, useExportImage } from "../export-image-state";
import { getElementVisualRect } from "../components/scroll-viewport-controller";
import { formatWorkDuration, useTurnWorkMetrics } from "./useTurnWorkMetrics";

export { formatWorkDuration, useTurnWorkMetrics };

// ───────────────────────── MessageList 外围副作用 ─────────────────────────

/**
 * 窄屏视口判定：与服务端 MOBILE_VIEWPORT_MAX_WIDTH = 768 对齐，
 * 手机端首屏 80 条配 100 阈值，桌面端首屏 100 条配 120 阈值。
 */
export function useIsMobileViewport(): boolean {
	const [isMobileViewport, setIsMobileViewport] = useState(() =>
		typeof window !== "undefined" && typeof window.matchMedia === "function"
			? window.matchMedia("(max-width: 768px)").matches
			: false,
	);
	useEffect(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
		const mq = window.matchMedia("(max-width: 768px)");
		const sync = () => setIsMobileViewport(mq.matches);
		sync();
		mq.addEventListener("change", sync);
		return () => mq.removeEventListener("change", sync);
	}, []);
	return isMobileViewport;
}

export interface QuestionNavItem {
	id: string;
	text: string;
}

interface QuestionNavActiveInput {
	questions: readonly QuestionNavItem[];
	scrollRef: RefObject<HTMLDivElement | null>;
	elsRef: RefObject<Map<string, HTMLDivElement>>;
	stickRef: Readonly<{ current: boolean }>;
	escapedRef: Readonly<{ current: boolean }>;
}

/**
 * 问题导航高亮同步：按滚动位置计算当前问题索引，吸底时直接高亮最后一条。
 * 返回的 scheduleActiveFromScroll 由滚动主路径在 onScroll 中调用（保持原调用点不变）。
 */
export function useQuestionNavActive({ questions, scrollRef, elsRef, stickRef, escapedRef }: QuestionNavActiveInput) {
	const [activeIdx, setActiveIdx] = useState(-1);
	const activeIdxRef = useRef(-1);
	const activeRafRef = useRef(0);
	const questionsRef = useRef(questions);
	useEffect(() => {
		questionsRef.current = questions;
	}, [questions]);

	const updateActiveFromScroll = useCallback(() => {
		const el = scrollRef.current;
		const qs = questionsRef.current;
		if (!el || qs.length === 0) return;
		if (stickRef.current && !escapedRef.current) {
			const lastIdx = qs.length - 1;
			if (lastIdx !== activeIdxRef.current) {
				activeIdxRef.current = lastIdx;
				setActiveIdx(lastIdx);
			}
			return;
		}
		const containerRect = el.getBoundingClientRect();
		const containerTop = containerRect.top;
		const containerBottom = containerRect.bottom;
		const margin = 140;
		let best = -1;
		for (let i = 0; i < qs.length; i++) {
			const cached = elsRef.current.get(qs[i].id);
			// 虚拟滚动卸载后的旧节点 isConnected === false，rect 全为 0 会污染问题导航高亮，须剔除并回退 DOM 查询
			const escapedId =
				typeof CSS !== "undefined" && typeof CSS.escape === "function"
					? CSS.escape(qs[i].id)
					: qs[i].id.replace(/["\\]/g, "\\$&");
			const node =
				cached && cached.isConnected ? cached : el.querySelector<HTMLElement>(`[data-msg-id="${escapedId}"]`);
			if (!node) continue;
			if (getElementVisualRect(node).top <= containerTop + margin) best = i;
			else break;
		}
		// 已滚至最底部时，若最后一条问题已在视口内（因其下方不足一屏而无法顶到 containerTop + margin），高亮最后一条
		if (best !== qs.length - 1 && el.scrollHeight - el.scrollTop - el.clientHeight <= 8) {
			const lastId = qs[qs.length - 1].id;
			const cachedLast = elsRef.current.get(lastId);
			const escapedLast =
				typeof CSS !== "undefined" && typeof CSS.escape === "function"
					? CSS.escape(lastId)
					: lastId.replace(/["\\]/g, "\\$&");
			const lastNode =
				cachedLast && cachedLast.isConnected
					? cachedLast
					: el.querySelector<HTMLElement>(`[data-msg-id="${escapedLast}"]`);
			if (lastNode) {
				const lastTop = getElementVisualRect(lastNode).top;
				if (lastTop >= containerTop && lastTop < containerBottom) {
					best = qs.length - 1;
				}
			}
		}
		if (best !== activeIdxRef.current) {
			activeIdxRef.current = best;
			setActiveIdx(best);
		}
	}, []);

	const scheduleActiveFromScroll = useCallback(() => {
		if (activeRafRef.current) return;
		activeRafRef.current = requestAnimationFrame(() => {
			activeRafRef.current = 0;
			updateActiveFromScroll();
		});
	}, [updateActiveFromScroll]);

	useEffect(() => () => cancelAnimationFrame(activeRafRef.current), []);

	useEffect(() => {
		updateActiveFromScroll();
	}, [questions, updateActiveFromScroll]);

	return { activeIdx, setActiveIdx, activeIdxRef, questionsRef, scheduleActiveFromScroll };
}

/** 问题导航 rail 高度测量（ResizeObserver），供 questionNavLayout 计算间距。 */
export function useQuestionRailHeight(railRef: RefObject<HTMLDivElement | null>, hasQuestions: boolean): number {
	const [railH, setRailH] = useState(0);
	useLayoutEffect(() => {
		const rail = railRef.current;
		if (!rail) return;
		const update = () => setRailH(rail.clientHeight);
		update();
		const observer = new ResizeObserver(update);
		observer.observe(rail);
		return () => observer.disconnect();
	}, [hasQuestions, railRef]);
	return railH;
}

interface ExportImageSyncInput {
	liveMessages: readonly UiMessage[];
	exportImage: ReturnType<typeof useExportImage>;
	expand: (id: string) => void;
	setPinned: Dispatch<SetStateAction<Set<string>>>;
}

/** 导出图片：目录同步到可导出消息集合，并把选中项自动展开/钉住。 */
export function useExportImageCatalogSync({
	liveMessages,
	exportImage,
	expand,
	setPinned,
}: ExportImageSyncInput): void {
	useLayoutEffect(() => {
		setExportMessageCatalog(
			liveMessages.filter(isExportableMessage).map((m) => ({ id: m.id, role: m.role, content: m.content })),
		);
	}, [liveMessages]);

	useEffect(() => {
		if (!exportImage.open) return;
		for (const id of exportImage.selectedIds) expand(id);
		setPinned((prev) => {
			let changed = false;
			const next = new Set(prev);
			for (const id of exportImage.selectedIds) {
				if (!next.has(id)) {
					next.add(id);
					changed = true;
				}
			}
			return changed ? next : prev;
		});
	}, [exportImage.open, exportImage.selectedIds, expand]);
}

/** Ctrl/Cmd+F 打开消息内搜索（输入框/可编辑区域内不拦截）。 */
export function useSearchShortcut(setSearchOpen: (open: boolean) => void): void {
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "f") return;
			const target = e.target as HTMLElement | null;
			if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
			e.preventDefault();
			setSearchOpen(true);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);
}

/** 为 compactionSummary 生成不依赖服务端递增序号（seq）的稳定去重键，避免 edit_message 重排 ID 后误判为新压缩卡。 */
export function compactionStableKey(m: UiMessage): string {
	const text = m.content
		.map((b) => (b && typeof b === "object" && "text" in b && typeof b.text === "string" ? b.text : ""))
		.join("\n")
		.slice(0, 120);
	const tokens = "tokensBefore" in m && typeof m.tokensBefore === "number" ? m.tokensBefore : "";
	if (m.timestamp !== undefined || text || tokens !== "") {
		return `${m.timestamp ?? ""}:${tokens}:${text}`;
	}
	return m.id;
}

/**
 * 新压缩卡首次出现检测：返回本会话内新出现的 compactionSummary 消息 id，
 * 供调用方在统一的跳转 effect 中首次自动跳转。
 * 仅在刚经历压缩（isCompacting）或压缩卡位于列表末尾时触发，避免历史重排/翻页露出旧压缩卡时误跳转。
 */
export function useFreshCompactionId({
	liveMessages,
	conversationId,
	isCompacting = false,
}: {
	liveMessages: readonly UiMessage[];
	conversationId: UiState["conversationId"];
	isCompacting?: boolean;
}): { freshCompactionId: string | null; jumpedCompactionRef: RefObject<string | null> } {
	const [freshCompactionId, setFreshCompactionId] = useState<string | null>(null);
	const compactionSeenRef = useRef<{ convId: UiState["conversationId"]; keys: Set<string> } | null>(null);
	const sawCompactingRef = useRef(false);
	const jumpedCompactionRef = useRef<string | null>(null);
	useEffect(() => {
		const cur = compactionSeenRef.current;
		if (!cur || cur.convId !== conversationId) {
			compactionSeenRef.current = {
				convId: conversationId,
				keys: new Set(liveMessages.filter((m) => m.role === "compactionSummary").map(compactionStableKey)),
			};
			sawCompactingRef.current = isCompacting;
			jumpedCompactionRef.current = null;
			setFreshCompactionId(null);
			return;
		}
		if (isCompacting) sawCompactingRef.current = true;
		for (let i = 0; i < liveMessages.length; i++) {
			const m = liveMessages[i];
			if (m.role !== "compactionSummary") continue;
			const key = compactionStableKey(m);
			if (cur.keys.has(key)) continue;
			cur.keys.add(key);
			const isTail = !liveMessages.slice(i + 1).some((later) => later.role !== "compactionSummary");
			if (sawCompactingRef.current || isTail) {
				sawCompactingRef.current = false;
				setFreshCompactionId(m.id);
				break;
			}
		}
	}, [liveMessages, conversationId, isCompacting]);
	return { freshCompactionId, jumpedCompactionRef };
}
