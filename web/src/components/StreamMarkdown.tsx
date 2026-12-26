import { memo, useEffect, useMemo, useRef, useState } from "react";
import { parseFenceOpen } from "../markdown-helpers";
import { maskIncompleteMarkdownTail, segmentStream, stepSmoothStream } from "../stream-markdown";
import { CodeBlockFoldContext, MarkdownBody, StreamingCodeBlock } from "./Markdown";

const SMOOTH_PACE_MS = 22;
const FINISHING_PACE_MS = 14;

/** 与 stream-markdown.ts 的尾行保护条件保持一致，仅用于判断是否需要走完整裁剪 */
const ATX_TAIL_RE = /^ {0,3}#{1,6}[ \t]*\r?$/;
const SETEXT_TAIL_RE = /^(\s*)([-=]+)([ \t]*\r?)$/;

/**
 * 快速路径：只用 lastIndexOf("\n") 检查最后一行是否可能触发半成品语法保护，
 * 绝大多数帧直接原样返回，避免每 22ms 对整段 activeSeg 做 split("\n") + join("\n")。
 * 命中潜在场景时仍委托 maskIncompleteMarkdownTail 保证语义完全一致。
 */
function maskIncompleteMarkdownTailFast(text: string): string {
	if (!text) return text;
	const hasTrailingNewline = text.endsWith("\n");
	const contentEnd = hasTrailingNewline ? text.length - 1 : text.length;
	if (contentEnd <= 0) return text;
	const lastNl = text.lastIndexOf("\n", contentEnd - 1);
	const lastLine = text.slice(lastNl + 1, contentEnd);
	if (ATX_TAIL_RE.test(lastLine)) return maskIncompleteMarkdownTail(text);
	if (hasTrailingNewline) return text.slice(0, -1);
	if (SETEXT_TAIL_RE.test(lastLine) && lastNl >= 0) {
		const prevStart = text.lastIndexOf("\n", lastNl - 1) + 1;
		if (text.slice(prevStart, lastNl).trim() !== "") return maskIncompleteMarkdownTail(text);
	}
	if (lastLine.includes("](")) return maskIncompleteMarkdownTail(text);
	return text;
}

const isDocumentHidden = () => typeof document !== "undefined" && document.hidden;

/**
 * 平滑输出的跨挂载交接：流式尾部消息在落盘瞬间会从 stream-* 换成持久 id，
 * React 视作新节点而重挂载，hook 内的 displayedLen 会丢失。
 * 新实例从上一实例已显示的字符数续接，避免一帧补全全文导致正文整块上跳。
 */
type SmoothHandoff = { text: string; shown: number; at: number; scope: string };
const MAX_HANDOFF_SLOTS = 8;
let smoothHandoffPool: SmoothHandoff[] = [];
const HANDOFF_TTL_MS = 2000;

function pruneHandoffPool(now: number): void {
	if (smoothHandoffPool.length === 0) return;
	smoothHandoffPool = smoothHandoffPool.filter((h) => now - h.at < HANDOFF_TTL_MS && h.shown > 0);
}

function sameStreamPrefix(a: string, b: string): boolean {
	const probeLen = Math.min(a.length, b.length, 24);
	return probeLen > 0 && a.slice(0, probeLen) === b.slice(0, probeLen);
}

function recordHandoff(text: string, shown: number, scope = ""): void {
	if (shown <= 0 || !text) return;
	const now = Date.now();
	pruneHandoffPool(now);
	const entry: SmoothHandoff = { text, shown, at: now, scope };
	const idx = smoothHandoffPool.findIndex((h) => h.scope === scope && sameStreamPrefix(h.text, text));
	if (idx >= 0) {
		smoothHandoffPool[idx] = entry;
	} else {
		smoothHandoffPool.push(entry);
		if (smoothHandoffPool.length > MAX_HANDOFF_SLOTS) {
			smoothHandoffPool.splice(0, smoothHandoffPool.length - MAX_HANDOFF_SLOTS);
		}
	}
}

