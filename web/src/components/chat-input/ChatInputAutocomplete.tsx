// 输入框补全浮层：/ 命令候选、@ 引用候选项列表，以及斜杠命令帮助弹窗。
// 从 ChatInput.tsx 抽离，仅负责渲染与候选高亮，接受/插入等动作仍由主组件回调处理。
import type { RefObject } from "react";
import { useT } from "../../i18n";
import type { AtHit } from "../../at-mention";
import type { SlashCommandInfo } from "../../types";

type ComposerMenu =
	{ kind: "slash"; items: SlashCommandInfo[] } | { kind: "at"; start: number; end: number; items: AtHit[] };

export function ChatInputAutocomplete({
	menu,
	menuIndex,
	setMenuIndex,
	onAccept,
	onClose,
	groupDevices,
	groupConversationError,
	menuRef,
	sourceLabel,
	slashDesc,
	slashHint,
}: {
	menu: ComposerMenu;
	menuIndex: number;
	setMenuIndex: (index: number) => void;
	onAccept: (item?: SlashCommandInfo | AtHit) => void;
	onClose: () => void;
	groupDevices?: boolean;
	groupConversationError?: string;
	menuRef: RefObject<HTMLDivElement | null>;
	/** 来源标签（由主组件按当前语言计算）。 */
	sourceLabel: Record<SlashCommandInfo["source"], string>;
	slashDesc: (c: SlashCommandInfo) => string;
	slashHint: (c: SlashCommandInfo) => string;
}) {
	const t = useT();
	const renderSlashRows = () => {
		if (menu.kind !== "slash") return null;
		return menu.items.map((c, i) => (
			<button
				type="button"
				key={c.name}
				className={`slash-item${i === menuIndex ? " active" : ""}`}
				onMouseEnter={() => setMenuIndex(i)}
				onClick={() => onAccept(c)}
			>
				<span className="slash-name">/{c.name}</span>
				<span className={`slash-source ${c.source}`}>{sourceLabel[c.source]}</span>
				<span className="slash-desc">
					{slashDesc(c)}
					{c.argumentHint && <span className="slash-hint">{slashHint(c)}</span>}
				</span>
			</button>
		));
	};
	const renderAtRows = () => {
		if (menu.kind !== "at") return null;
		return menu.items.map((h, i) => (
			<button
				type="button"
				key={`${h.providerId}:${h.title}:${i}`}
				className={`slash-item${i === menuIndex ? " active" : ""}`}
				onMouseEnter={() => setMenuIndex(i)}
				onClick={() => onAccept(h)}
				title={groupDevices ? h.title : (h.hint ?? h.title)}
			>
				<span className="slash-name">@{h.title}</span>
				<span className={`slash-source ${h.providerId === "host:skills" ? "skill" : "plugin"}`}>{h.providerLabel}</span>
				{h.hint && !groupDevices && <span className="slash-desc">{h.hint}</span>}
			</button>
		));
	};
	return (
		<div
			className="slash-menu"
			role="listbox"
			ref={menuRef}
			aria-label={menu.kind === "slash" ? t("slashCommands") : t("atMentions")}
			data-menu-kind={menu.kind}
		>
			<div className="slash-menu-hint">
				<span>{menu.kind === "slash" ? t("slashMenuHint") : t("atMenuHint")}</span>
				<button type="button" className="slash-menu-close" onClick={onClose}>
					Esc
				</button>
			</div>
			{menu.kind === "slash" ? renderSlashRows() : renderAtRows()}
			{groupDevices && menu.kind === "at" && groupConversationError && (
				<div className="slash-desc" role="status">
					{groupConversationError}
				</div>
			)}
		</div>
	);
}

export function ChatInputSlashHelp({
	showHelp,
	helpWidth,
	onClose,
	allSlashCommands,
	sourceLabel,
	slashDesc,
	slashHint,
}: {
	showHelp: boolean;
	helpWidth?: number;
	onClose: () => void;
	allSlashCommands: SlashCommandInfo[];
	sourceLabel: Record<SlashCommandInfo["source"], string>;
	slashDesc: (c: SlashCommandInfo) => string;
	slashHint: (c: SlashCommandInfo) => string;
}) {
	const t = useT();
	if (!showHelp) return null;
	return (
		<div className="modal-backdrop" onClick={onClose}>
			<div
				className="slash-help"
				style={helpWidth ? { width: helpWidth } : undefined}
				onClick={(e) => e.stopPropagation()}
			>
				<div className="slash-help-head">
					<span>⚡ {t("slashHelpTitle")}</span>
					<button type="button" className="btn" onClick={onClose}>
						{t("close")}
					</button>
				</div>
				<div className="slash-help-body">
					{allSlashCommands.length === 0 ? (
						<div className="slash-help-empty">{t("slashLoading")}</div>
					) : (
						allSlashCommands.map((c) => (
							<div className="slash-help-row" key={c.name}>
								<span className="slash-help-cmd">/{c.name}</span>
								<span className={`slash-source ${c.source}`}>{sourceLabel[c.source]}</span>
								<span className="slash-help-desc">
									{slashDesc(c)}
									{c.argumentHint && <span className="slash-hint">{slashHint(c)}</span>}
								</span>
							</div>
						))
					)}
				</div>
			</div>
		</div>
	);
}
