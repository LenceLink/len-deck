import {
	useCallback,
	useEffect,
	useRef,
	useState,
	type CSSProperties,
	type PointerEvent as ReactPointerEvent,
} from "react";

export interface ModalGeometry {
	x: number;
	y: number;
	width: number;
	height: number;
}

export type ResizeDirection = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

const STORAGE_PREFIX = "len-deck:modal-geometry:";
const MIN_WIDTH = 480;
const MIN_HEIGHT = 320;
const VIEWPORT_MARGIN = 8;
const MOBILE_BREAKPOINT = 768;

/**
 * 将弹窗尺寸与位置钳位在当前视口安全范围内，避免换屏或缩窄窗口后跑出视野
 */
export function clampModalGeometry(geo: ModalGeometry, viewportWidth: number, viewportHeight: number): ModalGeometry {
	const vw = Math.max(320, Math.floor(viewportWidth));
	const vh = Math.max(240, Math.floor(viewportHeight));
	const maxW = Math.max(280, vw - VIEWPORT_MARGIN * 2);
	const maxH = Math.max(220, vh - VIEWPORT_MARGIN * 2);
	const minW = Math.min(MIN_WIDTH, maxW);
	const minH = Math.min(MIN_HEIGHT, maxH);

	const width = Math.round(Math.min(maxW, Math.max(minW, geo.width)));
	const height = Math.round(Math.min(maxH, Math.max(minH, geo.height)));
	const maxX = Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN);
	const maxY = Math.max(VIEWPORT_MARGIN, vh - height - VIEWPORT_MARGIN);
	const x = Math.round(Math.min(maxX, Math.max(VIEWPORT_MARGIN, geo.x)));
	const y = Math.round(Math.min(maxY, Math.max(VIEWPORT_MARGIN, geo.y)));
	return { x, y, width, height };
}

