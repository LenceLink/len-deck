import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FiCheckCircle, FiCopy, FiX } from "react-icons/fi";
import type { Translate } from "../i18n";
import type { UiMessage } from "../types";
import { messagePlainText } from "../copy-text";
import { copyTextToClipboard } from "../use-copy-feedback";
import { Markdown } from "./Markdown";

export interface MessageSelectOverlayProps {
	message: UiMessage;
	wholeMarkdown: string;
	t: Translate;
	onClose: () => void;
}

/** 复制文本浮层（原 Message.tsx 内联 portal 原样抽离；自身持有纯文本/Markdown 切换与复制态）。 */
export function MessageSelectOverlay({ message, wholeMarkdown, t, onClose }: MessageSelectOverlayProps) {
	const [mode, setMode] = useState<"plain" | "markdown">("plain");
	const [copied, setCopied] = useState(false);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	useEffect(() => {
		// 切换为主文档流滚动，避开 Android Chrome 在 fixed 局部滚动容器内拖选丢失选区的问题
		document.documentElement.classList.add("msg-select-open");
		window.scrollTo(0, 0);
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") onCloseRef.current();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("keydown", onKeyDown);
			document.documentElement.classList.remove("msg-select-open");
			window.scrollTo(0, 0);
		};
	}, []);

	return createPortal(
		<div
			className="msg-select-overlay"
			role="dialog"
			aria-modal="true"
			aria-label={t("selectText")}
			// 复制浮层虽挂在 body，但 portal 事件仍会沿 React 树冒泡到 .messages 的滚动手势；
			// 不阻断会把长按拖选误判成聊天列表滚动，导致选区中断。
			onTouchStart={(e) => e.stopPropagation()}
			onTouchMove={(e) => e.stopPropagation()}
			onTouchEnd={(e) => e.stopPropagation()}
			onTouchCancel={(e) => e.stopPropagation()}
			onPointerDown={(e) => e.stopPropagation()}
			onWheel={(e) => e.stopPropagation()}
			onContextMenu={(e) => e.stopPropagation()}
		>
			<div className="msg-select-header">
				<div className="msg-select-tabs" role="tablist">
					<button
						type="button"
						role="tab"
						aria-selected={mode === "plain"}
						className={`msg-select-tab${mode === "plain" ? " active" : ""}`}
						onClick={() => setMode("plain")}
					>
						{t("selectTextPlain")}
					</button>
					<button
						type="button"
						role="tab"
						aria-selected={mode === "markdown"}
						className={`msg-select-tab${mode === "markdown" ? " active" : ""}`}
						onClick={() => setMode("markdown")}
					>
						{t("selectTextMarkdown")}
					</button>
				</div>
				<div className="msg-select-actions">
					<button
						type="button"
						className="msg-select-btn"
						onClick={() => {
							const content = mode === "plain" ? messagePlainText(message.content).trim() : wholeMarkdown.trim();
							void copyTextToClipboard(content).then((ok) => {
								if (!ok) return;
								setCopied(true);
								window.setTimeout(() => setCopied(false), 1500);
							});
						}}
					>
						{copied ? <FiCheckCircle /> : <FiCopy />}
						<span>{copied ? t("copied") : t("selectTextCopyAll")}</span>
					</button>
					<button
						type="button"
						className="msg-select-close"
						aria-label={t("close")}
						title={t("close")}
						onClick={onClose}
					>
						<FiX />
					</button>
				</div>
			</div>
			<div className="msg-select-body">
				{mode === "markdown" ? (
					<div className="msg-select-content msg-select-content-md">
						<Markdown text={wholeMarkdown.trim()} />
					</div>
				) : (
					<div className="msg-select-content">{messagePlainText(message.content).trim()}</div>
				)}
			</div>
		</div>,
		document.body,
	);
}
