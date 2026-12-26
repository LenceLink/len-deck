import { memo, useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { FiCheck, FiCheckCircle, FiClock, FiCopy, FiCpu } from "react-icons/fi";
import { useI18n, useT } from "../i18n";
import { useFlowStreamMode } from "../flow-mode";
import { useCopyFeedback } from "../use-copy-feedback";
import { ApiError, requestJson } from "../api-client";
import { MAX_QUICK_ASK_PROMPT_LENGTH, translateSelectionPrompt } from "../quick-ask";
import { parseFreeTranslateMode } from "../../../shared/quick-ask-translate";
import type { UiSettingsState } from "../types";
import {
	getToolInspectorState,
	isFlowMode,
	openToolInspector,
	retargetToolInspector,
	updateToolInspectorLive,
	type ToolInspectorState,
} from "../tool-inspector-state";
import { CollapsibleHead } from "./CollapsibleHead";
import { noteUserLayoutChange } from "./scroll-viewport-controller";
import { HalfRingSpinner } from "./HalfRingSpinner";
import { useSmoothStreamText } from "./StreamMarkdown";
import { formatDuration, formatTimeFull, resolveThinkingTimeRange } from "../tool-time";

const MAX_PREVIEW_LEN = 300;
const THINKING_TRANS_CACHE_MAX = 200;

/** 思考块译文内存缓存与并发去重表（按模型+思考级别+完整提示词缓存，避免重复翻译请求） */
const thinkTransCache = new Map<string, string>();

interface PendingTranslation {
	promise: Promise<string>;
	controller: AbortController;
	waiters: number;
}

/** 同一缓存键共享一次底层请求；仅当所有等待者都取消时才中止网络请求 */
const thinkTransPending = new Map<string, PendingTranslation>();

function createAbortError(): Error {
	const err = new Error("Aborted");
	err.name = "AbortError";
	return err;
}

/** 调用翻译接口（free/* 走免费机翻接口 /api/translate/free，其余走统一随手问接口 /api/quick-ask） */
async function translateThinking(
	prompt: string,
	rawSource: string,
	targetLang: string | undefined,
	translateModel?: string | null,
	fallbackModel?: string | null,
	thinkingLevel?: UiSettingsState["quickAskTranslateThinking"],
	signal?: AbortSignal,
): Promise<string> {
	if (signal?.aborted) throw createAbortError();
	const freeMode = parseFreeTranslateMode(translateModel);
	const effModel = translateModel ?? "";
	const effFallback = fallbackModel ?? "";
	// 缓存键：free/* 按模式+目标语言+纯原文隔离；AI 模式按模型+思考级别+完整提示词隔离，绝不串缓存。
	const key = freeMode
		? `free:${freeMode}\0${targetLang ?? "auto"}\0${rawSource}`
		: `${effModel || effFallback}\0${thinkingLevel ?? ""}\0${prompt}`;
	const cached = thinkTransCache.get(key);
	if (cached) {
		// LRU：命中后移到队尾，避免常用条目被 FIFO 提前淘汰。
		thinkTransCache.delete(key);
		thinkTransCache.set(key, cached);
		return cached;
	}
	let entry = thinkTransPending.get(key);
	if (!entry) {
		const validFallback = /^[^/\s]+\/.+$/.test(effFallback) ? effFallback : "";
		const controller = new AbortController();
		let created!: PendingTranslation;
		const promise = (async () => {
			const data = freeMode
				? await requestJson<{ text?: unknown }>("/api/translate/free", {
						body: {
							text: rawSource,
							targetLang: targetLang ?? "auto",
							mode: freeMode,
						},
						signal: controller.signal,
					})
				: await requestJson<{ text?: unknown }>("/api/quick-ask", {
						body: {
							messages: [{ role: "user", content: prompt }],
							action: "translate",
							...(validFallback ? { fallbackModel: validFallback } : {}),
						},
						signal: controller.signal,
					});
			if (typeof data.text !== "string" || !data.text.trim()) {
				throw new Error("Model returned no answer");
			}
			const translated = data.text.trim();
			if (thinkTransCache.size >= THINKING_TRANS_CACHE_MAX) {
				const firstKey = thinkTransCache.keys().next().value;
				if (firstKey !== undefined) thinkTransCache.delete(firstKey);
			}
			thinkTransCache.set(key, translated);
			return translated;
		})().finally(() => {
			if (thinkTransPending.get(key) === created) thinkTransPending.delete(key);
		});
		created = { promise, controller, waiters: 0 };
		entry = created;
		thinkTransPending.set(key, created);
	}
	entry.waiters += 1;
	const pendingEntry = entry;
	return new Promise<string>((resolve, reject) => {
		let settled = false;
		const cleanup = () => {
			signal?.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			pendingEntry.waiters -= 1;
			// 没有其他调用者还在等待时，才真正中止底层网络请求。
			if (pendingEntry.waiters <= 0 && thinkTransPending.get(key) === pendingEntry) {
				thinkTransPending.delete(key);
				pendingEntry.controller.abort();
			}
			reject(createAbortError());
		};
		if (signal) {
			if (signal.aborted) {
				onAbort();
				return;
			}
			signal.addEventListener("abort", onAbort, { once: true });
		}
		pendingEntry.promise.then(
			(value) => {
				if (settled) return;
				settled = true;
				cleanup();
				pendingEntry.waiters -= 1;
				resolve(value);
			},
			(err) => {
				if (settled) return;
				settled = true;
				cleanup();
				pendingEntry.waiters -= 1;
				reject(err);
			},
		);
	});
}

// Header words the model writes itself; matched against reply content, never rendered, so they stay
// verbatim in every UI language (data).
function stripLeadingGenericHeader(thinking: string): string {
	const lines = thinking.split("\n");
	let startIdx = 0;
	while (startIdx < lines.length) {
		const line = lines[startIdx].trim();
		if (!line) {
			startIdx++;
			continue;
		}
		const stripped = line.replace(/^[#*>\s]+/, "").toLowerCase();
		if (
			stripped === "thinking" ||
			stripped === "thinking:" ||
			stripped === "thinking process" ||
			stripped === "thinking process:" ||
			stripped === "思考" ||
			stripped === "思考过程" ||
			stripped === "思考过程：" ||
			stripped === "思路" ||
			stripped === "思路："
		) {
			startIdx++;
			continue;
		}
		break;
	}
	return lines.slice(startIdx).join("\n");
}

export function stripThinkingMarkers(text: string): string {
	if (!text || !text.includes("[[")) return text;
	return text
		.replace(/\[\[(?:conv|todo|action|suggest|notify|goal):[\s\S]*?\]\]/gu, "")
		.replace(/\[\[(?:conv|todo|action|suggest|notify|goal):[^\]]*$/u, "");
}

export function formatThinkingBody(thinking: string): string {
	const cleaned = stripThinkingMarkers(thinking);
	const normalized = cleaned.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n");
	const body = stripLeadingGenericHeader(normalized).trim();
	const source = body || normalized.trim();
	if (!source) return "";
	return source.replace(/\n{3,}/g, "\n\n");
}

export function flattenThinkingText(thinking: string): string {
	const cleaned = stripThinkingMarkers(thinking);
	const body = stripLeadingGenericHeader(cleaned).trim();
	const source = body || cleaned.trim();
	if (!source) return "";
	return source
		.split(/\n+/)
		.map((l) => l.trim())
		.filter(Boolean)
		.join(" ");
}

export function thinkingPreview(thinking: string, streaming?: boolean): string {
	const flat = flattenThinkingText(thinking);
	if (!flat) return "";
	return streaming ? flat.slice(-MAX_PREVIEW_LEN) : flat.slice(0, MAX_PREVIEW_LEN);
}

interface ThinkingBlockProps {
	thinking: string;
	streaming?: boolean;
	wrap?: boolean;
	forceOpen?: boolean;
	startTimestamp?: number;
	endTimestamp?: number;
	durationMs?: number;
	thinkingId?: string;
	translateEnabled?: boolean;
	thinkingTranslateModel?: string | null;
	thinkingTranslatePrompt?: string;
	thinkingTranslateTarget?: UiSettingsState["quickAskTranslateTarget"];
	thinkingTranslateStyle?: UiSettingsState["quickAskTranslateStyle"];
	thinkingTranslateThinking?: UiSettingsState["quickAskTranslateThinking"];
	fallbackModel?: string | null;
}

export const ThinkingBlock = memo(function ThinkingBlock({
	thinking,
	streaming,
	wrap = true,
	forceOpen = false,
	startTimestamp,
	endTimestamp,
	durationMs: durationMsProp,
	thinkingId,
	translateEnabled = true,
	thinkingTranslateModel,
	thinkingTranslatePrompt,
	thinkingTranslateTarget,
	thinkingTranslateStyle,
	thinkingTranslateThinking,
	fallbackModel,
}: ThinkingBlockProps) {
	const t = useT();
	const { locale } = useI18n();
	const [open, setOpen] = useState<boolean | null>(null);
	const expanded = open ?? wrap;
	const shown = expanded || forceOpen;

	const [showZh, setShowZh] = useState(false);
	const [zhText, setZhText] = useState<string | null>(null);
	const [trBusy, setTrBusy] = useState(false);
	const [trErr, setTrErr] = useState<string | null>(null);
	// 翻译设置签名：模板、目标语言、风格、模型、回落模型或思考级别变化时，旧译文失效以便按新设置重译。
	const translationSignature = [
		thinkingTranslateModel ?? "",
		fallbackModel ?? "",
		thinkingTranslateThinking ?? "",
		locale,
		thinkingTranslatePrompt ?? "",
		thinkingTranslateTarget ?? "auto",
		thinkingTranslateStyle ?? "natural",
	].join("\0");
	const lastRawRef = useRef(thinking);
	const lastSigRef = useRef(translationSignature);
	const translateSeqRef = useRef(0);
	const translateAbortRef = useRef<AbortController | null>(null);
	useEffect(() => {
		if (lastRawRef.current !== thinking || lastSigRef.current !== translationSignature) {
			lastRawRef.current = thinking;
			lastSigRef.current = translationSignature;
			// 使旧翻译请求的回调失效，中止仍在进行的请求，并清掉旧内容/旧设置的译文与忙碌态。
			translateSeqRef.current += 1;
			translateAbortRef.current?.abort();
			translateAbortRef.current = null;
			setShowZh(false);
			setZhText(null);
			setTrErr(null);
			setTrBusy(false);
		}
	}, [thinking, translationSignature]);
	useEffect(() => {
		return () => {
			translateAbortRef.current?.abort();
			translateAbortRef.current = null;
		};
	}, []);

	const live = !!streaming;
	const liveRef = useRef(live);
	liveRef.current = live;
	const isHidden = () => typeof document !== "undefined" && document.hidden;
	const [draining, setDraining] = useState(() => live && !isHidden());
	useEffect(() => {
		if (live && !isHidden()) setDraining(true);
		else if (!live && isHidden()) setDraining(false);
	}, [live]);
	useEffect(() => {
		if (typeof document === "undefined") return;
		const onVis = () => {
			if (!liveRef.current) setDraining(false);
		};
		document.addEventListener("visibilitychange", onVis);
		return () => document.removeEventListener("visibilitychange", onVis);
	}, []);
	const handleStreamSettled = useCallback(() => {
		if (!liveRef.current) setDraining(false);
	}, []);
	const activeStream = live || draining;

	const activeThinking = !activeStream && showZh && zhText ? zhText : thinking;
	const displayedThinking = useSmoothStreamText(
		activeThinking,
		activeStream,
		!live && draining,
		handleStreamSettled,
		"thinking",
	);
	const bodyText = formatThinkingBody(displayedThinking);
	const preview = thinkingPreview(displayedThinking, activeStream);
	const bodyRef = useRef<HTMLDivElement>(null);
	const scrollTrackRef = useRef<HTMLDivElement>(null);
	const scrollThumbRef = useRef<HTMLDivElement>(null);
	const scrollDragRef = useRef<{ startY: number; startTop: number; maxTop: number } | null>(null);
	// 流式思考期间默认跟随底部；用户主动上翻后暂停自动吸底，回到底部再恢复。
	const thinkStickRef = useRef(true);

	// 同步自定义常驻滚动条：仅当正文超出限高时显示（移动端原生滚动条会被系统自动隐藏，故自行绘制）。
	const syncScrollbar = useCallback(() => {
		const el = bodyRef.current;
		const track = scrollTrackRef.current;
		const thumb = scrollThumbRef.current;
		if (!el || !track || !thumb) return;
		const max = el.scrollHeight - el.clientHeight;
		const overflow = max > 1;
		const visible = overflow ? "1" : "0";
		if (track.dataset.visible !== visible) track.dataset.visible = visible;
		if (!overflow) return;
		const trackH = track.clientHeight;
		if (trackH <= 0) return;
		const thumbH = Math.min(trackH, Math.max(22, (trackH * el.clientHeight) / el.scrollHeight));
		const maxTop = trackH - thumbH;
		const top = max > 0 ? (el.scrollTop / max) * maxTop : 0;
		thumb.style.height = `${Math.round(thumbH)}px`;
		thumb.style.transform = `translateY(${Math.round(top)}px)`;
	}, []);

	useEffect(() => {
		if (!shown) return;
		const el = bodyRef.current;
		if (!el) return;
		if (activeStream) {
			if (thinkStickRef.current) el.scrollTop = el.scrollHeight;
		} else {
			thinkStickRef.current = true;
		}
		syncScrollbar();
	}, [activeStream, bodyText, trErr, shown, syncScrollbar]);

	// 容器尺寸变化（旋转屏幕/分栏/字体缩放）时重算滑块高度与位置。
	useEffect(() => {
		if (!shown) return;
		const el = bodyRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => syncScrollbar());
		ro.observe(el);
		return () => ro.disconnect();
	}, [shown, syncScrollbar]);

	const handleBodyScroll = useCallback(() => {
		const el = bodyRef.current;
		if (el && activeStream) {
			thinkStickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
		}
		syncScrollbar();
	}, [activeStream, syncScrollbar]);

	const handleThumbPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
		const el = bodyRef.current;
		const track = scrollTrackRef.current;
		const thumb = scrollThumbRef.current;
		if (!el || !track || !thumb) return;
		e.preventDefault();
		e.stopPropagation();
		scrollDragRef.current = {
			startY: e.clientY,
			startTop: el.scrollTop,
			maxTop: Math.max(1, track.clientHeight - thumb.clientHeight),
		};
		e.currentTarget.setPointerCapture(e.pointerId);
		e.currentTarget.classList.add("is-dragging");
	}, []);

	const handleThumbPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
		const drag = scrollDragRef.current;
		const el = bodyRef.current;
		if (!drag || !el) return;
		e.preventDefault();
		const maxScroll = el.scrollHeight - el.clientHeight;
		const next = drag.startTop + ((e.clientY - drag.startY) / drag.maxTop) * maxScroll;
		el.scrollTop = Math.max(0, Math.min(maxScroll, next));
	}, []);

	const handleThumbPointerEnd = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
		if (!scrollDragRef.current) return;
		scrollDragRef.current = null;
		e.currentTarget.classList.remove("is-dragging");
		if (e.currentTarget.hasPointerCapture(e.pointerId)) {
			e.currentTarget.releasePointerCapture(e.pointerId);
		}
	}, []);
	const { copied, copy } = useCopyFeedback({ duration: 1200 });
	const copyThinking = () => {
		void copy(activeThinking);
	};

	const handleTranslate = async (e: React.MouseEvent) => {
		e.stopPropagation();
		if (trBusy) return;
		if (!shown) setOpen(true);
		if (zhText) {
			setShowZh((v) => !v);
			setTrErr(null);
			return;
		}
		const seq = ++translateSeqRef.current;
		translateAbortRef.current?.abort();
		const controller = new AbortController();
		translateAbortRef.current = controller;
		setTrBusy(true);
		setTrErr(null);
		try {
			// 发送清洗后的思考正文（去掉 [[conv:...]] 等内部标记与通用标题头），
			// 再套用与划词翻译相同的模板与目标语言设置。
			const source = formatThinkingBody(thinking) || thinking.trim();
			const prompt = translateSelectionPrompt(
				{
					quickAskTranslatePrompt: thinkingTranslatePrompt ?? "",
					quickAskTranslateTarget: thinkingTranslateTarget ?? "auto",
					quickAskTranslateStyle: thinkingTranslateStyle ?? "natural",
				},
				source,
				locale,
			);
			// 免费机翻的 "auto" 与 AI 通道一致，按界面语言解析为实际目标语言后再请求并计入缓存键。
			const effectiveTarget =
				!thinkingTranslateTarget || thinkingTranslateTarget === "auto" ? locale : thinkingTranslateTarget;
			const translated = await translateThinking(
				prompt,
				source,
				effectiveTarget,
				thinkingTranslateModel,
				fallbackModel,
				thinkingTranslateThinking,
				controller.signal,
			);
			if (translateSeqRef.current === seq && lastRawRef.current === thinking && !controller.signal.aborted) {
				setZhText(translated);
				setShowZh(true);
			}
		} catch (err) {
			if (controller.signal.aborted) return;
			if (translateSeqRef.current === seq && lastRawRef.current === thinking) {
				const message = err instanceof Error ? err.message : String(err);
				setTrErr(
					err instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(message)
						? t("quickAskNetworkError")
						: (err instanceof ApiError && err.status === 403) || /translation is disabled/i.test(message)
							? t("quickAskTranslateDisabled")
							: (err instanceof ApiError && err.status === 413) || /too long/i.test(message)
								? t("quickAskPromptTooLong", {
										max: parseFreeTranslateMode(thinkingTranslateModel) ? 65_536 : MAX_QUICK_ASK_PROMPT_LENGTH,
									})
								: message === "Model returned no answer"
									? t("quickAskEmptyAnswer")
									: message,
				);
			}
		} finally {
			if (translateAbortRef.current === controller) translateAbortRef.current = null;
			if (!controller.signal.aborted && translateSeqRef.current === seq) setTrBusy(false);
		}
	};

	const headTitle = shown ? t("collapseMsg") : preview ? `${t("expandMsg")} · ${preview}` : t("expandMsg");

	const rootRef = useRef<HTMLDivElement>(null);
	const flowStreamMode = useFlowStreamMode();
	const isFlow = flowStreamMode || isFlowMode(rootRef.current);

	const timeRange = resolveThinkingTimeRange(
		startTimestamp,
		durationMsProp ??
			(endTimestamp !== undefined && startTimestamp !== undefined ? endTimestamp - startTimestamp : undefined),
	);
	const displayDuration = timeRange.durationMs !== undefined ? formatDuration(timeRange.durationMs) : "";
	// 流式思考：用本地 tick 显示已用时长（开始时间来自父消息 timestamp）
	const [nowTick, setNowTick] = useState(() => Date.now());
	useEffect(() => {
		if (!activeStream || timeRange.start === undefined) return;
		const id = window.setInterval(() => setNowTick(Date.now()), 1000);
		return () => window.clearInterval(id);
	}, [activeStream, timeRange.start]);
	const liveElapsed =
		activeStream && timeRange.start !== undefined ? Math.max(0, nowTick - timeRange.start) : undefined;

	const settledStatus = displayDuration ? `${t("done")} (${displayDuration})` : t("done");
	const livePatch: Partial<ToolInspectorState> = {
		status: activeStream ? t("thinkingNow") : settledStatus,
		statusClass: activeStream ? "run" : "ok",
		duration: displayDuration,
		durationMs: timeRange.durationMs,
		startTimestamp: timeRange.start,
		endTimestamp: timeRange.end,
		output: bodyText || thinking,
		thinking: displayedThinking || thinking,
		streaming: activeStream,
	};
	const livePatchRef = useRef(livePatch);
	livePatchRef.current = livePatch;
	const settledStatusRef = useRef(settledStatus);
	settledStatusRef.current = settledStatus;
	const rawThinkingRef = useRef(thinking);
	rawThinkingRef.current = thinking;
	// 本实例用过的 thinkingId：流式消息落地成持久消息时 message.id 会换壳
	const thinkingIdsRef = useRef<Set<string>>(new Set<string>());
	if (thinkingId) thinkingIdsRef.current.add(thinkingId);

	const handleOpenInspector = () => {
		openToolInspector({
			isThinking: true,
			title: t("toolInspectorThinkingTitle"),
			...livePatch,
			toolCallId: thinkingId,
		});
	};

	// 思考弹窗打开后跟随流式增量。只接管属于自己这条思考的弹窗：
	// 1) id 相同；2) 同一实例自己换过壳的旧 id；3) 同一条思考的续写（弹窗内容是自己内容的前缀）。
	useEffect(() => {
		if (!thinkingId) return;
		const cur = getToolInspectorState();
		if (!cur || !cur.isThinking) return;
		const popupId = cur.toolCallId;
		if (!popupId) return;
		if (popupId !== thinkingId) {
			const shown = formatThinkingBody(cur.thinking || cur.output || "");
			const mine = formatThinkingBody(thinking) || bodyText;
			const continues = !!shown && mine.startsWith(shown);
			if (!thinkingIdsRef.current.has(popupId) && !continues) return;
			retargetToolInspector(popupId, thinkingId);
		}
		updateToolInspectorLive(thinkingId, livePatchRef.current, "thinking");
	}, [
		thinkingId,
		displayedThinking,
		bodyText,
		thinking,
		activeStream,
		displayDuration,
		timeRange.start,
		timeRange.end,
		timeRange.durationMs,
		t,
	]);

	// 折叠 / 虚拟化 / 换壳把本实例卸载时，别让弹窗永远停在「思考中」
	useEffect(() => {
		return () => {
			const cur = getToolInspectorState();
			if (!cur || !cur.isThinking || !cur.streaming) return;
			const popupId = cur.toolCallId;
			if (!popupId || !thinkingIdsRef.current.has(popupId)) return;
			const settledText = formatThinkingBody(rawThinkingRef.current);
			updateToolInspectorLive(
				popupId,
				{
					...livePatchRef.current,
					thinking: rawThinkingRef.current || livePatchRef.current.thinking,
					output: settledText || livePatchRef.current.output,
					status: settledStatusRef.current,
					statusClass: "ok",
					streaming: false,
				},
				"thinking",
			);
		};
	}, []);

	const handleToggle = () => {
		if (isFlowMode(rootRef.current)) {
			handleOpenInspector();
			return;
		}
		// 展开/收起是用户显式改布局：原地长高/变短，不参与自由浏览阅读锚点补偿
		noteUserLayoutChange();
		setOpen(!expanded);
	};

	if (isFlow) {
		return (
			<div
				ref={rootRef}
				className={`thinking ${activeStream ? "live run" : "ok"}`}
				data-thinking={thinking}
				onClick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					handleOpenInspector();
				}}
				onKeyDown={(e) => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						handleOpenInspector();
					}
				}}
				role="button"
				tabIndex={0}
				title={t("toolInspectorThinkingTitle")}
			>
				<div className="thinking-head chead">
					<span className="thinking-icon chead-icon">
						<FiCpu />
					</span>
					<span className="thinking-name chead-title">{t("thinking")}</span>
					<span
						className="thinking-status toolcall-status"
						title={activeStream ? t("thinkingNow") : t("done")}
						aria-label={activeStream ? t("thinkingNow") : t("done")}
					>
						{activeStream ? <HalfRingSpinner className="spin" /> : <FiCheck />}
					</span>
				</div>
			</div>
		);
	}

	return (
		<div
			ref={rootRef}
			className={`thinking ${shown ? "open" : ""} ${activeStream ? "live" : ""} ${activeStream ? "run" : "ok"}`}
			data-thinking={thinking}
			onClick={(e) => {
				if (!isFlowMode(rootRef.current)) return;
				const target = e.target as HTMLElement | null;
				if (target?.closest(".chead-copy, .toolcall-copy, .thinking-copy, .thinking-tr-btn, a")) {
					return;
				}
				e.preventDefault();
				e.stopPropagation();
				handleOpenInspector();
			}}
		>
			<CollapsibleHead
				open={!isFlow && shown}
				headClassName={`thinking-head${activeStream ? " thinking-live" : ""}`}
				toggleClassName="thinking-toggle"
				titleText={headTitle}
				onToggle={handleToggle}
				icon={<FiCpu />}
				iconClassName="thinking-icon"
				titleClassName="thinking-label"
				after={
					<>
						<span
							className="thinking-status toolcall-status"
							title={activeStream ? t("thinkingNow") : t("done")}
							aria-label={activeStream ? t("thinkingNow") : t("done")}
						>
							{activeStream ? <HalfRingSpinner className="spin" /> : <FiCheck />}
						</span>
						{translateEnabled && !activeStream && thinking.trim().length > 0 && (
							<button
								type="button"
								disabled={trBusy}
								className={`thinking-tr-btn${showZh && zhText ? " is-active" : ""}`}
								title={showZh && zhText ? t("thinkingBackToOriginal") : t("thinkingTranslateToZh")}
								onClick={handleTranslate}
							>
								{trBusy
									? t("thinkingTranslatingLabel")
									: showZh && zhText
										? t("thinkingOriginalLabel")
										: t("thinkingTranslatedLabel")}
							</button>
						)}
						<button
							type="button"
							className={`chead-copy toolcall-copy thinking-copy${copied ? " copied" : ""}`}
							title={copied ? t("copied") : t("copyMessage")}
							aria-label={t("copyMessage")}
							onClick={(e) => {
								e.stopPropagation();
								copyThinking();
							}}
						>
							{copied ? <FiCheckCircle /> : <FiCopy />}
						</button>
					</>
				}
			>
				{activeStream && shown ? (
					<span className="thinking-live-label">
						{t("thinkingNow")}
						<span className="dots" />
					</span>
				) : activeStream ? (
					preview ? (
						<span className="thinking-preview-live">
							<span className="thinking-preview-viewport">
								<span className="thinking-preview-track">
									{preview}
									<span className="stream-cursor" />
								</span>
							</span>
						</span>
					) : (
						<span className="thinking-live-label">
							{t("thinkingNow")}
							<span className="dots" />
						</span>
					)
				) : preview ? (
					<span className="thinking-summary-text">{preview}</span>
				) : null}
			</CollapsibleHead>
			{!isFlow && shown && (
				<>
					<div className="thinking-body-wrap">
						<div className="thinking-body" ref={bodyRef} onScroll={handleBodyScroll}>
							{trErr && <div className="thinking-tr-err">{trErr}</div>}
							{bodyText}
							{activeStream && <span className="stream-cursor" />}
						</div>
						<div className="thinking-scrollbar" ref={scrollTrackRef} data-visible="0" aria-hidden="true">
							<div
								className="thinking-scrollbar-thumb"
								ref={scrollThumbRef}
								onPointerDown={handleThumbPointerDown}
								onPointerMove={handleThumbPointerMove}
								onPointerUp={handleThumbPointerEnd}
								onPointerCancel={handleThumbPointerEnd}
								onLostPointerCapture={handleThumbPointerEnd}
							/>
						</div>
					</div>
					<div className="toolcall-time-footer thinking-time-footer">
						<FiClock className="toolcall-time-icon" />
						<span className="toolcall-time-text">
							{timeRange.start !== undefined && timeRange.end !== undefined && timeRange.durationMs !== undefined
								? t("toolTimeRange", {
										start: formatTimeFull(timeRange.start),
										end: formatTimeFull(timeRange.end),
										duration: formatDuration(timeRange.durationMs),
									})
								: activeStream && timeRange.start !== undefined && liveElapsed !== undefined
									? t("toolTimeRunning", {
											start: formatTimeFull(timeRange.start),
											duration: formatDuration(liveElapsed),
										})
									: timeRange.start !== undefined
										? formatTimeFull(timeRange.start)
										: ""}
						</span>
					</div>
				</>
			)}
		</div>
	);
});