export function loadStoredGeometry(storageKey: string): ModalGeometry | null {
	if (typeof window === "undefined") return null;
	try {
		const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${storageKey}`);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<ModalGeometry> | null;
		if (
			!parsed ||
			typeof parsed.x !== "number" ||
			typeof parsed.y !== "number" ||
			typeof parsed.width !== "number" ||
			typeof parsed.height !== "number" ||
			!Number.isFinite(parsed.x) ||
			!Number.isFinite(parsed.y) ||
			!Number.isFinite(parsed.width) ||
			!Number.isFinite(parsed.height)
		) {
			return null;
		}
		return clampModalGeometry(
			{ x: parsed.x, y: parsed.y, width: parsed.width, height: parsed.height },
			window.innerWidth,
			window.innerHeight,
		);
	} catch {
		return null;
	}
}

export function saveStoredGeometry(storageKey: string, geo: ModalGeometry): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(`${STORAGE_PREFIX}${storageKey}`, JSON.stringify(geo));
	} catch {
		// 忽略隐私模式或配额已满导致的写入失败
	}
}

function isDesktopViewport(): boolean {
	return typeof window !== "undefined" && window.innerWidth > MOBILE_BREAKPOINT;
}

/**
 * 为 Modal 提供桌面端标题栏拖拽移动、8 向边框拖拽缩放与 localStorage 位置/尺寸记忆
 */
export function useModalGeometry(options: { storageKey?: string; open: boolean; isFullscreen: boolean }) {
	const { storageKey, open, isFullscreen } = options;
	const enabled = Boolean(storageKey);
	const modalRef = useRef<HTMLDivElement>(null);
	const [geometry, setGeometry] = useState<ModalGeometry | null>(() =>
		storageKey ? loadStoredGeometry(storageKey) : null,
	);
	const [desktop, setDesktop] = useState<boolean>(() => isDesktopViewport());
	const geometryRef = useRef<ModalGeometry | null>(geometry);
	geometryRef.current = geometry;
	// 当前进行中的拖拽/缩放清理函数：组件卸载时兜底摘除 window 监听并恢复选区
	const activeDragCleanupRef = useRef<(() => void) | null>(null);

	useEffect(
		() => () => {
			activeDragCleanupRef.current?.();
			activeDragCleanupRef.current = null;
		},
		[],
	);

	useEffect(() => {
		if (!enabled || !storageKey) return;
		setGeometry(loadStoredGeometry(storageKey));
	}, [enabled, storageKey, open]);

	useEffect(() => {
		if (!enabled || typeof window === "undefined") return;
		const handleResize = () => {
			const isDesk = isDesktopViewport();
			setDesktop(isDesk);
			if (isDesk && geometryRef.current) {
				setGeometry((prev) => (prev ? clampModalGeometry(prev, window.innerWidth, window.innerHeight) : prev));
			}
		};
		window.addEventListener("resize", handleResize);
		return () => window.removeEventListener("resize", handleResize);
	}, [enabled]);

	const readBaseGeometry = useCallback((): ModalGeometry | null => {
		if (geometryRef.current) return geometryRef.current;
		const el = modalRef.current;
		if (!el) return null;
		const rect = el.getBoundingClientRect();
		return {
			x: Math.round(rect.left),
			y: Math.round(rect.top),
			width: Math.round(rect.width),
			height: Math.round(rect.height),
		};
	}, []);

	const startMove = useCallback(
		(e: ReactPointerEvent<HTMLElement>) => {
			if (!enabled || !storageKey || isFullscreen || !isDesktopViewport()) return;
			if (e.button !== 0) return;
			const target = e.target as HTMLElement | null;
			if (target && target.closest("button, a, input, textarea, select")) return;
			const base = readBaseGeometry();
			if (!base) return;
			// 阻止标题栏文本触发浏览器原生拖放或选区，避免中断 pointermove 导致位置未保存
			e.preventDefault();

			const startX = e.clientX;
			const startY = e.clientY;
			let moved = false;
			let latest = base;
			const prevUserSelect = document.body.style.userSelect;

			const onMove = (ev: PointerEvent) => {
				const dx = ev.clientX - startX;
				const dy = ev.clientY - startY;
				if (!moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
				if (!moved) {
					moved = true;
					document.body.style.userSelect = "none";
				}
				latest = clampModalGeometry({ ...base, x: base.x + dx, y: base.y + dy }, window.innerWidth, window.innerHeight);
				setGeometry(latest);
			};

			const cleanup = () => {
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onEnd);
				window.removeEventListener("pointercancel", onEnd);
				document.body.style.userSelect = prevUserSelect;
				if (activeDragCleanupRef.current === cleanup) activeDragCleanupRef.current = null;
			};
			const onEnd = () => {
				cleanup();
				if (moved) {
					saveStoredGeometry(storageKey, latest);
				}
			};
			activeDragCleanupRef.current = cleanup;

			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onEnd);
			window.addEventListener("pointercancel", onEnd);
		},
		[enabled, storageKey, isFullscreen, readBaseGeometry],
	);

	const startResize = useCallback(
		(dir: ResizeDirection, e: ReactPointerEvent<HTMLElement>) => {
			if (!enabled || !storageKey || isFullscreen || !isDesktopViewport()) return;
			if (e.button !== 0) return;
			e.preventDefault();
			e.stopPropagation();
			const base = readBaseGeometry();
			if (!base) return;

			const startX = e.clientX;
			const startY = e.clientY;
			const vw = window.innerWidth;
			const vh = window.innerHeight;
			const minW = Math.min(MIN_WIDTH, Math.max(280, vw - VIEWPORT_MARGIN * 2));
			const minH = Math.min(MIN_HEIGHT, Math.max(220, vh - VIEWPORT_MARGIN * 2));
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
					const maxW = vw - VIEWPORT_MARGIN - base.x;
					nextW = Math.min(maxW, Math.max(minW, base.width + dx));
				}
				if (dir.includes("s")) {
					const maxH = vh - VIEWPORT_MARGIN - base.y;
					nextH = Math.min(maxH, Math.max(minH, base.height + dy));
				}
				if (dir.includes("w")) {
					const right = base.x + base.width;
					const clampedLeft = Math.max(VIEWPORT_MARGIN, Math.min(right - minW, base.x + dx));
					nextX = clampedLeft;
					nextW = right - clampedLeft;
				}
				if (dir.includes("n")) {
					const bottom = base.y + base.height;
					const clampedTop = Math.max(VIEWPORT_MARGIN, Math.min(bottom - minH, base.y + dy));
					nextY = clampedTop;
					nextH = bottom - clampedTop;
				}

				latest = {
					x: Math.round(nextX),
					y: Math.round(nextY),
					width: Math.round(nextW),
					height: Math.round(nextH),
				};
				setGeometry(latest);
			};

			const cleanup = () => {
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onEnd);
				window.removeEventListener("pointercancel", onEnd);
				document.body.style.userSelect = prevUserSelect;
				if (activeDragCleanupRef.current === cleanup) activeDragCleanupRef.current = null;
			};
			const onEnd = () => {
				cleanup();
				saveStoredGeometry(storageKey, latest);
			};
			activeDragCleanupRef.current = cleanup;

			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onEnd);
			window.addEventListener("pointercancel", onEnd);
		},
		[enabled, storageKey, isFullscreen, readBaseGeometry],
	);

	const active = enabled && desktop && !isFullscreen;
	const geometryStyle: CSSProperties | undefined =
		active && geometry
			? {
					position: "fixed",
					left: `${geometry.x}px`,
					top: `${geometry.y}px`,
					width: `${geometry.width}px`,
					height: `${geometry.height}px`,
					maxWidth: "none",
					maxHeight: "none",
					margin: 0,
				}
			: undefined;

	return {
		modalRef,
		canManipulate: active,
		hasCustomGeometry: Boolean(active && geometry),
		geometryStyle,
		startMove,
		startResize,
	};
}
