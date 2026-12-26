import { useEffect, useRef, useState } from "react";
import { FiUpload } from "react-icons/fi";
import { useT } from "../../i18n";
import { isImeComposingKey } from "../../ime-guard";
import {
	useWideChat,
	saveChatWidthSettings,
	useHideModelRow,
	saveHideModelRowSettings,
	useHideQuestionNav,
	saveHideQuestionNavSettings,
} from "../../chat-width-settings";
import { useQuietMode, saveQuietModeSettings } from "../../quiet-mode";
import { useProjectTitle, saveTitleSettings } from "../../title-settings";
import {
	useFaviconSettings,
	saveFaviconSettings,
	PRESET_FAVICON_COLORS,
	DEFAULT_FAVICON_COLOR,
	sanitizeHexColor,
} from "../../favicon-settings";
import { fileToWallpaperUrl, sanitizeWallpaperUrl, saveWallpaperSettings, useWallpaperSettings } from "../../wallpaper";
import { HintTip } from "../HintTip";
import { FieldRow, ToggleRow } from "./SettingsShared";

export function DisplayAppearanceSection() {
	const t = useT();
	const wideChat = useWideChat();
	const quietMode = useQuietMode();
	const hideModelRow = useHideModelRow();
	const hideQuestionNav = useHideQuestionNav();
	const projectTitle = useProjectTitle();
	const faviconSettings = useFaviconSettings();

	const wallpaper = useWallpaperSettings();
	const [wallpaperDraft, setWallpaperDraft] = useState(wallpaper.url);
	const wallpaperFocus = useRef(false);
	const wallpaperFileRef = useRef<HTMLInputElement>(null);
	const [wallpaperUploading, setWallpaperUploading] = useState(false);
	const [wallpaperUploadError, setWallpaperUploadError] = useState(false);

	useEffect(() => {
		if (!wallpaperFocus.current) setWallpaperDraft(wallpaper.url.startsWith("data:") ? "" : wallpaper.url);
	}, [wallpaper.url]);

	const onPickWallpaperFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		e.target.value = "";
		if (!file) return;
		setWallpaperUploading(true);
		setWallpaperUploadError(false);
		try {
			const url = await fileToWallpaperUrl(file);
			const clean = url ? sanitizeWallpaperUrl(url) : "";
			if (!clean) {
				setWallpaperUploadError(true);
				return;
			}
			setWallpaperDraft("");
			saveWallpaperSettings({ ...wallpaper, url: clean });
		} finally {
			setWallpaperUploading(false);
		}
	};

	return (
		<>
			<hr className="set-sep" />
			<ToggleRow
				title={t("wideChat")}
				tip={t("wideChatDesc")}
				enabled={wideChat}
				onToggle={() => saveChatWidthSettings({ wide: !wideChat })}
			/>
			<ToggleRow
				title={t("hideModelRow")}
				tip={t("hideModelRowDesc")}
				enabled={hideModelRow}
				onToggle={() => saveHideModelRowSettings({ hide: !hideModelRow })}
			/>
			<ToggleRow
				title={t("hideQuestionNav")}
				tip={t("hideQuestionNavDesc")}
				enabled={hideQuestionNav}
				onToggle={() => saveHideQuestionNavSettings({ hide: !hideQuestionNav })}
			/>
			<ToggleRow
				title={t("quietMode")}
				tip={t("quietModeDesc")}
				enabled={quietMode.enabled}
				onToggle={() => saveQuietModeSettings({ ...quietMode, enabled: !quietMode.enabled })}
			/>
			{quietMode.enabled && (
				<FieldRow label={t("quietModeStyle")} htmlFor="quiet-style">
					<select
						id="quiet-style"
						className="set-select"
						value={quietMode.style}
						onChange={(e) =>
							saveQuietModeSettings({ ...quietMode, style: e.target.value === "zero" ? "zero" : "fold" })
						}
					>
						<option value="fold">{t("quietStyleFold")}</option>
						<option value="zero">{t("quietStyleZero")}</option>
					</select>
				</FieldRow>
			)}
			<ToggleRow
				title={t("projectTitle")}
				tip={t("projectTitleDesc")}
				enabled={projectTitle}
				onToggle={() => saveTitleSettings({ projectName: !projectTitle })}
			/>
			<hr className="set-sep" />
			<div className="set-row">
				<div className="set-row-info">
					<div className="set-row-name">
						{t("instanceName")}
						<HintTip text={t("instanceNameDesc")} />
					</div>
					<div style={{ marginTop: "6px" }}>
						<input
							className="set-input"
							style={{ maxWidth: "260px" }}
							placeholder={t("instanceNamePh")}
							value={faviconSettings.instanceName ?? ""}
							maxLength={50}
							spellCheck={false}
							onChange={(e) => saveFaviconSettings({ ...faviconSettings, instanceName: e.target.value })}
						/>
					</div>
				</div>
			</div>
			<div className="set-row">
				<div className="set-row-info">
					<div className="set-row-name">
						{t("faviconColor")}
						<HintTip text={t("faviconColorDesc")} />
					</div>
					<div className="favicon-picker-row">
						<button
							type="button"
							className={`favicon-swatch ${faviconSettings.color === "default" ? "active" : ""}`}
							title={t("themeDefault")}
							onClick={() => saveFaviconSettings({ ...faviconSettings, color: "default" })}
						>
							<span className="favicon-dot" style={{ background: DEFAULT_FAVICON_COLOR }} />
							<span className="favicon-label">{t("themeDefault")}</span>
						</button>
						<button
							type="button"
							className={`favicon-swatch ${faviconSettings.color === "auto" ? "active" : ""}`}
							title={t("faviconColorAuto")}
							onClick={() => saveFaviconSettings({ ...faviconSettings, color: "auto" })}
						>
							<span className="favicon-dot favicon-dot-auto" />
							<span className="favicon-label">{t("faviconColorAuto")}</span>
						</button>
						{PRESET_FAVICON_COLORS.filter((p) => p.id !== "violet").map((preset) => (
							<button
								key={preset.id}
								type="button"
								className={`favicon-swatch ${faviconSettings.color === preset.id ? "active" : ""}`}
								title={preset.hex}
								onClick={() => saveFaviconSettings({ ...faviconSettings, color: preset.id })}
							>
								<span className="favicon-dot" style={{ background: preset.hex }} />
							</button>
						))}
						<div className="favicon-custom-wrap">
							<input
								type="color"
								className="favicon-color-input"
								value={sanitizeHexColor(faviconSettings.customHex) || "#3b82f6"}
								title={t("customColor")}
								onChange={(e) =>
									saveFaviconSettings({
										...faviconSettings,
										color: "custom",
										customHex: e.target.value,
									})
								}
							/>
						</div>
					</div>
				</div>
			</div>
			<hr className="set-sep" />
			<div className="set-row">
				<div className="set-row-info">
					<div className="set-row-name">
						{t("wallpaperTitle")}
						<HintTip text={t("wallpaperDesc")} />
					</div>
					<div className="wallpaper-url-row">
						<input
							className="set-input wallpaper-url"
							placeholder={t("wallpaperUrlPh")}
							value={wallpaperDraft}
							maxLength={2000}
							spellCheck={false}
							onFocus={() => {
								wallpaperFocus.current = true;
							}}
							onChange={(e) => setWallpaperDraft(e.target.value)}
							onBlur={() => {
								wallpaperFocus.current = false;
								if (!wallpaperDraft.trim() && wallpaper.url.startsWith("data:")) {
									setWallpaperDraft("");
									return;
								}
								const url = sanitizeWallpaperUrl(wallpaperDraft);
								setWallpaperDraft(url);
								if (url !== wallpaper.url) saveWallpaperSettings({ ...wallpaper, url });
							}}
							onKeyDown={(e) => {
								if (isImeComposingKey(e.nativeEvent)) return;
								if (e.key === "Enter") (e.target as HTMLInputElement).blur();
								else if (e.key === "Escape") {
									setWallpaperDraft(wallpaper.url.startsWith("data:") ? "" : wallpaper.url);
									(e.target as HTMLInputElement).blur();
								}
							}}
						/>
						<button
							type="button"
							className="set-save-btn"
							disabled={wallpaperUploading}
							onClick={() => wallpaperFileRef.current?.click()}
						>
							<FiUpload /> {t("wallpaperUpload")}
						</button>
						<input ref={wallpaperFileRef} type="file" accept="image/*" hidden onChange={onPickWallpaperFile} />
					</div>
					{wallpaperUploadError && <p className="set-hint">{t("wallpaperUploadFailed")}</p>}
					<div className="wallpaper-sliders">
						<label className="wallpaper-slider">
							<span>{t("wallpaperDim")}</span>
							<input
								type="range"
								min={0}
								max={95}
								step={1}
								value={wallpaper.dim}
								onChange={(e) => saveWallpaperSettings({ ...wallpaper, dim: Number(e.target.value) })}
							/>
							<output>{wallpaper.dim}%</output>
						</label>
						<label className="wallpaper-slider">
							<span>{t("wallpaperBlur")}</span>
							<input
								type="range"
								min={0}
								max={24}
								step={1}
								value={wallpaper.blur}
								onChange={(e) => saveWallpaperSettings({ ...wallpaper, blur: Number(e.target.value) })}
							/>
							<output>{wallpaper.blur}px</output>
						</label>
					</div>
				</div>
				{wallpaper.url && (
					<div className="wallpaper-current">
						<img className="wallpaper-preview" src={wallpaper.url} alt="" />
						<button
							type="button"
							className="wallpaper-clear"
							onClick={() => {
								setWallpaperDraft("");
								saveWallpaperSettings({ ...wallpaper, url: "" });
							}}
						>
							{t("wallpaperClear")}
						</button>
					</div>
				)}
			</div>
		</>
	);
}
