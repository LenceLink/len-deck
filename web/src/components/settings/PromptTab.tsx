import { useMemo, useState, type MutableRefObject } from "react";
import {
	FiChevronDown,
	FiChevronRight,
	FiChevronUp,
	FiEdit3,
	FiGitBranch,
	FiPlus,
	FiShare2,
	FiTrash2,
} from "react-icons/fi";
import {
	collectTemplateTokens,
	effectiveTemplate,
	estimatePromptTokens,
	overrideOf,
} from "../../../../shared/prompt-token-estimate.js";
import { useT } from "../../i18n";
import type { UiSettingsState } from "../../types";
import { CopyButton } from "../copy-button";
import { isImeComposingKey } from "../../ime-guard";
import { HintTip } from "../HintTip";
import type { PresetShareTab } from "../PresetShareModal";
import { PromptAssemblySection } from "./PromptAssemblySection";
import { PromptDshSection } from "./PromptDshSection";
import { PromptOverrideEditor, type SettingsPatch } from "./SettingsShared";

export interface PromptTabProps {
	settings: UiSettingsState;
	serverSettings: UiSettingsState | null;
	isDsh: boolean;
	promptTokenEstimate: number;
	toolsSchemaTokenEstimate: number;
	totalContextTokenEstimate: number;
	promptTemplateDraft: string;
	setPromptTemplateDraft: (v: string) => void;
	promptTemplateDraftRef: MutableRefObject<string>;
	promptOverridesDraft: Record<string, string>;
	setPromptOverridesDraft: (
		updater: Record<string, string> | ((prev: Record<string, string>) => Record<string, string>),
	) => void;
	promptOverridesDraftRef: MutableRefObject<Record<string, string>>;
	overrideFocus: MutableRefObject<string | null>;
	overridesDirtyRef: MutableRefObject<Set<string>>;
	templateFocus: MutableRefObject<boolean>;
	templateDirtyRef: MutableRefObject<boolean>;
	templateDebounceTimer: MutableRefObject<ReturnType<typeof setTimeout> | null>;
	templateSentRef: MutableRefObject<string | null>;
	overrideCommitTimers: MutableRefObject<Map<string, ReturnType<typeof setTimeout>>>;
	dshPromptMode: "append" | "replace";
	setDshPromptMode: (mode: "append" | "replace") => void;
	dshCustomPromptDraft: string;
	setDshCustomPromptDraft: (val: string) => void;
	dshCustomPromptDraftRef: MutableRefObject<string>;
	dshPromptFocus: MutableRefObject<boolean>;
	dshPromptDebounceTimer: MutableRefObject<ReturnType<typeof setTimeout> | null>;
	scmMsgMode: "append" | "replace";
	setScmMsgMode: (m: "append" | "replace") => void;
	scmMsgDraft: string;
	setScmMsgDraft: (v: string) => void;
	scmMsgFocus: MutableRefObject<boolean>;
	planModeMode: "append" | "replace";
	setPlanModeMode: (m: "append" | "replace") => void;
	planModeDraft: string;
	setPlanModeDraft: (v: string) => void;
	planModeFocus: MutableRefObject<boolean>;
	setPartial: (patch: SettingsPatch) => void;
	appSend: (msg: any) => void;
	onJumpToModels: () => void;
	onOpenPresetShare: (info: { name: string; tab: PresetShareTab }) => void;
}

