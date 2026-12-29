import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from "react";
import { appConfirm } from "./AppDialog";
import {
	FiCheck,
	FiCode,
	FiCornerDownLeft,
	FiCrosshair,
	FiDownload,
	FiEdit3,
	FiExternalLink,
	FiEye,
	FiLink,
	FiList,
	FiMaximize,
	FiMinimize,
	FiSave,
	FiX,
	FiZoomIn,
	FiZoomOut,
} from "react-icons/fi";
import type { FileContent } from "../types";
import type { UiSlotEntry } from "../ui-slots";
import { TOC_FALLBACK_LABEL_KEY, assignHeadingIds, shouldShowToc, type TocHeading } from "../preview-toc";
import { useOverlayZIndexHandle } from "../overlay-stack";
import { useEscapeKey } from "../shortcut-stack";
import { Markdown, splitMarkdownFrontmatter } from "./Markdown";
import { renderMergedToolbar } from "../slot-toolbar";
import { useT } from "../i18n";
import { getClientId } from "../chat/chat-storage";
import { withToken } from "../auth-token";
import { appUrl } from "../base-url";
import { appSend } from "../app-globals";
import { formatSize } from "../format-bytes";
import { downloadUrl } from "../download";
import { useCopyFeedback } from "../use-copy-feedback";
import {
	clampModalGeometry,
	loadStoredGeometry,
	saveStoredGeometry,
	type ResizeDirection,
} from "../use-modal-geometry";
import { ImageLightbox } from "./ImageLightbox";
import { samePreviewPath, shouldDefaultWrap, toPreviewWirePath } from "../file-preview-path";
import {
	clampPreviewZoom,
	loadStoredPreviewZoom,
	PREVIEW_ZOOM_DEFAULT,
	PREVIEW_ZOOM_MAX,
	PREVIEW_ZOOM_MIN,
	PREVIEW_ZOOM_STEP,
	saveStoredPreviewZoom,
} from "../file-preview-zoom";
import { canHighlightText, highlightTextToLines, useCodeHighlighter } from "../code-highlight";
import "../styles/file-preview.css";

const MAX_PREVIEW_LINES = 10000;
const LS_PREVIEW_TOC = "pi-web-ui:preview-toc";

export interface PreviewFile {
	path: string;
	name: string;
	startLine?: number;
	endLine?: number;
}

interface FilePreviewProps {
	file: PreviewFile;
	files?: PreviewFile[];
	activeIndex?: number;
	onSelectFile?: (index: number) => void;
	composerSessionId?: string;
	content: FileContent | null;
	onAddLines: (path: string, name: string, start: number, end: number) => void;
	onAttach: (path: string, name: string, mode: "reference") => void;
	onRevealInFiles?: (path: string) => void;
	isMobile?: boolean;
	onClose: () => void;
	focused?: boolean;
	cascadeOffset?: number;
	focusSignal?: number;
	onFocus?: () => void;
	uiFilePreviewToolbar?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
}

interface Range {
	start: number;
	end: number;
}

