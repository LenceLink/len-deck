import { useState } from "react";
import { FiEdit3, FiPlus, FiSend, FiTrash2 } from "react-icons/fi";
import { useT } from "../../i18n";
import type { UiSettingsState } from "../../types";
import { quickPhraseDefaults } from "../../quick-phrases";
import { HintTip } from "../HintTip";
import { ToggleRow, type SettingsPatch } from "./SettingsShared";

export interface QuickRepliesTabProps {
	settings: UiSettingsState;
	setPartial: (patch: SettingsPatch) => void;
}

/** 快捷短语 / 回复设置（原 SettingsModal 的 tab === "quick"）。 */
export function QuickRepliesTab({ settings, setPartial }: QuickRepliesTabProps) {
	const t = useT();
	const [quickNew, setQuickNew] = useState("");
	const [quickEdit, setQuickEdit] = useState<{ index: number; value: string } | null>(null);

	// 结束编辑：空值或未改动则只退出编辑态，否则写回改后的整条数组
	const commitQuickEdit = () => {
		if (!quickEdit) return;
		const v = quickEdit.value.trim();
		const i = quickEdit.index;
		setQuickEdit(null);
		if (!v || v === settings.quickPhrases[i]) return;
		const next = [...settings.quickPhrases];
		next[i] = v;
		setPartial({ quickPhrases: next });
	};

	return (
		<div className="set-section">
			<div className="set-section-title">
				<FiSend className="set-section-icon" />
				{t("quickPhrases")}
				<HintTip text={t("quickPhrasesDesc")} />
				<span className="set-count">{settings.quickPhrases.length}</span>
			</div>
			<ToggleRow
				title={t("quickPhrasesEnabled")}
				tip={t("quickPhrasesDesc")}
				enabled={settings.quickPhrasesEnabled}
				onToggle={() => setPartial({ quickPhrasesEnabled: !settings.quickPhrasesEnabled })}
			/>
			<ToggleRow
				title={t("minimalNewChat")}
				tip={t("minimalNewChatDesc")}
				enabled={settings.minimalNewChat ?? false}
				onToggle={() => setPartial({ minimalNewChat: !(settings.minimalNewChat ?? false) })}
			/>
			<ToggleRow
				title={t("preserveDraftAcrossConversations")}
				tip={t("preserveDraftAcrossConversationsDesc")}
				enabled={settings.preserveDraftAcrossConversations ?? false}
				onToggle={() =>
					setPartial({
						preserveDraftAcrossConversations: !(settings.preserveDraftAcrossConversations ?? false),
					})
				}
			/>
			{!settings.quickPhrasesEnabled && <p className="set-hint">{t("quickPhrasesOffHint")}</p>}
			<div className="set-preset-save">
				<input
					className="set-input"
					placeholder={t("quickPhrasesPlaceholder")}
					value={quickNew}
					maxLength={200}
					onChange={(e) => setQuickNew(e.target.value)}
					onKeyDown={(e) => {
						if (e.nativeEvent.isComposing || e.keyCode === 229) return;
						if (e.key === "Enter" && quickNew.trim()) {
							setPartial({ quickPhrases: [...settings.quickPhrases, quickNew.trim()] });
							setQuickNew("");
						}
					}}
				/>
				<button
					type="button"
					className="set-save-btn"
					disabled={!quickNew.trim()}
					onClick={() => {
						setPartial({ quickPhrases: [...settings.quickPhrases, quickNew.trim()] });
						setQuickNew("");
					}}
				>
					<FiPlus /> {t("quickPhrasesAdd")}
				</button>
			</div>
			{settings.quickPhrases.length === 0 ? (
				<p className="set-empty">{t("quickPhrasesEmpty")}</p>
			) : (
				<div className="set-list">
					{settings.quickPhrases.map((p, i) => (
						<div className="set-row" key={`${i}:${p}`}>
							{quickEdit?.index === i ? (
								<div className="set-row-info">
									<input
										className="set-input"
										autoFocus
										value={quickEdit.value}
										maxLength={200}
										placeholder={t("quickPhrasesEditPh")}
										onChange={(e) => setQuickEdit({ index: i, value: e.target.value })}
										onKeyDown={(e) => {
											if (e.nativeEvent.isComposing || e.keyCode === 229) return;
											if (e.key === "Enter") commitQuickEdit();
											else if (e.key === "Escape") setQuickEdit(null);
										}}
										onBlur={commitQuickEdit}
									/>
								</div>
							) : (
								<>
									<div className="set-row-info">
										<div className="set-row-name" title={p}>
											{p}
										</div>
									</div>
									<div className="set-row-actions">
										<button
											type="button"
											className="set-icon-btn"
											title={t("quickPhrasesEdit")}
											onClick={() => setQuickEdit({ index: i, value: p })}
										>
											<FiEdit3 />
										</button>
										<button
											type="button"
											className="set-icon-btn"
											title={t("quickPhrasesMoveUp")}
											disabled={i === 0}
											onClick={() => {
												const next = [...settings.quickPhrases];
												[next[i - 1], next[i]] = [next[i], next[i - 1]];
												setPartial({ quickPhrases: next });
											}}
										>
											↑
										</button>
										<button
											type="button"
											className="set-icon-btn"
											title={t("quickPhrasesMoveDown")}
											disabled={i === settings.quickPhrases.length - 1}
											onClick={() => {
												const next = [...settings.quickPhrases];
												[next[i], next[i + 1]] = [next[i + 1], next[i]];
												setPartial({ quickPhrases: next });
											}}
										>
											↓
										</button>
										<button
											type="button"
											className="set-icon-btn danger"
											title={t("quickPhrasesDelete")}
											onClick={() => setPartial({ quickPhrases: settings.quickPhrases.filter((_, j) => j !== i) })}
										>
											<FiTrash2 />
										</button>
									</div>
								</>
							)}
						</div>
					))}
				</div>
			)}
			<div className="compose-toolbar">
				<button
					type="button"
					className="dd-refresh"
					onClick={() => {
						setQuickEdit(null);
						setPartial({ quickPhrases: quickPhraseDefaults(t) });
					}}
				>
					{t("quickPhrasesReset")}
				</button>
			</div>
		</div>
	);
}