function clearMatchingHandoff(text: string, scope = ""): void {
	if (smoothHandoffPool.length === 0 || !text) return;
	smoothHandoffPool = smoothHandoffPool.filter((h) => !(h.scope === scope && sameStreamPrefix(h.text, text)));
}

function findMatchingHandoff(text: string, scope = ""): { idx: number; shown: number } {
	const now = Date.now();
	pruneHandoffPool(now);
	let bestIdx = -1;
	let bestShown = -1;
	for (let i = 0; i < smoothHandoffPool.length; i++) {
		const h = smoothHandoffPool[i];
		if (h.scope !== scope) continue;
		const shown = Math.min(h.shown, text.length);
		if (shown <= 0 || text.length <= shown) continue;
		const probeLen = Math.min(shown, 24);
		if (!text.startsWith(h.text.slice(0, probeLen))) continue;
		if (shown > bestShown) {
			bestIdx = i;
			bestShown = shown;
		}
	}
	return { idx: bestIdx, shown: bestShown };
}

/**
 * 计算可续接的显示长度：只要开头一段公共前缀能确认是同一条消息，就按已显示长度续接。
 * 实测流式累加文本与落盘文本可能在中途出现差异（例如流式多出一段重复分片），
 * 此时若按差异点截断会让文字变少；按已显示长度续接可保证视觉高度连续。
 * 无可续接时返回 -1。
 */
function handoffLen(text: string, scope = ""): number {
	return findMatchingHandoff(text, scope).shown;
}

function hasHandoff(text: string, scope = ""): boolean {
	return handoffLen(text, scope) > 0;
}

/** 当前文本是否存在可续接的平滑进度（供消息组件决定是否继续用 StreamMarkdown 渲染） */
export function hasSmoothHandoff(text: string | null | undefined, scope = ""): boolean {
	return !!text && hasHandoff(text, scope);
}

function takeSmoothHandoff(text: string, active: boolean, scope = ""): { len: number; resumed: boolean } {
	if (active) return { len: -1, resumed: false };
	const { idx, shown } = findMatchingHandoff(text, scope);
	if (idx >= 0 && shown > 0) {
		// 消费后立即移除该槽，避免切会话或同前缀块在 TTL 内二次误命中，同时不影响其他并发流式块
		smoothHandoffPool.splice(idx, 1);
		return { len: shown, resumed: true };
	}
	return { len: -1, resumed: false };
}