export function FilePreview({
	file,
	files,
	activeIndex,
	onSelectFile,
	composerSessionId,
	content,
	onAddLines,
	onAttach,
	onRevealInFiles,
	isMobile = false,
	onClose,
	focused = true,
	cascadeOffset = 0,
	focusSignal = 0,
	onFocus,
	uiFilePreviewToolbar,
	onUiAction,
}: FilePreviewProps) {
	const t = useT();
	const { zIndex: overlayZIndex, bringToFront } = useOverlayZIndexHandle();
	const panelRef = useRef<HTMLDivElement | null>(null);
	const [initialGeo] = useState(() => {
		if (typeof window === "undefined" || window.innerWidth <= 640) return null;
		const stored = loadStoredGeometry("file-preview");
		if (!stored) return null;
		const offset = (cascadeOffset % 6) * 24;
		return offset > 0
			? clampModalGeometry(
					{ ...stored, x: stored.x + offset, y: stored.y + offset },
					window.innerWidth,
					window.innerHeight,
				)
			: stored;
	});
	const [windowPos, setWindowPos] = useState<{ x: number; y: number } | null>(() =>
		initialGeo ? { x: initialGeo.x, y: initialGeo.y } : null,
	);
	const [windowSize, setWindowSize] = useState<{ width: number; height: number } | null>(() =>
		initialGeo ? { width: initialGeo.width, height: initialGeo.height } : null,
	);
	const [windowDragging, setWindowDragging] = useState(false);
	const windowDragRef = useRef<{
		pointerId: number;
		startX: number;
		startY: number;
		originX: number;
		originY: number;
		moved: boolean;
	} | null>(null);
	const [loaded, setLoaded] = useState<FileContent | null>(null);
	const [loading, setLoading] = useState(false);
	const [sel, setSel] = useState<Range | null>(null);
	const [dragging, setDragging] = useState(false);
	const [added, setAdded] = useState(false);
	const { copied, copy: copyText } = useCopyFeedback({ duration: 1400 });
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState("");
	const [markdownPreview, setMarkdownPreview] = useState(true);
	const [htmlPreview, setHtmlPreview] = useState(true);
	const editViewRef = useRef(false);
	const [wrap, setWrap] = useState(() => shouldDefaultWrap(file.name || file.path));
	const [fullscreen, setFullscreen] = useState(false);
	const [zoom, setZoom] = useState(loadStoredPreviewZoom);
	const anchorRef = useRef(0);
	const draggingRef = useRef(false);
	const codeContainerRef = useRef<HTMLDivElement | null>(null);
	const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);
	const editGutterRef = useRef<HTMLDivElement | null>(null);
	const editMeasureRef = useRef<HTMLDivElement | null>(null);
	const editHighlightRef = useRef<HTMLDivElement | null>(null);
	const editHighlightInnerRef = useRef<HTMLDivElement | null>(null);
	/** 进入编辑态后待定位的起始行与预览滚动位置（保持视口一致，避免点击编辑时跳动） */
	const pendingEditLineRef = useRef<{ line: number; scrollTop: number } | null>(null);
	/** 退出编辑回到预览后待恢复的精确滚动位置（避免跳回文件开头或行顶对齐跳动） */
	const pendingPreviewScrollRef = useRef<number | null>(null);
	const initialScrollKeyRef = useRef<string>("");
	const pendingWrapAnchorRef = useRef<{ line: number; offsetTop: number } | null>(null);
	const addedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const [saving, setSaving] = useState(false);
	const [saveUnknown, setSaveUnknown] = useState(false);
	const savingRef = useRef(false);
	const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (addedTimer.current) clearTimeout(addedTimer.current);
			if (saveTimer.current) clearTimeout(saveTimer.current);
		},
		[],
	);

	const hasTabFiles = Array.isArray(files) && files.length > 1;

	useEffect(() => {
		setLoaded(null);
		setSel(null);
		setEditing(false);
		setDraft("");
		const hasLineJump = typeof file.startLine === "number" && file.startLine > 0;
		setMarkdownPreview(!hasLineJump);
		setHtmlPreview(!hasLineJump);
		setWrap(shouldDefaultWrap(file.name || file.path));
		initialScrollKeyRef.current = "";
		pendingEditLineRef.current = null;
		pendingPreviewScrollRef.current = null;
		editViewRef.current = false;
		savingRef.current = false;
		setSaving(false);
		setSaveUnknown(false);
		if (saveTimer.current) clearTimeout(saveTimer.current);
		// 单文件图片预览直接走 ImageLightbox 的 <img> 拉取媒体接口，无需先走 read_file 导致首帧先弹出大号 FilePreview 加载框再缩回小卡
		if (!hasTabFiles && inferPreviewKind(file.name) === "image") {
			setLoading(false);
			return;
		}
		setLoading(true);
		appSend({ type: "read_file", path: file.path });
	}, [file.path, file.name, file.startLine, file.endLine, hasTabFiles]);

	useEffect(() => {
		if (content && samePreviewPath(content.path, file.path)) {
			setLoaded(content);
			if (!editing) setDraft(content.text);
			setLoading(false);
			if (savingRef.current || (saveUnknown && editing && content.text === draft)) {
				savingRef.current = false;
				if (saveTimer.current) clearTimeout(saveTimer.current);
				setSaving(false);
				setSaveUnknown(false);
				// 保存成功后退出编辑态，记录编辑区当前精确滚动位置供预览原位恢复
				pendingPreviewScrollRef.current = editTextareaRef.current?.scrollTop ?? null;
				setEditing(false);
				setDraft(content.text);
				if (editViewRef.current) {
					if (isMarkdownFile(file.name)) setMarkdownPreview(true);
					if (isHtmlFile(file.name)) setHtmlPreview(true);
				}
				setSel(null);
			}
		}
	}, [content, editing, file.path, file.name, saveUnknown, draft]);

	useEffect(() => {
		if (focusSignal > 0) bringToFront();
	}, [focusSignal, bringToFront]);

	// 桌面端首次挂载时计算居中初始坐标（叠加多窗错位偏移），后续拖拽直接沿用该坐标系
	useLayoutEffect(() => {
		if (windowPos !== null || fullscreen) return;
		if (typeof window === "undefined" || window.innerWidth <= 640) return;
		const el = panelRef.current;
		if (!el) return;
		const rect = el.getBoundingClientRect();
		const offset = (cascadeOffset % 6) * 24;
		const baseX = Math.round((window.innerWidth - rect.width) / 2) + offset;
		const baseY = Math.round((window.innerHeight - rect.height) / 2) + offset;
		const x = Math.max(12, Math.min(baseX, Math.max(12, window.innerWidth - rect.width - 12)));
		const y = Math.max(12, Math.min(baseY, Math.max(12, window.innerHeight - 48)));
		setWindowPos({ x, y });
	}, [windowPos, fullscreen, cascadeOffset]);

	const handleHeadPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
		if (fullscreen || e.button !== 0) return;
		if (typeof window !== "undefined" && window.innerWidth <= 640) return;
		const target = e.target as HTMLElement | null;
		if (target && target.closest("button, a, input, [role='tab']")) return;
		const el = panelRef.current;
		if (!el) return;
		const rect = el.getBoundingClientRect();
		const originX = windowPos ? windowPos.x : rect.left;
		const originY = windowPos ? windowPos.y : rect.top;
		windowDragRef.current = {
			pointerId: e.pointerId,
			startX: e.clientX,
			startY: e.clientY,
			originX,
			originY,
			moved: false,
		};
		setWindowDragging(true);
		e.currentTarget.setPointerCapture(e.pointerId);
	};

	const handleHeadPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
		const drag = windowDragRef.current;
		if (!drag || drag.pointerId !== e.pointerId) return;
		const dx = e.clientX - drag.startX;
		const dy = e.clientY - drag.startY;
		if (!drag.moved && (Math.abs(dx) >= 2 || Math.abs(dy) >= 2)) {
			drag.moved = true;
		}
		const el = panelRef.current;
		const rect = el ? el.getBoundingClientRect() : { width: 640, height: 480 };
		// 允许窗口左右及下方拖出视口边缘，仅保留最小可抓回区域与顶部标题栏不越出上界
		const minX = -rect.width + 120;
		const maxX = window.innerWidth - 120;
		const minY = 0;
		const maxY = Math.max(0, window.innerHeight - 44);
		const nx = Math.round(Math.max(minX, Math.min(drag.originX + dx, maxX)));
		const ny = Math.round(Math.max(minY, Math.min(drag.originY + dy, maxY)));
		setWindowPos({ x: nx, y: ny });
	};

	const handleHeadPointerEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
		const drag = windowDragRef.current;
		if (!drag || drag.pointerId !== e.pointerId) return;
		windowDragRef.current = null;
		setWindowDragging(false);
		if (e.currentTarget.hasPointerCapture(e.pointerId)) {
			e.currentTarget.releasePointerCapture(e.pointerId);
		}
		if (drag.moved && panelRef.current) {
			const rect = panelRef.current.getBoundingClientRect();
			const clamped = clampModalGeometry(
				{
					x: windowPos?.x ?? rect.left,
					y: windowPos?.y ?? rect.top,
					width: windowSize?.width ?? rect.width,
					height: windowSize?.height ?? rect.height,
				},
				window.innerWidth,
				window.innerHeight,
			);
			saveStoredGeometry("file-preview", clamped);
		}
	};

	const handleResizePointerDown = (dir: ResizeDirection, e: ReactPointerEvent<HTMLDivElement>) => {
		if (fullscreen || e.button !== 0) return;
		if (typeof window !== "undefined" && window.innerWidth <= 640) return;
		const el = panelRef.current;
		if (!el) return;
		e.preventDefault();
		e.stopPropagation();
		const rect = el.getBoundingClientRect();
		const base = {
			x: windowPos ? windowPos.x : Math.round(rect.left),
			y: windowPos ? windowPos.y : Math.round(rect.top),
			width: windowSize ? windowSize.width : Math.round(rect.width),
			height: windowSize ? windowSize.height : Math.round(rect.height),
		};
		const startX = e.clientX;
		const startY = e.clientY;
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		const minW = Math.min(480, Math.max(280, vw - 16));
		const minH = Math.min(320, Math.max(220, vh - 16));
		let latest = base;
		const prevUserSelect = document.body.style.userSelect;
		document.body.style.userSelect = "none";

		const onMove = (ev: PointerEvent) => {
			const dx = ev.clientX - startX;
			const dy = ev.clientY - startY;
			let nextX = base.x;
			let nextY = base.y;
			let nextW = base.width;
			let nextH = base.height;

			if (dir.includes("e")) {
				nextW = Math.min(vw - 8 - base.x, Math.max(minW, base.width + dx));
			}
			if (dir.includes("s")) {
				nextH = Math.min(vh - 8 - base.y, Math.max(minH, base.height + dy));
			}
			if (dir.includes("w")) {
				const right = base.x + base.width;
				const left = Math.max(8, Math.min(right - minW, base.x + dx));
				nextX = left;
				nextW = right - left;
			}
			if (dir.includes("n")) {
				const bottom = base.y + base.height;
				const top = Math.max(8, Math.min(bottom - minH, base.y + dy));
				nextY = top;
				nextH = bottom - top;
			}

			latest = {
				x: Math.round(nextX),
				y: Math.round(nextY),
				width: Math.round(nextW),
				height: Math.round(nextH),
			};
			setWindowPos({ x: latest.x, y: latest.y });
			setWindowSize({ width: latest.width, height: latest.height });
		};

		const onEnd = () => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onEnd);
			window.removeEventListener("pointercancel", onEnd);
			document.body.style.userSelect = prevUserSelect;
			saveStoredGeometry("file-preview", latest);
		};

		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onEnd);
		window.addEventListener("pointercancel", onEnd);
	};

	useEscapeKey(() => {
		void handleClose();
		return true;
	}, focused);

	const selRef = useRef(sel);
	selRef.current = sel;
	const linesCountRef = useRef(0);

	useEffect(() => {
		if (!focused) return;
		const onKey = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && editing) {
				e.preventDefault();
				saveEditing();
				return;
			}
			const target = e.target as HTMLElement | null;
			const typing =
				target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a" && !typing) {
				e.preventDefault();
				selectAll();
			}
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && !typing) {
				const hasNativeSelection = Boolean(window.getSelection()?.toString());
				if (!hasNativeSelection && selRef.current && linesCountRef.current > 0 && !loaded?.binary) {
					e.preventDefault();
					void copySelectedLinesRef.current();
				}
			}
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [focused, onClose, loaded, editing, draft]);

	useEffect(() => {
		const up = () => {
			draggingRef.current = false;
			setDragging(false);
		};
		window.addEventListener("mouseup", up);
		return () => window.removeEventListener("mouseup", up);
	}, []);

	const lines = useMemo(() => {
		if (!loaded) return [];
		const parts = loaded.text.split("\n");
		if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
		return parts.slice(0, MAX_PREVIEW_LINES);
	}, [loaded]);
	linesCountRef.current = lines.length;

	// 编辑态按实际换行拆分（保留末尾空行，与 textarea 内显示的行一一对应）
	const editLines = useMemo(() => (editing ? draft.split("\n") : []), [editing, draft]);
	const editLineCount = editLines.length;
	// 预览高亮会丢弃末尾换行产生的空行，编辑态高亮按同一规则对齐行数，末尾空行渲染时补空
	const editHighlightLineCount =
		editLines.length > 1 && editLines[editLines.length - 1] === "" ? editLines.length - 1 : editLines.length;
	// 行号只随行数变化，缓存节点列表避免每次按键重建整列 DOM
	const editGutterNodes = useMemo(
		() =>
			Array.from({ length: editLineCount }, (_, i) => (
				<div className="fp-edit-ln" key={i}>
					{i + 1}
				</div>
			)),
		[editLineCount],
	);

	/**
	 * 同步编辑态行号栏高度与隐藏镜像测量层：
	 * - 自动换行时逐行读取镜像高度写入行号，保证长行折行后每个逻辑行行号仍对齐行首；
	 * - 关闭换行时所有行等高，只测量单行高度并写入 CSS 变量，避免逐行读写布局。
	 */
	const syncEditLineHeights = useCallback(() => {
		const ta = editTextareaRef.current;
		const gutter = editGutterRef.current;
		const measure = editMeasureRef.current;
		if (!ta || !gutter || !measure) return;
		const nums = gutter.children;
		if (nums.length === 0) return;
		// 镜像与高亮层宽度取 textarea 的 clientWidth（不含垂直滚动条），保证内容盒宽度与编辑区完全一致
		const nextWidth = `${ta.clientWidth}px`;
		if (measure.style.width !== nextWidth) measure.style.width = nextWidth;
		const highlight = editHighlightRef.current;
		if (highlight && highlight.style.width !== nextWidth) highlight.style.width = nextWidth;
		const rows = measure.children;
		if (!wrap) {
			const first = rows[0];
			const h = first instanceof HTMLElement ? first.getBoundingClientRect().height : 0;
			const nextLh = h > 0 ? `${h}px` : "";
			if (nextLh && gutter.style.getPropertyValue("--fp-edit-lh") !== nextLh) {
				gutter.style.setProperty("--fp-edit-lh", nextLh);
			}
			for (let i = 0; i < nums.length; i++) {
				const el = nums[i] as HTMLElement;
				if (el.style.height) el.style.height = "";
			}
			return;
		}
		const heights: number[] = new Array(nums.length);
		for (let i = 0; i < nums.length; i++) {
			const row = rows[i];
			heights[i] = row instanceof HTMLElement ? row.getBoundingClientRect().height : 0;
		}
		for (let i = 0; i < nums.length; i++) {
			const el = nums[i] as HTMLElement;
			const nextH = `${heights[i]}px`;
			if (el.style.height !== nextH) el.style.height = nextH;
		}
	}, [wrap]);

	/** 同步编辑区滚动：行号栏跟随纵向滚动，高亮层通过位移与 textarea 内容对齐 */
	const syncEditScroll = useCallback(() => {
		const ta = editTextareaRef.current;
		if (!ta) return;
		const gutter = editGutterRef.current;
		if (gutter) gutter.scrollTop = ta.scrollTop;
		const highlightInner = editHighlightInnerRef.current;
		if (highlightInner) {
			highlightInner.style.transform = `translate3d(${-ta.scrollLeft}px, ${-ta.scrollTop}px, 0)`;
		}
	}, []);

	// 绘制前完成行号高度测量与滚动位置同步，避免行号错位或闪烁
	useLayoutEffect(() => {
		if (!editing) return;
		syncEditLineHeights();
		const ta = editTextareaRef.current;
		const gutter = editGutterRef.current;
		if (!ta || !gutter) return;
		// 进入编辑态时定位光标到当前浏览/选中行，并沿用预览态精确滚动位置（仅执行一次）
		const target = pendingEditLineRef.current;
		if (target !== null) {
			pendingEditLineRef.current = null;
			const line = Math.min(Math.max(1, target.line), editLineCount);
			const lineEl = gutter.children[line - 1] as HTMLElement | undefined;
			if (lineEl) {
				let offset = 0;
				for (let i = 0; i < line - 1 && i < editLines.length; i++) {
					offset += editLines[i].length + 1;
				}
				ta.focus({ preventScroll: true });
				ta.setSelectionRange(offset, offset);
				ta.scrollLeft = 0;
			}
			// 预览与编辑区字体/行高/内边距/折行宽度一致，直接恢复原 scrollTop 可保持逐像素对齐，避免吸附到行顶跳动
			ta.scrollTop = target.scrollTop;
		}
		syncEditScroll();
	}, [editing, draft, wrap, zoom, loaded, syncEditLineHeights, syncEditScroll, editLineCount, editLines]);

	// 编辑区宽度变化（窗口缩放、拖拽尺寸、全屏切换）会改变软换行折行结果，需要重新对齐行号
	useEffect(() => {
		if (!editing) return;
		const ta = editTextareaRef.current;
		if (!ta || typeof ResizeObserver === "undefined") return;
		const ro = new ResizeObserver(() => {
			syncEditLineHeights();
			syncEditScroll();
		});
		ro.observe(ta);
		return () => ro.disconnect();
	}, [editing, syncEditLineHeights, syncEditScroll]);

	const lineCount = loaded?.lines ?? 0;
	const truncatedLines = lineCount > MAX_PREVIEW_LINES;

	const canHighlightLoaded = Boolean(
		loaded && !loaded.binary && lines.length > 0 && canHighlightText(loaded.text, lines.length),
	);
	const highlighter = useCodeHighlighter(file.name, canHighlightLoaded);

	const highlightedLines = useMemo(() => {
		if (!loaded || loaded.binary || lines.length === 0 || !highlighter) return null;
		return highlightTextToLines(highlighter, loaded.text, file.name, lines.length);
	}, [loaded, lines.length, highlighter, file.name]);

	// 编辑态实时高亮：未加载高亮引擎或不支持的语言由渲染层回退纯文本
	const highlightedEditLines = useMemo(() => {
		if (!editing || !loaded || loaded.binary || !highlighter || editLines.length === 0) return null;
		return highlightTextToLines(highlighter, draft, file.name, editHighlightLineCount);
	}, [editing, loaded, highlighter, draft, file.name, editLines.length, editHighlightLineCount]);

	// 当外部携带 startLine / endLine 打开预览时，自动高亮并滚动到对应读取位置
	useEffect(() => {
		if (!loaded || !samePreviewPath(loaded.path, file.path) || lines.length === 0) return;
		if (typeof file.startLine !== "number" || file.startLine <= 0) return;
		const key = `${file.path}:${file.startLine}:${file.endLine ?? ""}`;
		if (initialScrollKeyRef.current === key) return;
		initialScrollKeyRef.current = key;
		const start = Math.min(Math.max(1, Math.floor(file.startLine)), lines.length);
		const rawEnd = typeof file.endLine === "number" && file.endLine >= start ? Math.floor(file.endLine) : start;
		const end = Math.min(rawEnd, lines.length);
		anchorRef.current = start;
		setSel({ start, end });
		let raf1 = 0;
		let raf2 = 0;
		const alignToStartLine = () => {
			const container = codeContainerRef.current;
			const lineEl = container?.querySelector<HTMLElement>(`[data-line="${start}"]`);
			if (!container || !lineEl) return;
			// 直接设 scrollTop：长文件上 smooth 要滚数秒，且部分 WebView 会忽略嵌套容器的平滑滚动；顶部留 2 行上下文
			const containerRect = container.getBoundingClientRect();
			const lineRect = lineEl.getBoundingClientRect();
			container.scrollTop += lineRect.top - containerRect.top - lineRect.height * 2;
		};
		// 双 rAF 确保非换行横向滚动条与首帧布局稳定后再对齐选定行
		raf1 = requestAnimationFrame(() => {
			raf2 = requestAnimationFrame(alignToStartLine);
		});
		return () => {
			cancelAnimationFrame(raf1);
			cancelAnimationFrame(raf2);
		};
	}, [loaded, file.path, file.startLine, file.endLine, lines.length]);

	// 退出编辑态回到源码预览时，沿用编辑区精确滚动位置，避免跳回文件开头或行顶对齐跳动
	useLayoutEffect(() => {
		if (editing || !loaded || !samePreviewPath(loaded.path, file.path)) return;
		const target = pendingPreviewScrollRef.current;
		if (target === null) return;
		pendingPreviewScrollRef.current = null;
		const container = codeContainerRef.current;
		if (!container) return;
		container.scrollTop = target;
	}, [editing, loaded, file.path]);

	// 切换换行/非换行时，保持当前选定行在视口中的相对位置不变，避免折行高度突变造成跳偏
	useLayoutEffect(() => {
		const anchor = pendingWrapAnchorRef.current;
		if (!anchor) return;
		pendingWrapAnchorRef.current = null;
		const container = codeContainerRef.current;
		const lineEl = container?.querySelector<HTMLElement>(`[data-line="${anchor.line}"]`);
		if (!container || !lineEl) return;
		const nextOffset = lineEl.getBoundingClientRect().top - container.getBoundingClientRect().top;
		container.scrollTop += nextOffset - anchor.offsetTop;
	}, [wrap]);

	const toggleWrap = () => {
		const container = codeContainerRef.current;
		if (container && sel) {
			const lineEl = container.querySelector<HTMLElement>(`[data-line="${sel.start}"]`);
			if (lineEl) {
				const offsetTop = lineEl.getBoundingClientRect().top - container.getBoundingClientRect().top;
				if (offsetTop >= -lineEl.offsetHeight && offsetTop <= container.clientHeight) {
					pendingWrapAnchorRef.current = { line: sel.start, offsetTop };
				}
			}
		}
		setWrap((w) => !w);
	};

	const selectLine = (line: number, extend: boolean) => {
		if (extend) {
			const anchor = anchorRef.current > 0 ? anchorRef.current : line;
			setSel({
				start: Math.min(anchor, line),
				end: Math.max(anchor, line),
			});
		} else {
			anchorRef.current = line;
			setSel({ start: line, end: line });
		}
	};

	const selectAll = () => {
		if (lines.length === 0) return;
		anchorRef.current = 1;
		setSel({ start: 1, end: lines.length });
	};

	const addToChat = () => {
		if (!sel) return;
		onAddLines(file.path, file.name, sel.start, sel.end);
		setAdded(true);
		if (addedTimer.current) clearTimeout(addedTimer.current);
		addedTimer.current = setTimeout(() => setAdded(false), 1400);
	};

	const copySelectedLines = async () => {
		if (!sel || lines.length === 0 || loaded?.binary) return;
		const startIdx = Math.max(0, sel.start - 1);
		const endIdx = Math.min(lines.length, sel.end);
		if (startIdx >= endIdx) return;
		const text = lines.slice(startIdx, endIdx).join("\n");
		const ok = await copyText(text);
		if (!ok) console.error("Failed to copy selected lines");
	};
	const copySelectedLinesRef = useRef(copySelectedLines);
	copySelectedLinesRef.current = copySelectedLines;

	const canEdit =
		loaded !== null && loaded.kind === "text" && !loaded.binary && !loaded.truncated && !isOfficeFile(file.name);

	/** 计算点击编辑时应定位的起始行，并记录预览区当前精确 scrollTop（保持视口位置不跳动） */
	const resolveCurrentBrowseLine = (): { line: number; scrollTop: number } => {
		const container = codeContainerRef.current;
		if (!container) return { line: 1, scrollTop: 0 };
		const scrollTop = container.scrollTop;
		const lineEls = container.querySelectorAll<HTMLElement>(".fp-line");
		if (lineEls.length === 0) return { line: 1, scrollTop };
		const containerRect = container.getBoundingClientRect();
		if (sel) {
			const idx = Math.min(Math.max(1, sel.start), lineEls.length) - 1;
			const selRect = lineEls[idx].getBoundingClientRect();
			if (selRect.bottom > containerRect.top && selRect.top < containerRect.bottom) {
				return { line: idx + 1, scrollTop };
			}
		}
		// 行按文档顺序垂直单调递增，二分查找视口顶部第一行可见行
		let lo = 0;
		let hi = lineEls.length - 1;
		let ans = 0;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			// 1px 容差：与编辑区/可见行判断保持一致，避免贴顶上一行因亚像素残留被误判为顶部可见行
			if (lineEls[mid].getBoundingClientRect().bottom > containerRect.top + 1) {
				ans = mid;
				hi = mid - 1;
			} else {
				lo = mid + 1;
			}
		}
		// 顶部行被视口裁切时改定位到第一条完整可见行，避免光标落在视口外导致输入瞬间浏览器滚动跳动
		const topLineRect = lineEls[ans].getBoundingClientRect();
		if (topLineRect.top < containerRect.top - 0.5 && ans + 1 < lineEls.length) {
			const nextLineRect = lineEls[ans + 1].getBoundingClientRect();
			if (nextLineRect.top < containerRect.bottom) ans += 1;
		}
		return { line: ans + 1, scrollTop };
	};

	const cancelEditing = () => {
		// 退出编辑前记录精确滚动位置，切回预览后原位恢复
		if (editing) pendingPreviewScrollRef.current = editTextareaRef.current?.scrollTop ?? null;
		pendingEditLineRef.current = null;
		savingRef.current = false;
		if (saveTimer.current) clearTimeout(saveTimer.current);
		setSaving(false);
		setSaveUnknown(false);
		setDraft(loaded?.text ?? "");
		setEditing(false);
		if (editViewRef.current) {
			if (isMarkdownFile(file.name)) setMarkdownPreview(true);
			if (isHtmlFile(file.name)) setHtmlPreview(true);
		}
	};

	const toggleEditing = async () => {
		if (editing) {
			if (draft !== (loaded?.text ?? "") && !(await appConfirm(t("discardFileChanges"), { danger: true }))) {
				return;
			}
			cancelEditing();
			return;
		}
		if (!canEdit || !loaded) return;
		pendingEditLineRef.current = resolveCurrentBrowseLine();
		pendingPreviewScrollRef.current = null;
		editViewRef.current = (isMarkdownFile(file.name) && markdownPreview) || (isHtmlFile(file.name) && htmlPreview);
		if (isMarkdownFile(file.name)) setMarkdownPreview(false);
		if (isHtmlFile(file.name)) setHtmlPreview(false);
		setSel(null);
		setDraft(loaded.text);
		setEditing(true);
	};

	const saveEditing = () => {
		if (!editing || !loaded || !canEdit || savingRef.current || draft === loaded.text) return;
		if (!appSend({ type: "write_file", path: file.path, text: draft })) return;
		savingRef.current = true;
		setSaveUnknown(false);
		setSaving(true);
		if (saveTimer.current) clearTimeout(saveTimer.current);
		saveTimer.current = setTimeout(() => {
			savingRef.current = false;
			setSaving(false);
			setSaveUnknown(true);
		}, 5000);
	};

	const handleClose = async () => {
		if (editing && draft !== (loaded?.text ?? "") && !(await appConfirm(t("discardFileChanges"), { danger: true }))) {
			return;
		}
		onClose();
	};

	const handleSelectTab = async (index: number) => {
		if (index === tabActive) return;
		if (editing && draft !== (loaded?.text ?? "") && !(await appConfirm(t("discardFileChanges"), { danger: true }))) {
			return;
		}
		onSelectFile?.(index);
	};

	const handleRevealInFiles = async () => {
		if (!onRevealInFiles) return;
		if (
			isMobile &&
			editing &&
			draft !== (loaded?.text ?? "") &&
			!(await appConfirm(t("discardFileChanges"), { danger: true }))
		) {
			return;
		}
		onRevealInFiles(file.path);
	};

	const setZoomLevel = (next: number) => {
		const clamped = clampPreviewZoom(next);
		setZoom(clamped);
		saveStoredPreviewZoom(clamped);
	};

	const selCount = sel ? sel.end - sel.start + 1 : 0;
	const isBinary = loaded?.binary ?? false;
	const truncated = loaded?.truncated ?? false;
	const kind = loaded?.kind ?? inferPreviewKind(file.name);
	const isMarkdown = isMarkdownFile(file.name) || isOfficeFile(file.name);
	const isHtml = isHtmlFile(file.name);
	const isOffice = isOfficeFile(file.name);

	const showMarkdown = isMarkdown && markdownPreview && !editing && kind === "text" && !isBinary;
	const showHtml = isHtml && htmlPreview && !editing && kind === "text" && !isBinary;

	const [tocOpen, setTocOpen] = useState(() => {
		try {
			return localStorage.getItem(LS_PREVIEW_TOC) === "1";
		} catch {
			return false;
		}
	});
	useEffect(() => {
		try {
			localStorage.setItem(LS_PREVIEW_TOC, tocOpen ? "1" : "0");
		} catch {}
	}, [tocOpen]);
	const [toc, setToc] = useState<TocHeading[]>([]);
	const [tocActive, setTocActive] = useState("");
	const markdownRef = useRef<HTMLDivElement>(null);

	// 拆分首部 YAML frontmatter：正文继续走 Markdown 渲染，frontmatter 单独展示在预览顶部
	const markdownDoc = useMemo(() => {
		if (!loaded || !isMarkdownFile(file.name)) return { frontmatter: "", body: loaded?.text ?? "" };
		return splitMarkdownFrontmatter(loaded.text);
	}, [loaded, file.name]);

	useEffect(() => {
		const root = markdownRef.current;
		if (!root || !showMarkdown) {
			setToc([]);
			return;
		}
		const nodes = [...root.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")];
		const heads = assignHeadingIds(
			nodes.map((el) => ({ level: Number(el.tagName.slice(1)), label: el.textContent ?? "" })),
			t(TOC_FALLBACK_LABEL_KEY),
		);
		nodes.forEach((el, index) => {
			if (el.id) {
				// rawHtml 标题可能自带或被 sanitize 加上 user-content- 前缀，回写以保证 TOC 跳转与高亮一致
				heads[index] = { ...heads[index], id: el.id };
			} else {
				el.id = heads[index].id;
			}
		});
		setToc(heads);
	}, [showMarkdown, loaded?.text, file.path, t]);

	useEffect(() => {
		const root = markdownRef.current;
		if (!root || !tocOpen || !shouldShowToc(toc)) return;
		const nodes = toc
			.map((head) => root.querySelector<HTMLElement>(`#${CSS.escape(head.id)}`))
			.filter((el): el is HTMLElement => el !== null);
		if (nodes.length === 0) return;
		const observer = new IntersectionObserver(
			(entries) => {
				const first = entries
					.filter((entry) => entry.isIntersecting)
					.sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
				if (first?.target.id) setTocActive(first.target.id);
			},
			{ rootMargin: "0px 0px -70% 0px" },
		);
		for (const node of nodes) observer.observe(node);
		return () => observer.disconnect();
	}, [toc, tocOpen]);
	const mediaUrl = (p: string) =>
		withToken(appUrl(`/api/file?clientId=${encodeURIComponent(getClientId())}&path=${encodeURIComponent(p)}`));
	const htmlUrl = (p: string) => {
		const wire = toPreviewWirePath(p);
		const segs = wire
			.split("/")
			.map((s) => encodeURIComponent(s))
			.join("/");
		const abs = /^[A-Za-z]:(\/|$)/.test(wire) || wire.startsWith("/");
		const base = abs ? `/api/preview/__abs__/${segs}` : `/api/preview/${segs}`;
		// HTML 预览在 sandbox="allow-scripts" iframe 内运行，禁止把 PI_WEB_TOKEN 拼进 URL，改靠 HttpOnly cookie 鉴权
		return appUrl(`${base}?clientId=${encodeURIComponent(getClientId())}&allowJs=1`);
	};
	const fpHostNodes: Record<string, ReactNode> = {
		"host:fp-md":
			isMarkdown && kind === "text" && !isBinary && loaded ? (
				<button
					type="button"
					className={`fp-attach markdown ${markdownPreview ? "on" : ""}`}
					data-tip={markdownPreview ? t("showMarkdownSource") : t("showMarkdownPreview")}
					disabled={editing}
					onClick={() => setMarkdownPreview((value) => !value)}
				>
					{markdownPreview ? <FiEye /> : <FiCode />}
				</button>
			) : null,
		"host:fp-toc":
			showMarkdown && shouldShowToc(toc) ? (
				<button
					type="button"
					className={`fp-attach toc ${tocOpen ? "on" : ""}`}
					data-tip={tocOpen ? t("previewTocHide") : t("previewTocShow")}
					onClick={() => setTocOpen((value) => !value)}
				>
					<FiList />
				</button>
			) : null,
		"host:fp-html":
			isHtml && kind === "text" && !isBinary && loaded ? (
				<button
					type="button"
					className={`fp-attach html ${htmlPreview ? "on" : ""}`}
					data-tip={htmlPreview ? t("showHtmlSource") : t("showHtmlPreview")}
					disabled={editing}
					onClick={() => setHtmlPreview((value) => !value)}
				>
					{htmlPreview ? <FiCode /> : <FiEye />}
				</button>
			) : null,
		"host:fp-external":
			isHtml && kind === "text" && !isBinary && loaded ? (
				<a
					className="fp-attach open"
					href={htmlUrl(file.path)}
					target="_blank"
					rel="noopener noreferrer"
					data-tip={t("openInNewTab")}
					aria-label={t("openInNewTab")}
				>
					<FiExternalLink />
				</a>
			) : null,
		"host:fp-edit":
			kind === "text" && !isBinary && !isOffice ? (
				<button
					type="button"
					className={`fp-attach edit ${editing ? "on" : ""}`}
					data-tip={truncated ? t("fileEditTruncated") : editing ? t("exitEditFile") : t("editFile")}
					disabled={!canEdit && !editing}
					onClick={toggleEditing}
				>
					<FiEdit3 />
				</button>
			) : null,
		"host:fp-wrap":
			kind === "text" && !isBinary && !showMarkdown && !showHtml ? (
				<button
					type="button"
					className={`fp-attach wrap ${wrap ? "on" : ""}`}
					data-tip={wrap ? t("disableWrap") : t("enableWrap")}
					onClick={toggleWrap}
				>
					<FiCornerDownLeft />
				</button>
			) : null,
		"host:fp-zoom":
			kind === "text" && loaded ? (
				<span className="fp-zoom">
					<button
						type="button"
						className="fp-attach zoom-out"
						data-tip={t("zoomOut")}
						disabled={zoom <= PREVIEW_ZOOM_MIN}
						onClick={() => setZoomLevel(zoom - PREVIEW_ZOOM_STEP)}
					>
						<FiZoomOut />
					</button>
					<button
						type="button"
						className="fp-zoom-val"
						title={t("resetZoom")}
						onClick={() => setZoomLevel(PREVIEW_ZOOM_DEFAULT)}
					>
						{zoom}%
					</button>
					<button
						type="button"
						className="fp-attach zoom-in"
						data-tip={t("zoomIn")}
						disabled={zoom >= PREVIEW_ZOOM_MAX}
						onClick={() => setZoomLevel(zoom + PREVIEW_ZOOM_STEP)}
					>
						<FiZoomIn />
					</button>
				</span>
			) : null,
		"host:fp-download": (
			<a
				className="fp-attach download"
				data-tip={t("downloadFile")}
				href={downloadUrl(file.path)}
				download={file.name}
				aria-label={t("downloadFile")}
			>
				<FiDownload />
			</a>
		),
		"host:fp-reveal": onRevealInFiles ? (
			<button
				type="button"
				className="fp-attach reveal"
				data-tip={t("revealInFiles")}
				aria-label={t("revealInFiles")}
				onClick={() => void handleRevealInFiles()}
			>
				<FiCrosshair />
			</button>
		) : null,
		"host:fp-ref": (
			<button
				type="button"
				className="fp-attach ref"
				data-tip={t("referenceTip")}
				onClick={() => onAttach(file.path, file.name, "reference")}
			>
				<FiLink />
			</button>
		),
		"host:fp-full": (
			<button
				type="button"
				className={`fp-attach full ${fullscreen ? "on" : ""}`}
				data-tip={fullscreen ? t("exitFullscreen") : t("fullscreen")}
				onClick={() => setFullscreen((f) => !f)}
			>
				{fullscreen ? <FiMinimize /> : <FiMaximize />}
			</button>
		),
		"host:fp-close": null,
	};
	const fpEntries: UiSlotEntry[] =
		uiFilePreviewToolbar === undefined
			? [
					"host:fp-md",
					"host:fp-toc",
					"host:fp-html",
					"host:fp-external",
					"host:fp-edit",
					"host:fp-wrap",
					"host:fp-zoom",
					"host:fp-download",
					"host:fp-reveal",
					"host:fp-ref",
					"host:fp-full",
				].map((id) => ({ id, source: "host" }) as UiSlotEntry)
			: uiFilePreviewToolbar.filter((e) => !e.hidden && e.id !== "host:fp-close");

	const tabFiles = Array.isArray(files) && files.length > 1 ? files : null;
	const tabActive = typeof activeIndex === "number" ? activeIndex : 0;

	if (!tabFiles && kind === "image") {
		return (
			<ImageLightbox
				src={mediaUrl(file.path)}
				alt={file.name}
				onClose={handleClose}
				composerSessionId={composerSessionId}
			/>
		);
	}

	return (
		<div
			className={`fp-overlay ${fullscreen ? "fullscreen" : ""}`}
			style={{ zIndex: overlayZIndex }}
			onMouseDown={(e) => {
				if (fullscreen && e.target === e.currentTarget) handleClose();
			}}
		>
			<div
				ref={panelRef}
				className={`fp ${fullscreen ? "fullscreen" : ""} ${isOffice ? "is-ppt" : ""} ${focused ? "is-focused" : "is-unfocused"} ${windowDragging ? "is-window-dragging" : ""}`}
				style={
					{
						"--fp-zoom": zoom / 100,
						...(windowPos && !fullscreen
							? {
									position: "fixed",
									left: 0,
									top: 0,
									margin: 0,
									transform: `translate3d(${windowPos.x}px, ${windowPos.y}px, 0)`,
									...(windowSize
										? {
												width: `${windowSize.width}px`,
												height: `${windowSize.height}px`,
												maxWidth: "none",
												maxHeight: "none",
											}
										: {}),
								}
							: {}),
					} as CSSProperties
				}
				onPointerDownCapture={() => {
					bringToFront();
					onFocus?.();
				}}
			>
				{!fullscreen &&
					(["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const).map((dir) => (
						<div
							key={dir}
							className={`modal-resize-handle modal-resize-${dir}`}
							aria-hidden
							onPointerDown={(e) => handleResizePointerDown(dir, e)}
						>
							{dir === "se" ? (
								<svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
									<path
										d="M10.5 4.5L4.5 10.5M10.5 8L8 10.5"
										stroke="currentColor"
										strokeWidth="1.5"
										strokeLinecap="round"
									/>
								</svg>
							) : null}
						</div>
					))}
				<div
					className="fp-head"
					onPointerDown={handleHeadPointerDown}
					onPointerMove={handleHeadPointerMove}
					onPointerUp={handleHeadPointerEnd}
					onPointerCancel={handleHeadPointerEnd}
					onLostPointerCapture={handleHeadPointerEnd}
					onDoubleClick={(e) => {
						const target = e.target as HTMLElement | null;
						if (target && !target.closest("button, a, input")) {
							setFullscreen((f) => !f);
						}
					}}
				>
					<div className="fp-title-group">
						<span className="fp-name" title={file.path}>
							{file.name}
						</span>
						<span className="fp-path" title={file.path}>
							{file.path}
						</span>
					</div>
					<span className="fp-meta">
						{loaded && kind === "text" && !isBinary && t("fileLines", { n: lineCount })}
						{loaded && ` · ${formatSize(loaded.size)}`}
					</span>
					<span className="fp-head-actions">{renderMergedToolbar(fpEntries, fpHostNodes, onUiAction)}</span>
					<button type="button" className="fp-close" title={t("close")} aria-label={t("close")} onClick={handleClose}>
						<FiX />
					</button>
				</div>
				{tabFiles && (
					<div className="fp-tabs" role="tablist" aria-label={file.path}>
						{tabFiles.map((f, i) => (
							<button
								type="button"
								key={`${f.path}\u0000${i}`}
								role="tab"
								aria-selected={i === tabActive}
								className={`fp-tab${i === tabActive ? " on" : ""}`}
								title={f.path}
								onClick={() => void handleSelectTab(i)}
							>
								<span className="fp-tab-name">{f.name}</span>
								<span className="fp-tab-index">{i + 1}</span>
							</button>
						))}
					</div>
				)}

				{truncated && kind === "text" && !isBinary && (
					<div className="fp-notice">
						{isOfficeFile(file.name) ? t("previewLinesTruncated", { n: lines.length }) : t("previewTruncated")}
					</div>
				)}

				{loading && !loaded && <div className="fp-empty">{t("loading")}</div>}

				{!loading && kind === "none" && !isBinary && <div className="fp-empty">{t("previewNotSupported")}</div>}

				{!loading && kind === "image" && loaded && tabFiles && (
					<div className="fp-media-wrap">
						<img className="fp-media" src={mediaUrl(file.path)} alt={file.name} />
					</div>
				)}

				{!loading && kind === "video" && (
					<div className="fp-media-wrap">
						<video className="fp-media" src={mediaUrl(file.path)} controls preload="metadata" />
					</div>
				)}

				{!loading && kind === "audio" && (
					<div className="fp-media-wrap fp-audio-wrap">
						<div className="fp-audio-card">
							<div className="fp-audio-icon" aria-hidden="true">
								🎵
							</div>
							<div className="fp-audio-info">
								<div className="fp-audio-name" title={file.name}>
									{file.name}
								</div>
								{loaded?.size ? <div className="fp-audio-size">{formatSize(loaded.size)}</div> : null}
							</div>
							<audio className="fp-audio-element" src={mediaUrl(file.path)} controls autoPlay preload="metadata" />
						</div>
					</div>
				)}

				{!loading && showHtml && loaded && (
					<div className="fp-html">
						<iframe
							className="fp-html-frame"
							src={htmlUrl(file.path)}
							title={file.name}
							sandbox="allow-scripts"
							referrerPolicy="no-referrer"
						/>
					</div>
				)}

				{!loading && showMarkdown && loaded && (
					<div className={isOfficeFile(file.name) ? "fp-markdown msg-text fp-office" : "fp-markdown msg-text"}>
						<div className={tocOpen && shouldShowToc(toc) ? "fp-toc-layout" : undefined}>
							{tocOpen && shouldShowToc(toc) && (
								<nav className="fp-toc" aria-label={t("previewTocLabel")}>
									{toc.map((head) => (
										<a
											key={head.id}
											className={`l${Math.min(head.level, 6)}${head.id === tocActive ? " on" : ""}`}
											href={`#${head.id}`}
											title={head.label}
											onClick={(event) => {
												event.preventDefault();
												markdownRef.current
													?.querySelector<HTMLElement>(`#${CSS.escape(head.id)}`)
													?.scrollIntoView({ behavior: "smooth", block: "start" });
											}}
										>
											{head.label}
										</a>
									))}
								</nav>
							)}
							<div className="fp-markdown-zoom" ref={markdownRef}>
								{markdownDoc.frontmatter && (
									<details className="fp-frontmatter" open>
										<summary>{t("mdFrontmatter")}</summary>
										<pre>
											<code>{markdownDoc.frontmatter}</code>
										</pre>
									</details>
								)}
								{/* 传入当前预览文件路径，供 Markdown 相对链接与相对图片解析；仅 .md/.markdown 开启受控 rawHtml 并拆分展示 frontmatter */}
								<Markdown
									text={isMarkdownFile(file.name) ? markdownDoc.body : loaded.text}
									basePath={file.path}
									rawHtml={isMarkdownFile(file.name)}
								/>
							</div>
						</div>
					</div>
				)}

				{!loading && isBinary && kind !== "image" && kind !== "video" && loaded && (
					<div className="fp-hex-wrap">
						<div className="fp-notice">
							{t("binaryFile")}
							{loaded.truncated && t("binaryHexTruncated")}
						</div>
						<pre className="fp-hex">{loaded.text}</pre>
					</div>
				)}

				{!loading && editing && kind === "text" && !isBinary && loaded && (
					<>
						<div className={`fp-edit-wrap ${wrap ? "" : "no-wrap"}`}>
							<div className="fp-edit-gutter" ref={editGutterRef} aria-hidden="true">
								{editGutterNodes}
							</div>
							<div className="fp-edit-area">
								{/* 高亮渲染层：位于透明 textarea 下方，随编辑区滚动同步位移 */}
								<div ref={editHighlightRef} className={`fp-edit-highlight ${wrap ? "" : "no-wrap"}`} aria-hidden="true">
									<div ref={editHighlightInnerRef} className="fp-edit-highlight-inner">
										{editLines.map((line, i) => (
											<div className="fp-edit-hl-line" key={i}>
												{highlightedEditLines
													? highlightedEditLines[i]?.length
														? highlightedEditLines[i]
														: "\u200b"
													: line || "\u200b"}
											</div>
										))}
									</div>
								</div>
								<textarea
									ref={editTextareaRef}
									className={`fp-editor ${wrap ? "" : "no-wrap"}`}
									value={draft}
									onChange={(e) => setDraft(e.target.value)}
									onScroll={syncEditScroll}
									wrap={wrap ? "soft" : "off"}
									spellCheck={false}
									autoFocus
								/>
								{/* 隐藏镜像层：与编辑区同字体/同宽度/同换行规则，用于测量软换行后每行的真实高度 */}
								<div ref={editMeasureRef} className={`fp-edit-measure ${wrap ? "" : "no-wrap"}`} aria-hidden="true">
									{wrap ? (
										editLines.map((line, i) => (
											<div className="fp-edit-measure-line" key={i}>
												{line || "\u200b"}
											</div>
										))
									) : (
										<div className="fp-edit-measure-line">{"\u200b"}</div>
									)}
								</div>
							</div>
						</div>
						{saveUnknown && (
							<div className="fp-notice" role="alert">
								{t("saveResultUnknown")}
							</div>
						)}
					</>
				)}

				{!loading &&
					!showMarkdown &&
					!showHtml &&
					!editing &&
					kind === "text" &&
					!isBinary &&
					loaded &&
					lines.length === 0 && <div className="fp-empty">{t("emptyFile")}</div>}

				{!loading && !showMarkdown && !showHtml && !editing && kind === "text" && !isBinary && lines.length > 0 && (
					<div
						ref={codeContainerRef}
						className={`fp-code ${dragging ? "dragging" : ""} ${wrap ? "" : "no-wrap"} ${loaded?.text.endsWith("\n") ? "has-trailing-newline" : ""}`}
						onMouseDown={(e) => {
							if (e.button === 0) e.preventDefault();
						}}
					>
						<div className="fp-code-inner">
							{lines.map((text, i) => {
								const n = i + 1;
								const active = sel !== null && n >= sel.start && n <= sel.end;
								return (
									<div
										key={n}
										data-line={n}
										className={`fp-line ${active ? "sel" : ""}`}
										onMouseDown={(e) => {
											if (e.button !== 0) return;
											selectLine(n, e.shiftKey);
											draggingRef.current = true;
											setDragging(true);
										}}
										onMouseEnter={() => {
											if (draggingRef.current) selectLine(n, true);
										}}
									>
										<span className="fp-num">{n}</span>
										<span className={highlightedLines ? "fp-code-text hljs" : "fp-code-text"}>
											{highlightedLines ? highlightedLines[i] : text}
										</span>
									</div>
								);
							})}
							{truncatedLines && (
								<div className="fp-lines-note">{t("previewLinesTruncated", { n: MAX_PREVIEW_LINES })}</div>
							)}
						</div>
					</div>
				)}

				{(editing || (!showMarkdown && !showHtml && kind === "text")) && (
					/* 按模式隔离 DOM，避免退出编辑时「保存(.btn.primary)」被 React 复用为「清除(.btn)」触发颜色过渡闪烁 */
					<div key={editing ? "edit" : "view"} className="fp-foot">
						{editing ? (
							<>
								<span className="fp-hint">{t("editFile")}</span>
								<div className="fp-actions">
									<button type="button" className="btn" onClick={toggleEditing}>
										{t("cancel")}
									</button>
									<button
										type="button"
										className="btn primary"
										disabled={saving || draft === (loaded?.text ?? "")}
										onClick={saveEditing}
									>
										<FiSave /> {t("saveFile")}
									</button>
								</div>
							</>
						) : (
							<>
								<span className="fp-hint">
									{sel
										? t("selectedRange", {
												n: selCount,
												start: sel.start,
												end: sel.end,
											})
										: t("selectLinesHint")}
								</span>
								<div className="fp-actions">
									<button type="button" className="btn" disabled={lines.length === 0} onClick={selectAll}>
										{t("selectAll")}
									</button>
									<button type="button" className="btn" disabled={!sel} onClick={() => setSel(null)}>
										{t("clearSelection")}
									</button>
									<button
										type="button"
										className={`btn ${copied ? "copied" : ""}`}
										disabled={!sel || isBinary}
										onClick={copySelectedLines}
										title="Ctrl+C / ⌘C"
									>
										{copied ? <FiCheck /> : null}
										{copied ? t("copied") : t("copySelected")}
									</button>
									<button type="button" className="btn primary" disabled={!sel || isBinary} onClick={addToChat}>
										{added ? <FiCheck /> : null}
										{added ? t("addedToChat") : t("addToChat")}
									</button>
								</div>
							</>
						)}
					</div>
				)}
			</div>
		</div>
	);
}

