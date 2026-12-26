import {
	useCallback,
	useEffect,
	useRef,
	useState,
	type PointerEvent as ReactPointerEvent,
	type ReactNode,
} from "react";
import { FiChevronDown, FiChevronUp, FiX } from "react-icons/fi";
import { useT } from "../i18n";

export interface BottomDockTab {
	id: string;
	label: string;
	hint?: string;
	element: ReactNode;
}

const HEIGHT_KEY = "pi-web-ui:bottom-dock-h";
const LEGACY_HEIGHT_KEY = "pi-web-ui:term-drawer-h";
const MIN_H = 180;
const DEFAULT_H = 318;

function readHeight(): number | null {
	try {
		// 老键名继续读：升级不应该把用户拖过的高度丢掉。
		const raw = localStorage.getItem(HEIGHT_KEY) ?? localStorage.getItem(LEGACY_HEIGHT_KEY);
		const v = raw === null ? Number.NaN : Number(raw);
		if (Number.isFinite(v) && v >= MIN_H) return v;
	} catch {
		/* localStorage 可能被禁用，退回默认值 */
	}
	return null;
}

/**
 * 底部抽屉（全宽）：高度 + 折叠 + 拖拽把手 + 多标签。
 *
 * 为什么标签用"全挂载 + 隐藏"而不是只挂当前项：终端 tab 里是 xterm 实例，
 * 切到插件标签再切回来必须保住 scrollback 和 PTY 绑定，卸载重建等于把会话打断。
 */
export function BottomDock({
	open,
	collapsed,
	onToggleCollapse,
	onHide,
	tabs,
	activeId,
	onSelectTab,
}: {
	open: boolean;
	collapsed: boolean;
	onToggleCollapse: () => void;
	onHide: () => void;
	tabs: BottomDockTab[];
	activeId: string;
	onSelectTab: (id: string) => void;
}) {
	const t = useT();
	const ref = useRef<HTMLElement | null>(null);
	// 拖拽清理回调：卸载或新拖拽开始时兜底移除监听与 body 状态
	const dragCleanupRef = useRef<(() => void) | null>(null);
	const [height, setHeight] = useState<number | null>(readHeight);
	const [dragging, setDragging] = useState(false);
	const multi = tabs.length > 1;
	const active = tabs.find((tab) => tab.id === activeId) ?? tabs[0];

	useEffect(() => {
		if (dragging || height === null) return;
		try {
			localStorage.setItem(HEIGHT_KEY, String(Math.round(height)));
		} catch {
			/* 忽略持久化失败 */
		}
	}, [height, dragging]);

	const maxHeight = useCallback(() => {
		const host =
			ref.current?.closest(".app")?.clientHeight ?? ref.current?.parentElement?.clientHeight ?? window.innerHeight;
		// 手机端允许拉到接近顶栏（与 CSS max-height: calc(100dvh - 100px) 对齐），桌面端保留 70% 上限
		const isNarrow = typeof window !== "undefined" && window.innerWidth <= 768;
		return Math.max(MIN_H + 40, isNarrow ? Math.round(host - 100) : Math.round(host * 0.7));
	}, []);

	useEffect(() => () => dragCleanupRef.current?.(), []);

	const onGripDown = useCallback(
		(e: ReactPointerEvent<HTMLDivElement>) => {
			// 鼠标只响应左键；触摸 / 笔不限制 button
			if (e.pointerType === "mouse" && e.button !== 0) return;
			e.preventDefault();
			dragCleanupRef.current?.();
			const el = e.currentTarget;
			const startY = e.clientY;
			// 从当前真实渲染高度起步，避免移动端初始 64dvh 拖动瞬间跳变
			const renderedH = ref.current ? Math.round(ref.current.getBoundingClientRect().height) : 0;
			const startH = renderedH >= MIN_H ? renderedH : (height ?? DEFAULT_H);
			const ceil = maxHeight();
			let last = startH;
			let ended = false;
			try {
				el.setPointerCapture(e.pointerId);
			} catch {}
			setDragging(true);
			document.body.classList.add("td-resizing");
			const move = (ev: PointerEvent) => {
				last = Math.min(ceil, Math.max(MIN_H, Math.round(startH + (startY - ev.clientY))));
				setHeight(last);
			};
			function cleanup() {
				el.removeEventListener("pointermove", move);
				el.removeEventListener("pointerup", up);
				el.removeEventListener("pointercancel", up);
				el.removeEventListener("lostpointercapture", up);
				document.body.classList.remove("td-resizing");
				setDragging(false);
				if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
			}
			function up() {
				if (ended) return;
				ended = true;
				cleanup();
				try {
					if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
				} catch {}
				try {
					localStorage.setItem(HEIGHT_KEY, String(last));
				} catch {
					/* 忽略持久化失败 */
				}
			}
			el.addEventListener("pointermove", move);
			el.addEventListener("pointerup", up);
			el.addEventListener("pointercancel", up);
			el.addEventListener("lostpointercapture", up);
			dragCleanupRef.current = cleanup;
		},
		[height, maxHeight],
	);

	const onGripDoubleClick = useCallback(() => {
		setHeight((h) => {
			const cur = h ?? (ref.current ? Math.round(ref.current.getBoundingClientRect().height) : DEFAULT_H);
			return cur > DEFAULT_H + 40 ? DEFAULT_H : Math.round(maxHeight() * 0.82);
		});
	}, [maxHeight]);

	if (tabs.length === 0) return null;

	return (
		<div className={`bottom-dock-anchor${open ? "" : " closed"}`}>
			<section
				ref={ref}
				className={`term-drawer bottom-dock${open ? "" : " closed"}${open && collapsed ? " collapsed" : ""}${
					dragging ? " dragging" : ""
				}`}
				style={height !== null ? ({ "--td-h": `${Math.round(height)}px` } as React.CSSProperties) : undefined}
				aria-label={active?.label ?? t("terminal")}
				aria-expanded={open}
			>
				<div
					className="td-grip"
					role="separator"
					aria-orientation="horizontal"
					title={t("termDrawerResizeTip")}
					onPointerDown={onGripDown}
					onDoubleClick={onGripDoubleClick}
				/>
				{multi && (
					<div className="bd-head">
						<div className="bd-tabs" role="tablist">
							{tabs.map((tab) => (
								<button
									key={tab.id}
									type="button"
									role="tab"
									className={`bd-tab${tab.id === active?.id ? " on" : ""}`}
									aria-selected={tab.id === active?.id}
									title={tab.hint ?? tab.label}
									onClick={() => onSelectTab(tab.id)}
								>
									{tab.label}
								</button>
							))}
						</div>
						<div className="bd-acts">
							<button
								type="button"
								className="icon-btn"
								title={collapsed ? t("termDrawerExpand") : t("termDrawerCollapse")}
								onClick={onToggleCollapse}
							>
								{collapsed ? <FiChevronUp /> : <FiChevronDown />}
							</button>
							<button type="button" className="icon-btn" title={t("termDrawerHide")} onClick={onHide}>
								<FiX />
							</button>
						</div>
					</div>
				)}
				<div className="bd-panes">
					{tabs.map((tab) => (
						<div key={tab.id} className={`bd-pane${tab.id === active?.id ? "" : " hidden"}`}>
							{tab.element}
						</div>
					))}
				</div>
			</section>
		</div>
	);
}