export function useSmoothStreamText(
	text: string,
	active = true,
	finishing = false,
	onSettled?: () => void,
	handoffScope = "",
): string {
	const [initial] = useState(() => {
		const handoff = takeSmoothHandoff(text, active, handoffScope);
		if (handoff.resumed) return handoff;
		return {
			len: !active || isDocumentHidden() || text.length > 1500 ? text.length : 0,
			resumed: false,
		};
	});
	const resumedRef = useRef(initial.resumed);
	// 流式落盘瞬间 active 会先变 false（streamingMessage 被清空），但积压的平滑 backlog 尚未排空。
	// 此时 finishing（或跨挂载续接）仍应继续逐帧追赶；否则一帧补全全文会让整块正文突然增高、视口上跳。
	const animating = active || finishing || resumedRef.current;
	const [displayedLen, setDisplayedLen] = useState<number>(initial.len);
	const targetRef = useRef(text);
	targetRef.current = text;
	const lenRef = useRef(displayedLen);
	lenRef.current = displayedLen;
	const activeRef = useRef(active);
	activeRef.current = active;
	const finishingRef = useRef(finishing);
	finishingRef.current = finishing;
	const onSettledRef = useRef(onSettled);
	onSettledRef.current = onSettled;
	const scopeRef = useRef(handoffScope);
	scopeRef.current = handoffScope;
	const rafIdRef = useRef(0);
	const lastTickTimeRef = useRef(0);

	useEffect(() => {
		if (typeof document === "undefined") return;
		const handleVisibility = () => {
			if (rafIdRef.current) {
				cancelAnimationFrame(rafIdRef.current);
				rafIdRef.current = 0;
			}
			resumedRef.current = false;
			lenRef.current = targetRef.current.length;
			setDisplayedLen(targetRef.current.length);
			if (finishingRef.current || !activeRef.current) {
				onSettledRef.current?.();
			}
		};
		document.addEventListener("visibilitychange", handleVisibility);
		return () => document.removeEventListener("visibilitychange", handleVisibility);
	}, []);

	useEffect(() => {
		if (!animating) {
			if (rafIdRef.current) {
				cancelAnimationFrame(rafIdRef.current);
				rafIdRef.current = 0;
			}
			if (lenRef.current !== text.length) {
				lenRef.current = text.length;
				setDisplayedLen(text.length);
			}
			return;
		}
		if (isDocumentHidden()) {
			if (rafIdRef.current) {
				cancelAnimationFrame(rafIdRef.current);
				rafIdRef.current = 0;
			}
			if (lenRef.current !== text.length) {
				lenRef.current = text.length;
				setDisplayedLen(text.length);
			}
			if (finishing || lenRef.current >= text.length) {
				onSettledRef.current?.();
			}
			return;
		}
		if (text.length < lenRef.current) {
			if (rafIdRef.current) {
				cancelAnimationFrame(rafIdRef.current);
				rafIdRef.current = 0;
			}
			lenRef.current = text.length;
			setDisplayedLen(text.length);
			onSettledRef.current?.();
			return;
		}
		if (lenRef.current >= text.length) {
			if (!rafIdRef.current) {
				onSettledRef.current?.();
			}
			return;
		}

		if (active && lenRef.current > 0 && lenRef.current < text.length) {
			// 在下一帧 rAF 尚未触发前先登记交接进度，防止活跃流式收到新文本后立即落盘重挂载时丢进度
			recordHandoff(text, lenRef.current, scopeRef.current);
		}
		if (rafIdRef.current) return;

		const tick = (now: number) => {
			rafIdRef.current = 0;
			if (!activeRef.current && !finishingRef.current && !resumedRef.current) return;
			const isFinishing = finishingRef.current || resumedRef.current;
			const paceMs = isFinishing ? FINISHING_PACE_MS : SMOOTH_PACE_MS;
			const elapsed = lastTickTimeRef.current > 0 ? now - lastTickTimeRef.current : paceMs;
			if (lastTickTimeRef.current > 0 && elapsed < paceMs) {
				rafIdRef.current = requestAnimationFrame(tick);
				return;
			}
			lastTickTimeRef.current = now;
			const target = targetRef.current;
			// 掉帧或低刷屏时按实际流逝时间补齐节拍数（上限 3 拍），避免输出忽快忽慢或单帧暴涨
			const ticks = Math.min(3, Math.max(1, Math.floor(elapsed / paceMs)));
			let next = lenRef.current;
			for (let i = 0; i < ticks && next < target.length; i++) {
				const stepped = stepSmoothStream(target, next, isFinishing);
				if (stepped === next) break;
				next = stepped;
			}
			if (next !== lenRef.current) {
				lenRef.current = next;
				setDisplayedLen(next);
			}
			if (next < targetRef.current.length) {
				// 仅在仍有未排空积压时登记进度：若本实例被重挂载，新实例可从同一位置续接
				recordHandoff(target, next, scopeRef.current);
				rafIdRef.current = requestAnimationFrame(tick);
			} else {
				clearMatchingHandoff(target, scopeRef.current);
				resumedRef.current = false;
				onSettledRef.current?.();
			}
		};
		rafIdRef.current = requestAnimationFrame(tick);
	}, [text, active, finishing]);

	useEffect(() => {
		return () => {
			if (rafIdRef.current) {
				cancelAnimationFrame(rafIdRef.current);
				rafIdRef.current = 0;
			}
		};
	}, []);

	if (!animating || displayedLen >= text.length) return text;
	return text.slice(0, displayedLen);
}

const LONG_TAIL_THRESHOLD = 600;
const LONG_TAIL_INTERVAL_MS = 32;