export function PromptTab({
	settings,
	serverSettings,
	isDsh,
	promptTokenEstimate,
	toolsSchemaTokenEstimate,
	totalContextTokenEstimate,
	promptTemplateDraft,
	setPromptTemplateDraft,
	promptTemplateDraftRef,
	promptOverridesDraft,
	setPromptOverridesDraft,
	promptOverridesDraftRef,
	overrideFocus,
	overridesDirtyRef,
	templateFocus,
	templateDirtyRef,
	templateDebounceTimer,
	templateSentRef,
	overrideCommitTimers,
	dshPromptMode,
	setDshPromptMode,
	dshCustomPromptDraft,
	setDshCustomPromptDraft,
	dshCustomPromptDraftRef,
	dshPromptFocus,
	dshPromptDebounceTimer,
	scmMsgMode,
	setScmMsgMode,
	scmMsgDraft,
	setScmMsgDraft,
	scmMsgFocus,
	planModeMode,
	setPlanModeMode,
	planModeDraft,
	setPlanModeDraft,
	planModeFocus,
	setPartial,
	appSend,
	onJumpToModels,
	onOpenPresetShare,
}: PromptTabProps) {
	const t = useT();
	const [showFullPrompt, setShowFullPrompt] = useState(false);
	const [showToolsSchema, setShowToolsSchema] = useState(false);
	const [promptTemplateName, setPromptTemplateName] = useState("");

	const promptTemplates = useMemo(() => settings.presets.filter((p) => p.scope === "prompt"), [settings.presets]);

	const templateActive = (p: (typeof settings.presets)[number]) => {
		if (effectiveTemplate(p.promptTemplate ?? "") !== effectiveTemplate(serverSettings?.promptTemplate ?? ""))
			return false;
		const normOv = (m: Record<string, string> | undefined) =>
			Object.entries(m ?? {})
				.filter(([, v]) => v.trim())
				.map(([k, v]) => `${k}=${v.trim()}`)
				.sort()
				.join("|");
		if (normOv(p.promptOverrides) !== normOv(serverSettings?.promptOverrides)) return false;
		const normList = (l: string[] | undefined) => [...(l ?? [])].sort().join("|");
		return normList(p.promptDisabled) === normList(serverSettings?.promptDisabled);
	};

	const templateMeta = (p: (typeof settings.presets)[number]) => {
		const toks = collectTemplateTokens(effectiveTemplate(p.promptTemplate));
		const est = toks.reduce(
			(n, tk) =>
				n + estimatePromptTokens(overrideOf(p.promptOverrides, tk) || settings.promptSourceDefaults?.[tk] || ""),
			0,
		);
		const ovs = Object.values(p.promptOverrides ?? {}).filter((v) => v.trim()).length;
		const off = (p.promptDisabled ?? []).length;
		return `≈${est.toLocaleString()} · ${t("promptTemplateMetaOv", { n: ovs })}${off ? ` · ${t("promptTemplateMetaOff", { n: off })}` : ""}`;
	};

	const savePromptTemplate = () => {
		const n = promptTemplateName.trim();
		if (!n) return;
		appSend({ type: "save_preset", name: n, groups: ["prompt"] });
		setPromptTemplateName("");
	};

	return (
		<>
			<div className="set-section prompt-a">
				<div className="prompt-a-engine-note">
					<span className="prompt-a-dot" />
					<span className="prompt-a-engine-name">{t("settingsSystemPrompt")}</span>
					<HintTip text={isDsh ? t("dshPromptSectionsDesc") : `${t("promptComposeHint")}\n${t("promptComposeDesc")}`} />
					<button type="button" className="prompt-a-engine-jump" onClick={onJumpToModels}>
						{t("settingsEngineSection")} ›
					</button>
				</div>
				{totalContextTokenEstimate > 0 ? (
					<div className="set-token-meter-card">
						<div className="set-token-meter-header">
							<div className="set-token-meter-stats">
								<span className="set-token-tag prompt-tag">
									<span className="set-token-dot prompt-dot" />
									{t("settingsSystemPrompt")} {promptTokenEstimate.toLocaleString()}
								</span>
								<span className="set-token-tag tools-tag">
									<span className="set-token-dot tools-dot" />
									{t("settingsTools")} Schema {toolsSchemaTokenEstimate.toLocaleString()}
								</span>
								<span className="set-token-tag total-tag">
									{t("settingsPromptContextTotal", { n: totalContextTokenEstimate.toLocaleString() })}
								</span>
							</div>
							<span className="set-token-safe-badge">🛡️ {t("settingsContextSafeZone")}</span>
						</div>
						<div className="set-token-bar-track">
							<div
								className="set-token-bar-segment prompt-segment"
								style={{
									width: `${Math.max(2, Math.min(100, (promptTokenEstimate / totalContextTokenEstimate) * 100))}%`,
								}}
								title={`${t("settingsSystemPrompt")}: ${promptTokenEstimate.toLocaleString()} tokens`}
							/>
							<div
								className="set-token-bar-segment tools-segment"
								style={{
									width: `${Math.max(2, Math.min(100, (toolsSchemaTokenEstimate / totalContextTokenEstimate) * 100))}%`,
								}}
								title={`Tools Schema: ${toolsSchemaTokenEstimate.toLocaleString()} tokens`}
							/>
						</div>
						<div className="set-token-bar-footer">
							<span className="set-token-cache-hint">✓ {t("settingsCacheReady")}</span>
							<div className="set-prompt-view-triggers">
								<button
									type="button"
									className="set-view-prompt-btn"
									aria-expanded={showFullPrompt}
									onClick={() => setShowFullPrompt((v) => !v)}
								>
									<span>{t("settingsViewPrompt")}</span>
									{promptTokenEstimate > 0 && (
										<span className="set-prompt-token-est">
											{t("settingsViewPromptTokens", { n: promptTokenEstimate.toLocaleString() })}
										</span>
									)}
									<span className="set-view-prompt-chev">{showFullPrompt ? <FiChevronUp /> : <FiChevronDown />}</span>
								</button>
								<button
									type="button"
									className="set-view-prompt-btn"
									aria-expanded={showToolsSchema}
									onClick={() => setShowToolsSchema((v) => !v)}
								>
									<span>{t("settingsViewToolsSchema")}</span>
									{toolsSchemaTokenEstimate > 0 && (
										<span className="set-prompt-token-est">
											{t("settingsViewPromptTokens", { n: toolsSchemaTokenEstimate.toLocaleString() })}
										</span>
									)}
									<span className="set-view-prompt-chev">{showToolsSchema ? <FiChevronUp /> : <FiChevronDown />}</span>
								</button>
							</div>
						</div>
					</div>
				) : (
					<div className="set-prompt-view-triggers">
						<button
							type="button"
							className="set-view-prompt-btn"
							aria-expanded={showFullPrompt}
							onClick={() => setShowFullPrompt((v) => !v)}
						>
							<span>{t("settingsViewPrompt")}</span>
							{promptTokenEstimate > 0 && (
								<span className="set-prompt-token-est">
									{t("settingsViewPromptTokens", { n: promptTokenEstimate.toLocaleString() })}
								</span>
							)}
							<span className="set-view-prompt-chev">{showFullPrompt ? <FiChevronUp /> : <FiChevronDown />}</span>
						</button>
						<button
							type="button"
							className="set-view-prompt-btn"
							aria-expanded={showToolsSchema}
							onClick={() => setShowToolsSchema((v) => !v)}
						>
							<span>{t("settingsViewToolsSchema")}</span>
							{toolsSchemaTokenEstimate > 0 && (
								<span className="set-prompt-token-est">
									{t("settingsViewPromptTokens", { n: toolsSchemaTokenEstimate.toLocaleString() })}
								</span>
							)}
							<span className="set-view-prompt-chev">{showToolsSchema ? <FiChevronUp /> : <FiChevronDown />}</span>
						</button>
					</div>
				)}
				{showFullPrompt && (
					<div className="set-prompt-view">
						<div className="set-prompt-view-head">
							<span>{t("settingsViewPrompt")}</span>
							<HintTip text={t("settingsViewPromptHint")} />
							<CopyButton text={settings.effectiveSystemPrompt} />
						</div>
						{settings.effectiveSystemPrompt ? (
							<pre className="set-prompt-view-text">{settings.effectiveSystemPrompt}</pre>
						) : (
							<p className="set-empty">{t("settingsViewPromptEmpty")}</p>
						)}
					</div>
				)}
				{showToolsSchema && (
					<div className="set-prompt-view">
						<div className="set-prompt-tools">
							<div className="set-prompt-view-head">
								<span>{t("settingsViewToolsSchema")}</span>
								<HintTip text={t("settingsViewToolsSchemaHint")} />
								<CopyButton text={settings.toolsSchema} />
							</div>
							{settings.toolsSchema ? (
								<pre className="set-prompt-view-text">{settings.toolsSchema}</pre>
							) : (
								<p className="set-empty">{t("settingsViewToolsSchemaEmpty")}</p>
							)}
						</div>
					</div>
				)}
				{!isDsh ? (
					<>
						<details className="set-field prompt-templates set-fold">
							<summary className="prompt-templates-head">
								<span className="set-field-label">{t("promptTemplateLibLabel")}</span>
								<HintTip text={t("promptTemplateLibHint")} />
								<span className="set-count">{promptTemplates.length}</span>
								<span className="set-fold-chev" aria-hidden="true">
									<FiChevronDown />
								</span>
							</summary>
							<div className="prompt-templates-body">
								<div className="prompt-templates-actions">
									<button
										type="button"
										className="set-btn-mini"
										onClick={() => onOpenPresetShare({ name: "", tab: "import" })}
									>
										{t("presetShareImportBtn")}
									</button>
								</div>
								{promptTemplates.length === 0 ? (
									<p className="set-hint">{t("promptTemplateEmpty")}</p>
								) : (
									<div className="prompt-template-list">
										{promptTemplates.map((p) => {
											const active = templateActive(p);
											return (
												<div className={`prompt-template-row${active ? " active" : ""}`} key={p.name}>
													<span className="prompt-template-name">{p.name}</span>
													{active && <span className="prompt-template-badge">{t("promptTemplateActive")}</span>}
													<span className="set-muted prompt-template-meta">{templateMeta(p)}</span>
													<span className="prompt-template-actions">
														{!active && (
															<button
																type="button"
																className="set-btn-mini"
																onClick={() => appSend({ type: "apply_preset", name: p.name })}
															>
																{t("promptTemplateApply")}
															</button>
														)}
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
															className="set-icon-btn danger"
															title={t("deletePreset")}
															onClick={() => appSend({ type: "delete_preset", name: p.name })}
														>
															<FiTrash2 />
														</button>
													</span>
												</div>
											);
										})}
									</div>
								)}
								<div className="set-preset-save">
									<input
										className="set-input"
										placeholder={t("promptTemplateSaveNamePh")}
										value={promptTemplateName}
										onChange={(e) => setPromptTemplateName(e.target.value)}
										onKeyDown={(e) => {
											if (isImeComposingKey(e.nativeEvent)) return;
											if (e.key === "Enter") savePromptTemplate();
										}}
									/>
									<button
										type="button"
										className="set-save-btn"
										disabled={!promptTemplateName.trim()}
										onClick={savePromptTemplate}
									>
										<FiPlus /> {t("promptTemplateSaveBtn")}
									</button>
								</div>
							</div>
						</details>
						<PromptAssemblySection
							settings={settings}
							serverSettings={serverSettings}
							promptTemplateDraft={promptTemplateDraft}
							setPromptTemplateDraft={setPromptTemplateDraft}
							promptTemplateDraftRef={promptTemplateDraftRef}
							promptOverridesDraft={promptOverridesDraft}
							setPromptOverridesDraft={setPromptOverridesDraft}
							promptOverridesDraftRef={promptOverridesDraftRef}
							overrideFocus={overrideFocus}
							overridesDirtyRef={overridesDirtyRef}
							templateFocus={templateFocus}
							templateDirtyRef={templateDirtyRef}
							templateDebounceTimer={templateDebounceTimer}
							templateSentRef={templateSentRef}
							overrideCommitTimers={overrideCommitTimers}
							setPartial={setPartial}
						/>
					</>
				) : (
					<PromptDshSection
						settings={settings}
						dshPromptMode={dshPromptMode}
						setDshPromptMode={setDshPromptMode}
						dshCustomPromptDraft={dshCustomPromptDraft}
						setDshCustomPromptDraft={setDshCustomPromptDraft}
						dshCustomPromptDraftRef={dshCustomPromptDraftRef}
						dshPromptFocus={dshPromptFocus}
						dshPromptDebounceTimer={dshPromptDebounceTimer}
						setPartial={setPartial}
					/>
				)}
			</div>

			{!isDsh && (
				<details className="set-section prompt-a-fold">
					<summary className="prompt-a-fold-head">
						<FiGitBranch className="set-section-icon" />
						{t("scmCommitMsgSettingsTitle")}
						<HintTip text={t("scmCommitMsgSettingsDesc")} />
						<span className="prompt-a-fold-chev">
							<FiChevronRight />
						</span>
					</summary>
					<div className="prompt-a-fold-body">
						<PromptOverrideEditor
							mode={scmMsgMode}
							onModeChange={setScmMsgMode}
							draft={scmMsgDraft}
							onDraftChange={setScmMsgDraft}
							defaultPrompt={settings.scmCommitMsgDefaultPrompt}
							placeholder={t("scmCommitMsgPromptPlaceholder")}
							rows={4}
							onCommit={(mode, text) => {
								setPartial({
									scmCommitMsgPromptMode: mode,
									scmCommitMsgPrompt: text,
								});
							}}
							hint={t("scmCommitMsgSettingsHint")}
							focusRef={scmMsgFocus}
						/>
					</div>
				</details>
			)}

			{!isDsh && (
				<details className="set-section prompt-a-fold">
					<summary className="prompt-a-fold-head">
						<FiEdit3 className="set-section-icon" />
						{t("planModePromptSettingsTitle")}
						<HintTip text={t("planModePromptSettingsDesc")} />
						<span className="prompt-a-fold-chev">
							<FiChevronRight />
						</span>
					</summary>
					<div className="prompt-a-fold-body">
						<PromptOverrideEditor
							mode={planModeMode}
							onModeChange={setPlanModeMode}
							draft={planModeDraft}
							onDraftChange={setPlanModeDraft}
							defaultPrompt={settings.planModeDefaultPrompt}
							placeholder={t("planModePromptPlaceholder")}
							rows={8}
							onCommit={(mode, text) => {
								setPartial({ planModePromptMode: mode, planModePrompt: text });
							}}
							modeLabel={t("planModePromptMode")}
							hint={t("planModePromptSettingsHint")}
							focusRef={planModeFocus}
						/>
					</div>
				</details>
			)}
		</>
	);
}
