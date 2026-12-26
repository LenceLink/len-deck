import { useState } from "react";
import { FiGlobe, FiPlus, FiShare2, FiSliders, FiTrash2, FiUpload } from "react-icons/fi";
import { appSend } from "../../app-globals";
import { useT } from "../../i18n";
import type { UiSettingsState } from "../../types";
import type { PresetShareTab } from "../PresetShareModal";
import { isImeComposingKey } from "../../ime-guard";

export interface PresetsTabProps {
	settings: UiSettingsState;
	// 分享弹窗由父层持有（Esc 栈与其余 Tab 也要用），这里只负责发起
	onOpenPresetShare: (target: { name: string; tab: PresetShareTab }) => void;
}

/** Pi 预设的保存 / 应用 / 删除与导入导出分享（原 SettingsModal 的 tab === "presets"）。 */
export function PresetsTab({ settings, onOpenPresetShare }: PresetsTabProps) {
	const t = useT();
	const [presetName, setPresetName] = useState("");

	return (
		<div className="set-section">
			<div className="set-section-title">
				<FiSliders className="set-section-icon" />
				{t("settingsPresets")}
				<span className="set-count">{settings.presets.filter((p) => p.scope !== "prompt").length}</span>
			</div>
			<div className="set-preset-share-actions">
				<button
					type="button"
					className="set-preset-share-btn primary"
					title={t("presetShareShareBtn")}
					onClick={() =>
						onOpenPresetShare({
							name: settings.presets.find((p) => p.scope !== "prompt")?.name ?? "",
							tab: "export",
						})
					}
				>
					<FiShare2 />
					{t("presetShareShareBtn")}
				</button>
				<button
					type="button"
					className="set-preset-share-btn"
					title={t("presetShareImportBtn")}
					onClick={() => onOpenPresetShare({ name: "", tab: "import" })}
				>
					<FiUpload />
					{t("presetShareImportBtn")}
				</button>
				<button
					type="button"
					className="set-preset-share-btn"
					title={t("presetShareBrowseBtn")}
					onClick={() => onOpenPresetShare({ name: "", tab: "browse" })}
				>
					<FiGlobe />
					{t("presetShareBrowseBtn")}
				</button>
			</div>
			<div className="set-preset-save">
				<input
					className="set-input"
					placeholder={t("presetNamePlaceholder")}
					value={presetName}
					onChange={(e) => setPresetName(e.target.value)}
					onKeyDown={(e) => {
						if (isImeComposingKey(e.nativeEvent)) return;
						if (e.key === "Enter" && presetName.trim()) {
							appSend({ type: "save_preset", name: presetName.trim() });
							setPresetName("");
						}
					}}
				/>
				<button
					type="button"
					className="set-save-btn"
					disabled={!presetName.trim()}
					onClick={() => {
						appSend({ type: "save_preset", name: presetName.trim() });
						setPresetName("");
					}}
				>
					<FiPlus /> {t("saveAsPreset")}
				</button>
			</div>
			{settings.presets.filter((p) => p.scope !== "prompt").length === 0 ? (
				<p className="set-empty">{t("noPresets")}</p>
			) : (
				<div className="set-list">
					{settings.presets
						.filter((p) => p.scope !== "prompt")
						.map((p) => (
							<div className="set-row" key={p.name}>
								<div className="set-row-info">
									<div className="set-row-name">{p.name}</div>
									<div className="set-row-desc">
										{p.promptMode === "replace" ? t("promptModeReplace") : t("promptModeAppend")}
										{p.disabledSkills.length > 0 && ` · ${t("settingsSkills")} ${p.disabledSkills.length}`}
										{p.disabledExtensions.length > 0 && ` · ${t("settingsExtensions")} ${p.disabledExtensions.length}`}
									</div>
								</div>
								<div className="set-row-actions">
									<button
										type="button"
										className="set-icon-btn"
										title={t("presetShare")}
										onClick={() => onOpenPresetShare({ name: p.name, tab: "export" })}
									>
										<FiShare2 />
									</button>
									<button
										type="button"
										className="set-uninstall"
										onClick={() => appSend({ type: "apply_preset", name: p.name })}
									>
										{t("applyPreset")}
									</button>
									<button
										type="button"
										className="set-icon-btn danger"
										title={t("deletePreset")}
										onClick={() => appSend({ type: "delete_preset", name: p.name })}
									>
										<FiTrash2 />
									</button>
								</div>
							</div>
						))}
				</div>
			)}
		</div>
	);
}
