import "../styles/terminal.css";
import { shouldAutoFocus } from "../touch-device";
import {
	useEffect,
	useMemo,
	useRef,
	useState,
	type CSSProperties,
	type PointerEvent as ReactPointerEvent,
	type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { randomUuid } from "../uuid";
import { appPrompt } from "./AppDialog";
import {
	FiChevronDown,
	FiChevronUp,
	FiCopy,
	FiCornerUpLeft,
	FiEdit2,
	FiMenu,
	FiPlay,
	FiPlus,
	FiRefreshCw,
	FiTerminal,
	FiTrash2,
	FiX,
} from "react-icons/fi";
import type { ChatState, TerminalMeta } from "../chat/chat-types";
import type { CommandDef } from "../types";
import { TermXterm, type TermContextRequest } from "./TermXterm";
import { TerminalContextMenu, type TerminalMenuEntry } from "./TerminalContextMenu";
import { useT } from "../i18n";
import { useOverlayZIndex } from "../overlay-stack";
import { appSend } from "../app-globals";
import type { TerminalOwnerKind } from "../terminal-bridge";
import { buildTerminalQuote } from "../terminal-quote";
import { composeToComposer, focusComposer } from "../composer-bridge";

const tabKey = (t: TerminalMeta) =>
	JSON.stringify([t.ownerKind ?? "client", t.ownerKind === "conversation" ? t.conversationId : "", t.id]);
import type { UiSlotEntry } from "../ui-slots";
import { renderMergedToolbar, renderSlotToolbar } from "../slot-toolbar";
export { renderSlotToolbar };

interface TerminalPanelProps {
	chat: ChatState;
	terminal: {
		create: (meta: TerminalMeta) => void;
		close: (id: string, ownerKind?: TerminalOwnerKind, conversationId?: string) => void;
		register: (
			conversationId: string,
			id: string,
			writer: { write(data: string): void; dispose(): void },
			ownerKind?: TerminalOwnerKind,
		) => () => void;
		restart: (id: string) => void;
		select: (id: string) => void;
	};
	uiTerminalToolbar?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry) => void;
	collapsed?: boolean;
	onToggleCollapse?: () => void;
	/** 头部 ✕ = 隐藏面板（终端会话继续跑）；杀终端只走每个 tab 自己的 ✕。必传：否则右上角会变成一个点了没反应的按钮。 */
	onHide: () => void;
}

interface Draft {
	name: string;
	command: string;
	cwd: string;
}

/**
 * 终端右键菜单：一次弹一份，开在新光标处。
 * 两处右键是两个不同的东西——标签上右键引用的是「这个终端对象」，输出区右键引用的是「这段文字」。
 */
type TerminalMenuState =
	| ({ kind: "output"; terminalId: string; title: string } & TermContextRequest)
	| { kind: "tab"; x: number; y: number; tab: TerminalMeta };

const EMPTY_DRAFT: Draft = { name: "", command: "", cwd: "${pwd}" };

/* 命令栏：固定在终端左侧的一列，不再是贴着按钮的浮层。开合与宽度都记住。 */
const RAIL_OPEN_KEY = "pi-web-ui:term-cmd-rail-open";
const RAIL_WIDTH_KEY = "pi-web-ui:term-cmd-rail-w";
const RAIL_MIN_W = 176;
const RAIL_DEFAULT_W = 252;
/** 与 drawer.css 手机断点一致：窄屏命令栏改成盖住终端的抽屉。 */
const NARROW_QUERY = "(max-width: 768px)";

function isNarrowViewport(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	return window.matchMedia(NARROW_QUERY).matches;
}

function readRailOpen(): boolean {
	try {
		const raw = localStorage.getItem(RAIL_OPEN_KEY);
		if (raw === "0" || raw === "1") return raw === "1";
	} catch {
		/* localStorage 可能被禁用，退回默认开 */
	}
	return true;
}

function readRailWidth(): number {
	try {
		const raw = localStorage.getItem(RAIL_WIDTH_KEY);
		const v = raw === null ? Number.NaN : Number(raw);
		if (Number.isFinite(v) && v >= RAIL_MIN_W) return v;
	} catch {
		/* 同上 */
	}
	return RAIL_DEFAULT_W;
}