const PREVIEW_IMAGE_EXTS = new Set([
	"png",
	"jpg",
	"jpeg",
	"gif",
	"webp",
	"svg",
	"bmp",
	"ico",
	"avif",
	"jfif",
	"tif",
	"tiff",
]);
const PREVIEW_VIDEO_EXTS = new Set(["mp4", "webm", "mov", "mkv", "avi", "m4v", "ogv", "mpg", "mpeg", "wmv", "flv"]);
const PREVIEW_AUDIO_EXTS = new Set(["mp3", "wav", "wave", "ogg", "oga", "opus", "m4a", "aac", "flac", "weba"]);
const PREVIEW_NON_TEXT_EXTS = new Set(["pdf", "zip", "tar", "gz", "tgz", "7z", "rar", "exe", "dmg", "apk", "wasm"]);

/** 在文件内容返回前按扩展名预判预览类型，避免媒体/二进制文件首帧误渲染文本按钮导致工具栏跳动 */
function inferPreviewKind(name: string): NonNullable<FileContent["kind"]> {
	const dot = name.lastIndexOf(".");
	const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
	if (PREVIEW_IMAGE_EXTS.has(ext)) return "image";
	if (PREVIEW_VIDEO_EXTS.has(ext)) return "video";
	if (PREVIEW_AUDIO_EXTS.has(ext)) return "audio";
	if (PREVIEW_NON_TEXT_EXTS.has(ext)) return "none";
	return "text";
}

function isMarkdownFile(name: string): boolean {
	const lower = name.toLowerCase();
	return lower.endsWith(".md") || lower.endsWith(".markdown");
}

function isOfficeFile(name: string): boolean {
	const lower = name.toLowerCase();
	return (
		lower.endsWith(".docx") ||
		lower.endsWith(".xlsx") ||
		lower.endsWith(".xlsm") ||
		lower.endsWith(".pptx") ||
		lower.endsWith(".pptm") ||
		lower.endsWith(".ppsx") ||
		lower.endsWith(".potx")
	);
}

function isHtmlFile(name: string): boolean {
	const lower = name.toLowerCase();
	return lower.endsWith(".html") || lower.endsWith(".htm") || lower.endsWith(".xhtml");
}