const Segment = memo(function Segment({ text, active, inFence }: { text: string; active: boolean; inFence: boolean }) {
	const isLong = active && text.length >= LONG_TAIL_THRESHOLD;
	const [rendered, setRendered] = useState(text);
	const [prevLong, setPrevLong] = useState(isLong);
	const [fenceCollapsed, setFenceCollapsed] = useState(false);
	const lastRef = useRef(0);
	const wasLongRef = useRef(isLong);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const foldCtx = useMemo(() => ({ collapsed: fenceCollapsed, setCollapsed: setFenceCollapsed }), [fenceCollapsed]);

	// 短文本首次跨过长尾阈值时同步追平 rendered，避免当帧回退到挂载时的旧短文本造成塌陷闪烁
	if (isLong !== prevLong) {
		setPrevLong(isLong);
		if (isLong) {
			setRendered(text);
		}
	}

	useEffect(() => {
		if (!isLong) {
			wasLongRef.current = false;
			return;
		}
		// 首次进入长尾态已在渲染期同步追平 rendered，此处仅更新时间戳，避免渲染期写 ref
		if (!wasLongRef.current) {
			wasLongRef.current = true;
			lastRef.current = Date.now();
			return;
		}
		const elapsed = Date.now() - lastRef.current;
		const flush = () => {
			lastRef.current = Date.now();
			setRendered(text);
		};
		if (elapsed >= LONG_TAIL_INTERVAL_MS) {
			flush();
			return;
		}
		timerRef.current = setTimeout(flush, LONG_TAIL_INTERVAL_MS - elapsed);
		return () => {
			if (timerRef.current) clearTimeout(timerRef.current);
		};
	}, [text, isLong]);

	const displayText = isLong ? rendered : text;
	const newline = displayText.indexOf("\n");
	const firstLine = newline >= 0 ? displayText.slice(0, newline) : displayText;
	// 仅当活动段首行本身就是开围栏时才交由 StreamingCodeBlock（会剥离首行）；
	// 若前面紧跟正文或列表项（如 `看这个：\n```py`），交由 MarkdownBody 渲染，避免吞掉正文或把围栏行当代码。
	const useStreamingFence = active && inFence && parseFenceOpen(firstLine) !== null;
	const content = useStreamingFence ? <StreamingCodeBlock text={displayText} /> : <MarkdownBody text={displayText} />;
	return <CodeBlockFoldContext.Provider value={foldCtx}>{content}</CodeBlockFoldContext.Provider>;
});

export const StreamMarkdown = memo(function StreamMarkdown({
	text,
	active = true,
	finishing = false,
	onSettled,
	handoffScope = "",
}: {
	text: string;
	active?: boolean;
	finishing?: boolean;
	onSettled?: () => void;
	handoffScope?: string;
}) {
	const smoothed = useSmoothStreamText(text, active, finishing, onSettled, handoffScope);
	// 平滑输出在 active=false 时自行定格全文；finishing 期间继续逐帧排空 backlog，不再一帧补全
	const resolved = smoothed;
	const { frozen, active: activeSeg, inFence } = useMemo(() => segmentStream(resolved), [resolved]);
	// 代码围栏内是纯文本，不能做 Markdown 尾段保护（否则会吞掉代码里的 # 或 -）。
	// 活跃流式、收尾排空以及仅靠 handoff 续接（resolved 尚未追平全文）期间都要保护。
	const animating = active || finishing || resolved.length < text.length;
	const activeText = useMemo(
		() => (inFence ? activeSeg : animating ? maskIncompleteMarkdownTailFast(activeSeg) : activeSeg),
		[activeSeg, inFence, animating],
	);
	const segments = activeText.length > 0 || activeSeg.length > 0 ? [...frozen, activeText] : frozen;
	return (
		<div className="md">
			{segments.map((seg, i) => (
				<Segment key={i} text={seg} active={i === frozen.length} inFence={i === frozen.length && inFence} />
			))}
		</div>
	);
});
