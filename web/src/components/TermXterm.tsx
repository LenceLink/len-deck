import { useEffect, useRef, type MouseEvent as ReactMouseEvent } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import type { CommandDef } from "../types";
import { buildTermTheme, THEME_CHANGE_EVENT } from "../theme";
import { shouldStartTouchScroll, touchWheelDeltaY } from "../term-touch";
import { useI18n } from "../i18n";
import { appSend } from "../app-globals";
import type { TerminalOwnerKind } from "../terminal-bridge";
import { terminalQuoteText, terminalViewportText } from "../terminal-quote";

function stripExitBanner(data: string): { clean: string; exitCode: number | null } {
	let exitCode: number | null = null;
	const clean = data
		.replace(/\r?\n?\[pi-term-exit:(-?\d+)\]\r?\n?/g, (_, c: string) => {
			exitCode = Number(c);
			return "\r\n";
		})
		.replace(/\r?\n?\x1b\[90m\[(?:进程已退出，退出码 |Process exited with code )-?\d+\]\x1b\[0m\r?\n?/g, "\r\n");
	return { clean, exitCode };
}

export interface TermXtermHandle {
	focus(): void;
	getSelection(): string;
	getText(): string;
}

/** 右键菜单要的东西：光标位置 + 待引用正文 + 正文是选中还是整屏。 */
export interface TermContextRequest {
	x: number;
	y: number;
	text: string;
	fromSelection: boolean;
}

interface TermXtermProps {
	conversationId: string;
	terminalId: string;
	command?: CommandDef;
	cwd: string;
	title?: string;
	agentBash?: boolean;
	ownerKind?: TerminalOwnerKind;
	active: boolean;
	onReady?: (handle: TermXtermHandle | null) => void;
	onContextRequest?: (request: TermContextRequest) => void;
	running?: boolean;
	exitCode?: number | null;
	register: (
		conversationId: string,
		id: string,
		writer: { write(data: string): void; dispose(): void; reset?(): void },
		ownerKind?: TerminalOwnerKind,
	) => () => void;
}

export function TermXterm({
	conversationId,
	terminalId,
	ownerKind = "client",
	active,
	running,
	exitCode,
	register,
	onReady,
	onContextRequest,
}: TermXtermProps) {
	const containerRef = useRef<HTMLDivElement>(null);
	const termRef = useRef<{ term: Terminal; fit: FitAddon } | null>(null);
	const onReadyRef = useRef(onReady);
	onReadyRef.current = onReady;
	const onContextRequestRef = useRef(onContextRequest);
	onContextRequestRef.current = onContextRequest;
	const routeConversationId = ownerKind === "conversation" ? conversationId : "";

	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;

		const term = new Terminal({
			theme: buildTermTheme(),
			fontFamily: '"SF Mono", "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace',
			fontSize: 13,
			cursorBlink: true,
			scrollback: 8000,
		});
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.open(container);
		termRef.current = { term, fit };
		onReadyRef.current?.({
			focus: () => term.focus(),
			getSelection: () => (term.hasSelection() ? term.getSelection() : ""),
			getText: () => {
				const buf = term.buffer.active;
				const lines: string[] = [];
				for (let i = 0; i < buf.length; i++) {
					const line = buf.getLine(i);
					if (!line) continue;
					const text = line.translateToString(true);
					if (line.isWrapped && lines.length > 0) {
						lines[lines.length - 1] += text;
					} else {
						lines.push(text);
					}
				}
				while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
				return lines.join("\n");
			},
		});
		if (active && !window.matchMedia?.("(pointer: coarse)").matches) term.focus();

		const onThemeChange = () => {
			term.options.theme = buildTermTheme();
		};
		window.addEventListener(THEME_CHANGE_EVENT, onThemeChange);

		term.attachCustomKeyEventHandler((event) => {
			if (event.type !== "keydown") return true;
			const key = event.key?.toLowerCase();
			if ((event.ctrlKey || event.metaKey) && key === "v") {
				return false;
			}
			if (event.ctrlKey && !event.shiftKey && !event.altKey && key === "c") {
				if (term.hasSelection()) {
					const ta = term.textarea;
					if (ta) {
						ta.value = term.getSelection();
						ta.select();
					}
					return false;
				}
			}
			return true;
		});

		let displayDisposed = false;
		let disposeTimer: ReturnType<typeof setTimeout> | undefined;

		const unregister = register(
			conversationId,
			terminalId,
			{
				write: (data) => term.write(stripExitBanner(data).clean),
				reset: () => {
					// xterm parses writes asynchronously, so calling reset() inline would run it
					// before output still sitting in the write queue. Queue an empty write and
					// reset from its callback: earlier output is parsed (and then dropped) first,
					// later output lands below the replayed history, and the real scrollback is
					// cleared by RIS instead of staying above the replay.
					term.write("", () => term.reset());
				},
				dispose: () => disposeDisplay(),
			},
			typeof ownerKind === "undefined" ? "client" : ownerKind,
		);

		const disposeDisplay = () => {
			if (displayDisposed) return;
			displayDisposed = true;
			clearTimeout(disposeTimer);
			term.dispose();
			if (termRef.current?.term === term) termRef.current = null;
		};

		const sendDims = () => {
			const container = containerRef.current;
			if (!container || container.offsetWidth <= 0 || container.offsetHeight <= 0) return;
			try {
				fit.fit();
				appSend({
					type: "terminal_resize",
					terminalId,
					conversationId: routeConversationId,
					ownerKind,
					cols: term.cols,
					rows: term.rows,
				});
			} catch {}
		};

		const raf = requestAnimationFrame(() => {
			try {
				fit.fit();
			} catch {}
			appSend({
				type: "terminal_attach",
				terminalId,
				conversationId: routeConversationId,
				ownerKind,
				cols: term.cols,
				rows: term.rows,
			});
		});

		const onData = term.onData((data) => {
			appSend({ type: "terminal_input", terminalId, conversationId: routeConversationId, ownerKind, data });
		});

		const termEl = term.element;
		let touchId: number | null = null;
		let touchStartX = 0;
		let touchStartY = 0;
		let touchLastY = 0;
		let touchLastTime = 0;
		let touchVelocity = 0;
		let momentumRaf: number | null = null;
		let touchScrolling = false;
		let longPressTimer: number | null = null;
		let longPressFired = false;
		const stopMomentum = () => {
			if (momentumRaf !== null) {
				cancelAnimationFrame(momentumRaf);
				momentumRaf = null;
			}
			touchVelocity = 0;
		};
		const clearLongPress = () => {
			if (longPressTimer !== null) {
				window.clearTimeout(longPressTimer);
				longPressTimer = null;
			}
		};
		const onTouchStart = (e: TouchEvent) => {
			stopMomentum();
			clearLongPress();
			longPressFired = false;
			if (e.touches.length !== 1) {
				touchId = null;
				touchScrolling = false;
				return;
			}
			const t = e.touches[0];
			touchId = t.identifier;
			touchStartX = t.clientX;
			touchStartY = t.clientY;
			touchLastY = t.clientY;
			touchLastTime = performance.now();
			touchVelocity = 0;
			touchScrolling = false;
			const cx = t.clientX;
			const cy = t.clientY;
			// 移动端长按 480ms 弹出终端上下文菜单（引用/复制）
			longPressTimer = window.setTimeout(() => {
				longPressTimer = null;
				if (touchId === null || touchScrolling) return;
				const send = onContextRequestRef.current;
				if (!send) return;
				const selection = term.getSelection();
				const fromSelection = selection.trim().length > 0;
				const buffer = term.buffer.active;
				const text = terminalQuoteText(
					fromSelection
						? selection
						: terminalViewportText({
								rows: term.rows,
								viewportY: buffer.viewportY,
								line: (y) => buffer.getLine(y)?.translateToString(true) ?? "",
							}),
				);
				if (!text) return;
				longPressFired = true;
				try {
					navigator.vibrate?.(15);
				} catch {}
				send({ x: cx, y: cy, text, fromSelection });
			}, 480);
		};
		const onTouchMove = (e: TouchEvent) => {
			if (touchId === null || e.touches.length !== 1) return;
			const t = e.touches[0];
			if (t.identifier !== touchId) return;
			if (Math.hypot(t.clientX - touchStartX, t.clientY - touchStartY) > 10) clearLongPress();
			if (!touchScrolling) {
				if (!shouldStartTouchScroll(t.clientX - touchStartX, t.clientY - touchStartY)) return;
				touchScrolling = true;
			}
			e.preventDefault();
			const now = performance.now();
			const dt = Math.max(1, now - touchLastTime);
			const deltaY = touchWheelDeltaY(touchLastY, t.clientY);
			touchLastY = t.clientY;
			touchLastTime = now;
			if (deltaY === 0) return;
			// 低通平滑瞬时速度（px/ms），供松手后惯性滑行使用
			const instVel = deltaY / dt;
			touchVelocity = touchVelocity * 0.4 + instVel * 0.6;
			const viewport = container.querySelector<HTMLElement>(".xterm-viewport");
			if (viewport && viewport.scrollHeight > viewport.clientHeight) {
				viewport.scrollTop += deltaY;
				return;
			}
			if (typeof WheelEvent === "undefined") return;
			const wheelTarget = viewport ?? termEl;
			wheelTarget?.dispatchEvent(
				new WheelEvent("wheel", {
					bubbles: true,
					cancelable: true,
					deltaY,
					deltaMode: 0,
					clientX: t.clientX,
					clientY: t.clientY,
				}),
			);
		};
		const onTouchEnd = (e: TouchEvent) => {
			clearLongPress();
			if (touchId === null) return;
			const wasScrolling = touchScrolling;
			const wasLongPress = longPressFired;
			touchId = null;
			touchScrolling = false;
			longPressFired = false;
			if (e.touches.length > 0) return;
			// 滑动松手后，若有明显初速度则在 .xterm-viewport 上执行惯性衰减滚动
			if (wasScrolling && Math.abs(touchVelocity) > 0.15) {
				const viewport = container.querySelector<HTMLElement>(".xterm-viewport");
				if (viewport && viewport.scrollHeight > viewport.clientHeight) {
					let vel = Math.max(-4, Math.min(4, touchVelocity)) * 16;
					const step = () => {
						const prevTop = viewport.scrollTop;
						viewport.scrollTop += vel;
						vel *= 0.93;
						if (Math.abs(vel) < 0.4 || viewport.scrollTop === prevTop) {
							momentumRaf = null;
							return;
						}
						momentumRaf = requestAnimationFrame(step);
					};
					momentumRaf = requestAnimationFrame(step);
				}
			}
			touchVelocity = 0;
			// 移动端轻点终端区域（非滑动翻页、非长按菜单）时，在同步用户手势内聚焦 xterm 隐藏输入框以唤起软键盘
			if (!wasScrolling && !wasLongPress) {
				term.focus();
				term.textarea?.focus();
			}
		};
		const onTouchCancel = () => {
			stopMomentum();
			clearLongPress();
			touchId = null;
			touchScrolling = false;
			longPressFired = false;
		};
		termEl?.addEventListener("touchstart", onTouchStart, { passive: true });
		termEl?.addEventListener("touchmove", onTouchMove, { passive: false });
		termEl?.addEventListener("touchend", onTouchEnd);
		termEl?.addEventListener("touchcancel", onTouchCancel);

		let ro: ResizeObserver | null = null;
		if (typeof ResizeObserver !== "undefined") {
			ro = new ResizeObserver(() => {
				if (container.offsetWidth > 0 && container.offsetHeight > 0) {
					sendDims();
				}
			});
			ro.observe(container);
		}

		return () => {
			onReadyRef.current?.(null);
			stopMomentum();
			if (longPressTimer) {
				clearTimeout(longPressTimer);
				longPressTimer = null;
			}
			cancelAnimationFrame(raf);
			onData.dispose();
			termEl?.removeEventListener("touchstart", onTouchStart);
			termEl?.removeEventListener("touchmove", onTouchMove);
			termEl?.removeEventListener("touchend", onTouchEnd);
			termEl?.removeEventListener("touchcancel", onTouchCancel);
			window.removeEventListener(THEME_CHANGE_EVENT, onThemeChange);
			ro?.disconnect();
			unregister();
			term.write("", disposeDisplay);
			disposeTimer = setTimeout(disposeDisplay, 5000);
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [routeConversationId, ownerKind, terminalId, register]);

	useEffect(() => {
		if (!active) return;
		const raf = requestAnimationFrame(() => {
			const inst = termRef.current;
			const container = containerRef.current;
			if (!inst) return;
			if (container && container.offsetWidth > 0 && container.offsetHeight > 0) {
				try {
					inst.fit.fit();
					appSend({
						type: "terminal_resize",
						terminalId,
						conversationId: routeConversationId,
						ownerKind,
						cols: inst.term.cols,
						rows: inst.term.rows,
					});
				} catch {}
			}
			if (!window.matchMedia?.("(pointer: coarse)").matches) {
				inst.term.focus();
			}
		});
		return () => cancelAnimationFrame(raf);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [active]);

	const { t } = useI18n();
	const lastRunning = useRef<boolean | undefined>(undefined);
	useEffect(() => {
		if (running === lastRunning.current) return;
		lastRunning.current = running;
		if (running !== false) return;
		const inst = termRef.current;
		if (!inst) return;
		inst.term.write(`\r\n\x1b[90m${t("exitBanner", { code: exitCode ?? "" })}\x1b[0m\r\n`);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [running, terminalId, exitCode]);

	const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
		const inst = termRef.current;
		const send = onContextRequestRef.current;
		if (!inst || !send) return;
		const selection = inst.term.getSelection();
		const fromSelection = selection.trim().length > 0;
		const buffer = inst.term.buffer.active;
		const text = terminalQuoteText(
			fromSelection
				? selection
				: terminalViewportText({
						rows: inst.term.rows,
						viewportY: buffer.viewportY,
						line: (y) => buffer.getLine(y)?.translateToString(true) ?? "",
					}),
		);
		// 空终端（或选中的只有空白）没什么可引用的：留着浏览器原生菜单。
		if (!text) return;
		event.preventDefault();
		send({ x: event.clientX, y: event.clientY, text, fromSelection });
	};

	return <div ref={containerRef} className={`term-xterm ${active ? "" : "hidden"}`} onContextMenu={onContextMenu} />;
}
