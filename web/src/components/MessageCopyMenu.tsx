import type { Dispatch, ReactNode, RefObject, SetStateAction, CSSProperties } from "react";
import { createPortal } from "react-dom";
import { FiCheckCircle, FiChevronDown, FiCopy } from "react-icons/fi";
import type { Translate } from "../i18n";
import type { UiMessage } from "../types";
import { MessageActionButton } from "./MessageActionTooltip";
import { MessageSelectOverlay } from "./MessageSelectOverlay";

export interface MessageCopyMenuItem {
	readonly id: string;
	readonly label: string;
	readonly icon: ReactNode;
}

export interface MessageCopyMenuProps {
	t: Translate;
	activeItems: readonly MessageCopyMenuItem[];
	copyState: { id: string; ok: boolean } | null;
	copyDropdownOpen: boolean;
	setCopyDropdownOpen: Dispatch<SetStateAction<boolean>>;
	copyGroupRef: RefObject<HTMLDivElement | null>;
	copyPanel: { panelRef: RefObject<HTMLDivElement | null>; style: CSSProperties };
	doWholeCopy: (id: string) => void | Promise<void>;
	selectTextOpen: boolean;
	setSelectTextOpen: Dispatch<SetStateAction<boolean>>;
	message: UiMessage;
	wholeMarkdown: string;
}

/** 消息复制下拉按钮与文本选择浮层（纯展示抽离，状态仍由 Message 持有以保持右键菜单共享）。 */
export function MessageCopyMenu({
	t,
	activeItems,
	copyState,
	copyDropdownOpen,
	setCopyDropdownOpen,
	copyGroupRef,
	copyPanel,
	doWholeCopy,
	selectTextOpen,
	setSelectTextOpen,
	message,
	wholeMarkdown,
}: MessageCopyMenuProps) {
	const active = copyState !== null;
	const ok = copyState?.ok;
	const isFailed = active && !ok;

	return (
		<div ref={copyGroupRef} className={`msg-copy-group${copyDropdownOpen ? " has-open-dropdown" : ""}`}>
			<MessageActionButton
				type="button"
				className={`msg-action msg-copy-main-btn${ok ? " msg-copy-success" : ""}`}
				title={ok ? t("copied") : isFailed ? t("copyFailed") : t("copyMarkdown")}
				aria-label={t("copyMarkdown")}
				onClick={() => void doWholeCopy("host:msg-copy-markdown")}
			>
				{ok ? <FiCheckCircle /> : <FiCopy />}
				<span className="msg-action-label">{ok ? t("copied") : t("copy")}</span>
			</MessageActionButton>
			<MessageActionButton
				type="button"
				className={`msg-action msg-copy-caret-btn${copyDropdownOpen ? " active" : ""}`}
				title={t("moreCopyOptions")}
				aria-label={t("moreCopyOptions")}
				aria-expanded={copyDropdownOpen}
				onClick={(e) => {
					e.stopPropagation();
					setCopyDropdownOpen((prev) => !prev);
				}}
			>
				<FiChevronDown className={`msg-copy-caret-icon${copyDropdownOpen ? " open" : ""}`} />
			</MessageActionButton>
			{copyDropdownOpen &&
				createPortal(
					<div ref={copyPanel.panelRef} style={copyPanel.style} className="msg-copy-dropdown" role="menu">
						{activeItems.map((item) => (
							<MessageActionButton
								key={item.id}
								type="button"
								className="msg-copy-menu-item"
								title={item.label}
								role="menuitem"
								onClick={() => {
									setCopyDropdownOpen(false);
									void doWholeCopy(item.id);
								}}
							>
								{item.icon}
								<span>{item.label}</span>
							</MessageActionButton>
						))}
					</div>,
					document.body,
				)}
			{selectTextOpen && (
				<MessageSelectOverlay
					message={message}
					wholeMarkdown={wholeMarkdown}
					t={t}
					onClose={() => setSelectTextOpen(false)}
				/>
			)}
		</div>
	);
}