export function TerminalPanel({
	chat: allChat,
	terminal,
	uiTerminalToolbar,
	onUiAction,
	collapsed = false,
	onToggleCollapse,
	onHide,
}: TerminalPanelProps) {
	const activeConversationId = allChat.activeConversationId || allChat.state?.conversationId || "";
	const shellTerminals = useMemo(
		() =>
			allChat.terminals.filter(
				(item) =>
					!item.nativeCli &&
					((item.ownerKind ?? "client") === "client" || item.conversationId === activeConversationId),
			),
		[allChat.terminals, activeConversationId],
	);
	const chat = { ...allChat, terminals: shellTerminals };
	const t = useT();
	const [activeId, setActiveId] = useState<string | null>(null);
	const [cmdRailOpen, setCmdRailOpen] = useState<boolean>(() => !isNarrowViewport() && readRailOpen());
	const [railWidth, setRailWidth] = useState<number>(readRailWidth);
	const [railDragging, setRailDragging] = useState(false);
	const mainRef = useRef<HTMLDivElement | null>(null);
	const [isNew, setIsNew] = useState(false);
	const [editingIdx, setEditingIdx] = useState<number | null>(null);
	const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
	const [confirmDel, setConfirmDel] = useState<number | null>(null);
	const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const [aiBashOpen, setAiBashOpen] = useState(true);
	const [renamingTab, setRenamingTab] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const [termMenu, setTermMenu] = useState<TerminalMenuState | null>(null);

	// 移动端终端辅助键与复制/选择浮层状态（按依赖顺序声明，避免 TDZ）
	const [keyMods, setKeyMods] = useState<{ ctrl: boolean; alt: boolean }>({ ctrl: false, alt: false });
	const [kbPad, setKbPad] = useState(0);
	const kbOpenRef = useRef(false);
	const [copyModalText, setCopyModalText] = useState<string | null>(null);
	const copyModalZIndex = useOverlayZIndex(copyModalText !== null);
	const [copyDone, setCopyDone] = useState(false);
	const copyTextRef = useRef<HTMLPreElement | null>(null);
	const termBodyRef = useRef<HTMLDivElement | null>(null);
	const tabLongPressRef = useRef<{ timer: number | null; x: number; y: number; fired: boolean }>({
		timer: null,
		x: 0,
		y: 0,
		fired: false,
	});
	// 命令栏拖拽清理回调：卸载或新拖拽开始时兜底移除监听与 body 状态
	const railDragCleanupRef = useRef<(() => void) | null>(null);
	const termHandlesRef = useRef<
		Record<string, { focus?: () => void; getSelection?: () => string; getText?: () => string }>
	>({});

	const activeTerm = chat.terminals.find((item) => tabKey(item) === activeId) ?? null;

	// 移动端软键盘弹出时，仅当系统键盘真实遮挡终端底部时才抬升辅助键工具栏；
	// 并在用户手动收起系统键盘后失焦隐藏 textarea，防止后续点击小键盘再次拉起大键盘
	useEffect(() => {
		const vv = window.visualViewport;
		if (!vv) return;
		let raf = 0;
		let maxVvHeight = vv.height;
		let kbWasOpen = false;
		const update = () => {
			raf = 0;
			if (vv.height > maxVvHeight) maxVvHeight = vv.height;
			const kbOpenNow = maxVvHeight - vv.height > 100;
			kbOpenRef.current = kbOpenNow;
			if (kbOpenNow) {
				kbWasOpen = true;
			} else if (kbWasOpen && maxVvHeight - vv.height < 40) {
				kbWasOpen = false;
				const ta = termBodyRef.current?.querySelector<HTMLTextAreaElement>(
					".term-xterm:not(.hidden) .xterm-helper-textarea",
				);
				if (ta && document.activeElement === ta) {
					ta.blur();
				}
			}
			const drawer = termBodyRef.current?.closest(".term-drawer") ?? termBodyRef.current?.parentElement;
			const vvBottom = vv.offsetTop + vv.height;
			const drawerBottom = drawer ? drawer.getBoundingClientRect().bottom : window.innerHeight;
			const overlap = Math.round(drawerBottom - vvBottom);
			setKbPad(overlap > 4 ? overlap : 0);
		};
		const schedule = () => {
			if (!raf) raf = window.requestAnimationFrame(update);
		};
		const onOrientation = () => {
			maxVvHeight = vv.height;
			kbWasOpen = false;
			schedule();
		};
		update();
		vv.addEventListener("resize", schedule);
		vv.addEventListener("scroll", schedule);
		window.addEventListener("orientationchange", onOrientation);
		return () => {
			if (raf) window.cancelAnimationFrame(raf);
			vv.removeEventListener("resize", schedule);
			vv.removeEventListener("scroll", schedule);
			window.removeEventListener("orientationchange", onOrientation);
		};
	}, []);

	const sendTermKey = (raw: string) => {
		if (!activeTerm) return;
		let data = raw;
		if (keyMods.ctrl && data.length === 1) {
			const code = data.toUpperCase().charCodeAt(0);
			if (code >= 64 && code <= 95) data = String.fromCharCode(code - 64);
		}
		if (keyMods.alt) data = `\x1b${data}`;
		if (keyMods.ctrl || keyMods.alt) setKeyMods({ ctrl: false, alt: false });
		appSend({
			type: "terminal_input",
			terminalId: activeTerm.id,
			conversationId: activeTerm.conversationId,
			ownerKind: activeTerm.ownerKind ?? "client",
			data,
		});
	};

	const toggleTermKb = () => {
		const ta = termBodyRef.current?.querySelector<HTMLTextAreaElement>(
			".term-xterm:not(.hidden) .xterm-helper-textarea",
		);
		if (!ta) return;
		if (document.activeElement === ta) ta.blur();
		else ta.focus();
	};

	// 仅当系统软键盘确实处于弹起态时才阻止焦点离开 xterm textarea；
	// 键盘已收起时主动清除残留焦点，避免点击小键盘按钮再次拉起系统大键盘
	const handleAuxKeyPointerDown = (e: { preventDefault: () => void }) => {
		if (kbOpenRef.current) {
			e.preventDefault();
			return;
		}
		const ta = termBodyRef.current?.querySelector<HTMLTextAreaElement>(
			".term-xterm:not(.hidden) .xterm-helper-textarea",
		);
		if (ta && document.activeElement === ta) ta.blur();
	};

	const selectAllTermText = () => {
		const el = copyTextRef.current;
		if (!el) return;
		const sel = window.getSelection?.();
		if (sel) {
			const range = document.createRange();
			range.selectNodeContents(el);
			sel.removeAllRanges();
			sel.addRange(range);
		}
	};

	const readVisibleTermText = (): string => {
		const rows = termBodyRef.current?.querySelector(".term-xterm:not(.hidden) .xterm-rows");
		if (!rows) return "";
		const lines: string[] = [];
		for (const child of Array.from(rows.children)) {
			lines.push((child.textContent ?? "").replace(/\u00a0/g, " ").replace(/\s+$/, ""));
		}
		while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
		return lines.join("\n");
	};

	const openTermCopy = async () => {
		if (!activeTerm) return;
		const handle = termHandlesRef.current[tabKey(activeTerm)];
		const selected = handle?.getSelection?.() || window.getSelection?.()?.toString() || "";
		if (selected) {
			try {
				await navigator.clipboard?.writeText?.(selected);
			} catch {}
			setCopyDone(false);
			setCopyModalText(selected);
			return;
		}
		setCopyDone(false);
		setCopyModalText(handle?.getText?.() || readVisibleTermText());
	};

	const copyAllTermText = async () => {
		if (copyModalText === null) return;
		try {
			await navigator.clipboard?.writeText?.(copyModalText);
			setCopyDone(true);
			setTimeout(() => setCopyDone(false), 1500);
			return;
		} catch {}
		try {
			const ta = document.createElement("textarea");
			ta.value = copyModalText;
			ta.style.position = "fixed";
			ta.style.opacity = "0";
			document.body.appendChild(ta);
			ta.focus();
			ta.select();
			document.execCommand("copy");
			document.body.removeChild(ta);
			setCopyDone(true);
			setTimeout(() => setCopyDone(false), 1500);
		} catch {}
	};

	const pasteToTerm = async () => {
		if (!activeTerm) return;
		try {
			const txt = await navigator.clipboard?.readText?.();
			if (typeof txt === "string" && txt.length > 0) {
				sendTermKey(txt);
				return;
			}
		} catch {}
		const manual = await appPrompt(t("terminalPastePrompt"));
		if (manual) sendTermKey(manual);
	};

	const TERM_KEYS: Array<{ label: string; data?: string; mod?: "ctrl" | "alt" }> = [
		{ label: "ESC", data: "\x1b" },
		{ label: "TAB", data: "\t" },
		{ label: "CTRL", mod: "ctrl" },
		{ label: "ALT", mod: "alt" },
		{ label: "^C", data: "\x03" },
		{ label: "^D", data: "\x04" },
		{ label: "^Z", data: "\x1a" },
		{ label: "^L", data: "\x0c" },
		{ label: "↑", data: "\x1b[A" },
		{ label: "↓", data: "\x1b[B" },
		{ label: "←", data: "\x1b[D" },
		{ label: "→", data: "\x1b[C" },
		{ label: "HOME", data: "\x1b[H" },
		{ label: "END", data: "\x1b[F" },
		{ label: "PGUP", data: "\x1b[5~" },
		{ label: "PGDN", data: "\x1b[6~" },
		{ label: "|", data: "|" },
		{ label: "/", data: "/" },
		{ label: "-", data: "-" },
		{ label: "~", data: "~" },
	];

	useEffect(() => {
		if (chat.terminals.length === 0) setActiveId(null);
		else if (!chat.terminals.some((t) => tabKey(t) === activeId)) {
			setActiveId(tabKey(chat.terminals[chat.terminals.length - 1]));
		}
	}, [chat.terminals, activeId]);

	useEffect(() => {
		if (chat.terminalActiveId) {
			const tab = chat.terminals.find((t) => t.id === chat.terminalActiveId && (t.ownerKind ?? "client") === "client");
			if (tab) setActiveId(tabKey(tab));
		}
	}, [chat.terminalActiveId]);

	useEffect(() => {
		// 窄屏命令栏是临时抽屉（盖住终端），不写回桌面上的“常驻”偏好。
		if (isNarrowViewport()) return;
		try {
			localStorage.setItem(RAIL_OPEN_KEY, cmdRailOpen ? "1" : "0");
		} catch {
			/* 忽略持久化失败 */
		}
	}, [cmdRailOpen]);

	useEffect(() => {
		if (railDragging) return;
		try {
			localStorage.setItem(RAIL_WIDTH_KEY, String(Math.round(railWidth)));
		} catch {
			/* 忽略持久化失败 */
		}
	}, [railWidth, railDragging]);

	/** 窄屏命令栏盖着终端：一旦要看终端（新建/运行/切 tab）就自动让位。 */
	const dismissRailOnNarrow = () => {
		if (isNarrowViewport()) setCmdRailOpen(false);
	};

	const railMaxWidth = () => {
		const host = mainRef.current?.clientWidth ?? window.innerWidth;
		return Math.max(RAIL_MIN_W + 40, Math.round(host * 0.5));
	};

	/** 拖右侧分隔条改命令栏宽度；双击复位。 */
	const onRailGripDown = (e: ReactPointerEvent<HTMLDivElement>) => {
		// 鼠标只响应左键；触摸 / 笔不限制 button
		if (e.pointerType === "mouse" && e.button !== 0) return;
		e.preventDefault();
		railDragCleanupRef.current?.();
		const el = e.currentTarget;
		const startX = e.clientX;
		const startW = railWidth;
		const ceil = railMaxWidth();
		let last = startW;
		let ended = false;
		try {
			el.setPointerCapture(e.pointerId);
		} catch {}
		setRailDragging(true);
		document.body.classList.add("panel-resizing");
		const move = (ev: PointerEvent) => {
			last = Math.min(ceil, Math.max(RAIL_MIN_W, Math.round(startW + (ev.clientX - startX))));
			setRailWidth(last);
		};
		function cleanup() {
			el.removeEventListener("pointermove", move);
			el.removeEventListener("pointerup", up);
			el.removeEventListener("pointercancel", up);
			el.removeEventListener("lostpointercapture", up);
			document.body.classList.remove("panel-resizing");
			setRailDragging(false);
			if (railDragCleanupRef.current === cleanup) railDragCleanupRef.current = null;
		}
		function up() {
			if (ended) return;
			ended = true;
			cleanup();
			try {
				if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
			} catch {}
			try {
				localStorage.setItem(RAIL_WIDTH_KEY, String(last));
			} catch {
				/* 忽略持久化失败 */
			}
		}
		el.addEventListener("pointermove", move);
		el.addEventListener("pointerup", up);
		el.addEventListener("pointercancel", up);
		el.addEventListener("lostpointercapture", up);
		railDragCleanupRef.current = cleanup;
	};

	useEffect(() => {
		return () => {
			if (confirmTimer.current) clearTimeout(confirmTimer.current);
			if (tabLongPressRef.current.timer !== null) {
				window.clearTimeout(tabLongPressRef.current.timer);
				tabLongPressRef.current.timer = null;
			}
			railDragCleanupRef.current?.();
		};
	}, []);

	const userTabs = chat.terminals.filter((t) => !t.agentBash);
	const agentTabs = chat.terminals.filter((t) => t.agentBash);

	const openTab = (
		meta: Omit<TerminalMeta, "running" | "exitCode" | "id" | "conversationId" | "cols" | "rows"> &
			Partial<Pick<TerminalMeta, "cols" | "rows">>,
	) => {
		if (!chat.ready) return;
		const id = randomUuid();
		const conversationId = chat.activeConversationId || chat.state?.conversationId || "";
		terminal.create({
			...meta,
			id,
			conversationId,
			cols: meta.cols ?? 80,
			rows: meta.rows ?? 24,
			running: true,
			exitCode: null,
		});
		setActiveId(JSON.stringify(["client", "", id]));
		dismissRailOnNarrow();
	};

	const openShell = () =>
		openTab({
			title: t("terminalTitle", { n: userTabs.length + 1 }),
			cwd: chat.state?.cwd ?? "",
		});

	const runCommand = (cmd: CommandDef) => {
		dismissRailOnNarrow();
		const title = cmd.name || cmd.command;
		const existing = chat.terminals.find((t) => t.title === title && (t.ownerKind ?? "client") === "client");
		if (existing) {
			terminal.restart(existing.id);
			setActiveId(tabKey(existing));
			appSend({
				type: "run_command",
				terminalId: existing.id,
				conversationId: existing.conversationId,
				command: cmd,
				cols: 80,
				rows: 24,
			});
			return;
		}
		openTab({ title, cwd: chat.state?.cwd ?? "", command: cmd });
	};

	const closeTab = (key: string) => {
		const tab = chat.terminals.find((item) => tabKey(item) === key);
		if (!tab) return;
		appSend({
			type: "terminal_kill",
			terminalId: tab.id,
			conversationId: tab.conversationId,
			ownerKind: tab.ownerKind ?? "client",
		});
		terminal.close(tab.id, tab.ownerKind ?? "client", tab.conversationId);
		if (activeId === key) setActiveId(null);
	};

	/** 输出区右键「引用到输入框」：有选中就用选中，没选中就用当前屏幕（视口）那段输出。 */
	const quoteTerminalOutput = (target: { text: string; terminalId: string; title: string }) => {
		const quote = buildTerminalQuote({
			text: target.text,
			terminalId: target.terminalId,
			sessionId: allChat.state?.sessionId ?? "",
		});
		if (!quote) return;
		const accepted = composeToComposer({
			attachments: [{ path: "", name: target.title, mode: "quote", quote, key: randomUuid() }],
		});
		if (accepted) focusComposer();
	};

	/**
	 * 标签右键「引用到输入框」：引用的是**终端这个对象**（id + 标题 + 现场解析的 cwd/命令），
	 * 不是一段文字。AI 拿到 id 后用 terminal 工具按需读它的实时输出，所以引用不会立刻过期。
	 */
	const referenceTerminalTab = (tab: TerminalMeta) => {
		const accepted = composeToComposer({
			attachments: [{ path: "", name: tab.title, mode: "terminal", terminalId: tab.id, key: `terminal:${tab.id}` }],
		});
		if (accepted) focusComposer();
	};

	const copyTerminalText = (text: string) => {
		void navigator.clipboard?.writeText(text).catch(() => {});
	};

	const termMenuEntries: TerminalMenuEntry[] = !termMenu
		? []
		: termMenu.kind === "output"
			? [
					{ id: "quote", label: t("quoteConversation"), icon: <FiCornerUpLeft /> },
					...(termMenu.fromSelection ? [{ id: "copy", label: t("copy"), icon: <FiCopy /> }] : []),
				]
			: [
					{ id: "reference", label: t("referenceTerminal"), icon: <FiCornerUpLeft /> },
					{ id: "rename", label: t("renameTerminal"), icon: <FiEdit2 /> },
					{ id: "close", label: t("closeTerminal"), icon: <FiX /> },
				];

	const onTermMenuSelect = (id: string) => {
		const target = termMenu;
		setTermMenu(null);
		if (!target) return;
		if (target.kind === "output") {
			if (id === "quote") quoteTerminalOutput(target);
			else if (id === "copy") copyTerminalText(target.text);
			return;
		}
		if (id === "reference") referenceTerminalTab(target.tab);
		else if (id === "rename") {
			setRenameDraft(target.tab.title);
			setRenamingTab(tabKey(target.tab));
		} else if (id === "close") closeTab(tabKey(target.tab));
	};

	const renderTab = (tab: TerminalMeta) => {
		const key = tabKey(tab);
		const isRenaming = renamingTab === key;
		const titleText = `${tab.cwd}${tab.command ? `\n> ${tab.command.command}` : ""}`;
		const mainInner = (
			<>
				<span className={`term-tab-dot ${tab.running ? "run" : "exit"}`} />
				<span className="term-tab-title">
					{isRenaming ? (
						<input
							autoFocus
							className="term-tab-rename-input"
							value={renameDraft}
							placeholder={tab.title}
							onClick={(e) => e.stopPropagation()}
							onChange={(e) => setRenameDraft(e.target.value)}
							onKeyDown={(e) => {
								e.stopPropagation();
								if (e.key === "Enter" && !e.nativeEvent.isComposing) {
									const title = renameDraft.trim();
									if (title)
										appSend({
											type: "rename_terminal",
											terminalId: tab.id,
											conversationId: tab.conversationId,
											ownerKind: tab.ownerKind ?? "client",
											title,
										});
									setRenamingTab(null);
								} else if (e.key === "Escape") {
									setRenamingTab(null);
								}
							}}
							onBlur={() => setRenamingTab(null)}
						/>
					) : (
						tab.title
					)}
					{!tab.running && (
						<span className="term-tab-exit">
							{t("exited", {
								code: tab.exitCode === null ? "" : ` ${tab.exitCode}`,
							})}
						</span>
					)}
				</span>
			</>
		);
		return (
			<div
				key={key}
				className={`term-tab ${key === activeId ? "active" : ""}`}
				onContextMenu={(e) => {
					// 重命名输入框里右键还是走系统菜单（复制 / 粘贴文本）
					if (e.target instanceof Element && e.target.closest("input, textarea")) return;
					e.preventDefault();
					e.stopPropagation();
					setTermMenu({ kind: "tab", x: e.clientX, y: e.clientY, tab });
				}}
				onTouchStart={(e) => {
					if (e.touches.length !== 1) return;
					if (e.target instanceof Element && e.target.closest("input, textarea")) return;
					const lp = tabLongPressRef.current;
					if (lp.timer !== null) window.clearTimeout(lp.timer);
					const t = e.touches[0];
					lp.x = t.clientX;
					lp.y = t.clientY;
					lp.fired = false;
					lp.timer = window.setTimeout(() => {
						lp.timer = null;
						lp.fired = true;
						try {
							navigator.vibrate?.(15);
						} catch {}
						setTermMenu({ kind: "tab", x: lp.x, y: lp.y, tab });
					}, 480);
				}}
				onTouchMove={(e) => {
					const lp = tabLongPressRef.current;
					if (lp.timer === null || e.touches.length !== 1) return;
					const t = e.touches[0];
					if (Math.hypot(t.clientX - lp.x, t.clientY - lp.y) > 10) {
						window.clearTimeout(lp.timer);
						lp.timer = null;
					}
				}}
				onTouchEnd={() => {
					const lp = tabLongPressRef.current;
					if (lp.timer !== null) {
						window.clearTimeout(lp.timer);
						lp.timer = null;
					}
				}}
				onTouchCancel={() => {
					const lp = tabLongPressRef.current;
					if (lp.timer !== null) {
						window.clearTimeout(lp.timer);
						lp.timer = null;
					}
					lp.fired = false;
				}}
			>
				{isRenaming ? (
					// 重命名态用 div 包裹输入框，避免 <input> 嵌套在 <button> 内
					<div className="term-tab-main" title={titleText}>
						{mainInner}
					</div>
				) : (
					<button
						type="button"
						className="term-tab-main"
						title={titleText}
						onClick={() => {
							if (tabLongPressRef.current.fired) {
								tabLongPressRef.current.fired = false;
								return;
							}
							if (renamingTab) return;
							setActiveId(key);
							dismissRailOnNarrow();
						}}
					>
						{mainInner}
					</button>
				)}
				<button
					type="button"
					className="term-tab-close term-tab-rename"
					title={t("renameTerminal")}
					onClick={(e) => {
						e.stopPropagation();
						setRenameDraft(tab.title);
						setRenamingTab(key);
					}}
				>
					<FiEdit2 />
				</button>
				<button type="button" className="term-tab-close" title={t("closeTerminal")} onClick={() => closeTab(key)}>
					<FiX />
				</button>
			</div>
		);
	};

	const startNew = () => {
		setIsNew(true);
		setEditingIdx(null);
		setDraft(EMPTY_DRAFT);
	};

	const startEdit = (idx: number) => {
		const c = chat.commands[idx];
		if (!c) return;
		setIsNew(false);
		setEditingIdx(idx);
		setDraft({ name: c.name, command: c.command, cwd: c.cwd ?? "" });
	};

	const cancelEdit = () => {
		setIsNew(false);
		setEditingIdx(null);
	};

	const saveDraft = () => {
		const name = draft.name.trim();
		const command = draft.command.trim();
		if (!name || !command) return;
		const cwd = draft.cwd.trim();
		const def: CommandDef = { name, command, cwd: cwd ? cwd : undefined };
		const next = isNew
			? [...chat.commands, def]
			: editingIdx !== null
				? chat.commands.map((c, i) => (i === editingIdx ? def : c))
				: chat.commands;
		appSend({ type: "save_commands", commands: next });
		cancelEdit();
	};

	const requestDelete = (idx: number) => {
		if (confirmDel === idx) {
			const next = chat.commands.filter((_, i) => i !== idx);
			appSend({ type: "save_commands", commands: next });
			setConfirmDel(null);
			if (confirmTimer.current) clearTimeout(confirmTimer.current);
		} else {
			setConfirmDel(idx);
			if (confirmTimer.current) clearTimeout(confirmTimer.current);
			confirmTimer.current = setTimeout(() => setConfirmDel(null), 2500);
		}
	};

	const editing = isNew || editingIdx !== null;

	const TERM_DEFAULT_ORDER = ["host:term-cmd-refresh", "host:term-cmd-new", "host:term-tab-new"];
	const allTermEntries: UiSlotEntry[] =
		uiTerminalToolbar === undefined
			? TERM_DEFAULT_ORDER.map((id) => ({ id, source: "host" }) as UiSlotEntry)
			: uiTerminalToolbar.filter((e) => !e.hidden);
	const termZone = (ids: string[], withPlugins: boolean): UiSlotEntry[] => {
		const set = new Set(ids);
		return allTermEntries.filter((e) => set.has(e.id) || (withPlugins && e.source !== "host"));
	};
	const termLabel = (id: string, fallback: string): string => {
		const e = allTermEntries.find((x) => x.id === id);
		return e?.labelExplicit ? e.label : fallback;
	};
	const termHostNodes: Record<string, ReactNode> = {
		"host:term-cmd-refresh": (
			<button
				type="button"
				className="panel-refresh"
				title={termLabel("host:term-cmd-refresh", t("rerun"))}
				onClick={() => appSend({ type: "list_commands" })}
			>
				<FiRefreshCw />
			</button>
		),
		"host:term-cmd-new": (
			<button
				type="button"
				className="panel-new"
				title={termLabel("host:term-cmd-new", t("newCommand"))}
				onClick={startNew}
			>
				<FiPlus />
			</button>
		),
		"host:term-tab-new": (
			<button
				type="button"
				className="panel-new"
				title={termLabel("host:term-tab-new", t("newTerminal"))}
				onClick={openShell}
			>
				<FiPlus />
			</button>
		),
	};

	const runningCount = chat.terminals.filter((item) => item.running).length;

	const commandsBody = editing ? (
		<div className="cmd-form">
			<label htmlFor="cmd-name">{t("name")}</label>
			<input
				id="cmd-name"
				className="cmd-input"
				value={draft.name}
				placeholder={t("exampleName")}
				autoFocus={shouldAutoFocus()}
				onChange={(e) => setDraft({ ...draft, name: e.target.value })}
			/>
			<label htmlFor="cmd-command">{t("command")}</label>
			<input
				id="cmd-command"
				className="cmd-input"
				value={draft.command}
				placeholder={t("exampleCommand")}
				onChange={(e) => setDraft({ ...draft, command: e.target.value })}
				onKeyDown={(e) => {
					if (e.key === "Enter" && !e.nativeEvent.isComposing) {
						saveDraft();
					}
				}}
			/>
			<label htmlFor="cmd-cwd">
				{t("directory")} <span className="cmd-hint">{t("cwdHint")}</span>
			</label>
			<input
				id="cmd-cwd"
				className="cmd-input"
				value={draft.cwd}
				placeholder="${pwd}"
				onChange={(e) => setDraft({ ...draft, cwd: e.target.value })}
				onKeyDown={(e) => {
					if (e.key === "Enter" && !e.nativeEvent.isComposing) {
						saveDraft();
					}
				}}
			/>
			<div className="cmd-form-actions">
				<button type="button" className="btn" onClick={cancelEdit}>
					{t("cancel")}
				</button>
				<button
					type="button"
					className="btn primary"
					disabled={!draft.name.trim() || !draft.command.trim()}
					onClick={saveDraft}
				>
					{t("save")}
				</button>
			</div>
		</div>
	) : (
		<>
			{chat.commands.length === 0 && <div className="panel-empty">{t("noCommands")}</div>}
			{chat.commands.map((c, i) => (
				<div key={i} className="cmd-item">
					<button type="button" className="cmd-run" title={t("clickToRun")} onClick={() => runCommand(c)}>
						<FiPlay />
					</button>
					<button type="button" className="cmd-main" title={t("clickToRun")} onClick={() => runCommand(c)}>
						<span className="cmd-name">{c.name}</span>
						<span className="cmd-command">{c.command}</span>
						{c.cwd && <span className="cmd-cwd">{c.cwd}</span>}
					</button>
					<button type="button" className="cmd-act" title={t("edit")} onClick={() => startEdit(i)}>
						<FiEdit2 />
					</button>
					<button
						type="button"
						className={`cmd-act del ${confirmDel === i ? "confirm" : ""}`}
						title={t("delete")}
						onClick={() => requestDelete(i)}
					>
						{confirmDel === i ? t("confirmQ") : <FiTrash2 />}
					</button>
				</div>
			))}
		</>
	);

	return (
		<div className="terminal-view">
			<div
				className="term-main"
				ref={mainRef}
				style={{ "--term-cmd-w": `${Math.round(railWidth)}px` } as CSSProperties}
			>
				{cmdRailOpen && (
					<>
						<aside className="term-cmd-rail term-commands" aria-label={t("commands")}>
							<div className="panel-header term-cmd-head">
								<span className="panel-title">{t("commands")}</span>
								<div className="panel-header-actions">
									{renderMergedToolbar(
										termZone(["host:term-cmd-refresh", "host:term-cmd-new"], false),
										termHostNodes,
										onUiAction,
									)}
								</div>
							</div>
							<div className="panel-body term-cmd-body">{commandsBody}</div>
						</aside>
						<div
							className="term-cmd-grip resize-handle"
							role="separator"
							aria-orientation="vertical"
							title={t("dragToResize")}
							onPointerDown={onRailGripDown}
							onDoubleClick={() => setRailWidth(RAIL_DEFAULT_W)}
						/>
					</>
				)}
				<div className="term-panes">
					<div className="td-head">
						<div className="td-tabs">
							{userTabs.map(renderTab)}
							{agentTabs.length > 0 && (
								<>
									<button
										type="button"
										className={`td-group ${aiBashOpen ? "" : "closed"}`}
										title={t("aiBashGroup")}
										onClick={() => setAiBashOpen((v) => !v)}
									>
										<span className="td-caret">
											<FiChevronDown />
										</span>
										<span>{t("aiBashGroup")}</span>
										<span className="td-count">{agentTabs.length}</span>
									</button>
									{aiBashOpen && agentTabs.map(renderTab)}
								</>
							)}
							{chat.terminals.length === 0 && <span className="td-empty-hint">{t("noTerminal")}</span>}
						</div>
						<div className="td-sep" />
						{renderMergedToolbar(termZone(["host:term-tab-new"], true), termHostNodes, onUiAction)}
						<div className="td-actions">
							{runningCount > 0 && (
								<span className="td-badge">
									<span className="td-tab-dot run" />
									{runningCount}
								</span>
							)}
							<button
								type="button"
								className={`icon-btn term-cmd-toggle${cmdRailOpen ? " on" : ""}`}
								title={t("commands")}
								aria-pressed={cmdRailOpen}
								onClick={() => setCmdRailOpen((v) => !v)}
							>
								<FiMenu />
							</button>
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
					<div className="term-body" ref={termBodyRef}>
						{chat.terminals.length === 0 ? (
							<div className="term-empty">
								<FiTerminal className="term-empty-icon" />
								<div className="term-empty-title">{t("builtinTerminal")}</div>
								<div className="term-empty-sub">{t("termEmptySub")}</div>
							</div>
						) : (
							chat.terminals.map((tab) => {
								const key = tabKey(tab);
								return (
									<TermXterm
										key={key}
										ownerKind={tab.ownerKind ?? "client"}
										conversationId={tab.conversationId}
										terminalId={tab.id}
										command={tab.command}
										cwd={tab.cwd}
										title={tab.title}
										agentBash={tab.agentBash}
										active={key === activeId}
										running={tab.running}
										exitCode={tab.exitCode}
										register={terminal.register}
										onReady={(h) => {
											if (h) termHandlesRef.current[key] = h;
											else delete termHandlesRef.current[key];
										}}
										onContextRequest={(request) =>
											setTermMenu({ kind: "output", ...request, terminalId: tab.id, title: tab.title })
										}
									/>
								);
							})
						)}
					</div>
					{/* 移动端终端复制/选择浮层（Portal 挂载到 body，避免被底部抽屉层叠上下文锁在顶栏之下） */}
					{copyModalText !== null &&
						createPortal(
							<div
								className="term-copy-modal-backdrop"
								style={{
									position: "fixed",
									inset: 0,
									zIndex: copyModalZIndex,
									background: "rgba(0, 0, 0, 0.55)",
									display: "flex",
									flexDirection: "column",
									padding: "max(12px, env(safe-area-inset-top)) 12px max(12px, env(safe-area-inset-bottom)) 12px",
								}}
								onClick={() => setCopyModalText(null)}
							>
								<div
									className="term-copy-modal"
									style={{
										flex: 1,
										minHeight: 0,
										display: "flex",
										flexDirection: "column",
										background: "var(--bg, #ffffff)",
										color: "var(--fg, #111827)",
										borderRadius: "10px",
										overflow: "hidden",
										border: "1px solid var(--border, #d1d5db)",
									}}
									onClick={(e) => e.stopPropagation()}
								>
									<div
										style={{
											display: "flex",
											alignItems: "center",
											justifyContent: "space-between",
											gap: "8px",
											padding: "8px 12px",
											borderBottom: "1px solid var(--border, #e5e7eb)",
										}}
									>
										<span
											style={{
												fontSize: "13px",
												fontWeight: 600,
												minWidth: 0,
												overflow: "hidden",
												textOverflow: "ellipsis",
												whiteSpace: "nowrap",
											}}
										>
											{t("terminalLongPressHint")}
										</span>
										<div style={{ display: "flex", gap: "6px", flexShrink: 0 }}>
											<button
												type="button"
												className="btn"
												style={{ padding: "4px 10px", fontSize: "12px", whiteSpace: "nowrap" }}
												onClick={selectAllTermText}
											>
												{t("terminalSelectAll")}
											</button>
											<button
												type="button"
												className="btn primary"
												style={{ padding: "4px 10px", fontSize: "12px", whiteSpace: "nowrap" }}
												onClick={() => void copyAllTermText()}
											>
												{copyDone ? t("copied") : t("terminalCopyAll")}
											</button>
											<button
												type="button"
												className="btn"
												style={{ padding: "4px 10px", fontSize: "12px", whiteSpace: "nowrap" }}
												onClick={() => setCopyModalText(null)}
											>
												{t("close")}
											</button>
										</div>
									</div>
									<pre
										ref={copyTextRef}
										style={{
											flex: 1,
											minHeight: 0,
											margin: 0,
											width: "100%",
											boxSizing: "border-box",
											padding: "10px 12px",
											overflowY: "auto",
											whiteSpace: "pre-wrap",
											wordBreak: "break-all",
											background: "transparent",
											color: "inherit",
											fontFamily: '"SF Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace',
											fontSize: "13px",
											lineHeight: "1.45",
											userSelect: "text",
											WebkitUserSelect: "text",
											WebkitTouchCallout: "default",
											touchAction: "pan-y",
										}}
									>
										{copyModalText || t("terminalEmptyOutput")}
									</pre>
								</div>
							</div>,
							document.body,
						)}
					{/* 移动端终端辅助键工具栏 */}
					{activeTerm && (
						<div
							className="term-mobile-keys"
							style={kbPad > 0 ? { marginBottom: kbPad } : undefined}
							role="toolbar"
							aria-label="Terminal function keys"
						>
							<button
								type="button"
								className="term-key-btn"
								title={t("terminalKeyboard")}
								onMouseDown={(e) => e.preventDefault()}
								onClick={toggleTermKb}
							>
								⌨
							</button>
							<button
								type="button"
								className="term-key-btn"
								title={t("terminalPaste")}
								onMouseDown={handleAuxKeyPointerDown}
								onClick={() => void pasteToTerm()}
							>
								{t("terminalPaste")}
							</button>
							<button
								type="button"
								className="term-key-btn"
								title={t("terminalSelectCopy")}
								onMouseDown={handleAuxKeyPointerDown}
								onClick={() => void openTermCopy()}
							>
								{t("copy")}
							</button>
							{TERM_KEYS.map((k) => (
								<button
									key={k.label}
									type="button"
									className={`term-key-btn${k.mod && keyMods[k.mod] ? " is-active" : ""}`}
									aria-pressed={k.mod ? Boolean(keyMods[k.mod]) : undefined}
									onMouseDown={handleAuxKeyPointerDown}
									onClick={() => {
										if (k.mod) {
											const mod = k.mod;
											setKeyMods((m) => ({ ...m, [mod]: !m[mod] }));
										} else if (k.data) {
											sendTermKey(k.data);
										}
									}}
								>
									{k.label}
								</button>
							))}
						</div>
					)}
				</div>
			</div>
			{termMenu && (
				<TerminalContextMenu
					x={termMenu.x}
					y={termMenu.y}
					entries={termMenuEntries}
					onSelect={onTermMenuSelect}
					onClose={() => setTermMenu(null)}
				/>
			)}
		</div>
	);
}
