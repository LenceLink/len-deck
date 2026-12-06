import { useEffect, useRef, useState } from "react";
import { FiEye, FiZap } from "react-icons/fi";
import { useT } from "../../i18n";
import type { UiSettingsState, UiSkillInfo } from "../../types";
import { HintTip } from "../HintTip";
import { FieldRow, PromptOverrideEditor, type SettingsPatch, ToggleRow } from "./SettingsShared";

export interface ReviewTabProps {
	settings: UiSettingsState;
	setPartial: (patch: SettingsPatch) => void;
	isDsh: boolean;
	/** 委派模式来自会话运行态，不在 settings 里 */
	delegateMode: boolean;
	onToggleDelegateMode: () => void;
}

/** 审阅（目标模式 / 委派 / 审阅提示词与技能）设置（原 SettingsModal 的 tab === "review"）。 */
export function ReviewTab({ settings, setPartial, isDsh, delegateMode, onToggleDelegateMode }: ReviewTabProps) {
	const t = useT();
	const [reviewPromptDraft, setReviewPromptDraft] = useState("");
	const reviewPromptFocus = useRef(false);

	// 服务端快照到达时重建草稿；正在编辑（focus）时不得覆盖
	useEffect(() => {
		if (!reviewPromptFocus.current) setReviewPromptDraft(settings.reviewPrompt);
	}, [settings]);

	const toggleReviewSkill = (s: UiSkillInfo) => {
		const disabled = new Set(settings.reviewSkills.filter((x) => !x.enabled).map((x) => x.name));
		if (disabled.has(s.name)) disabled.delete(s.name);
		else disabled.add(s.name);
		setPartial({ reviewDisabledSkills: [...disabled] });
	};

	return (
		<div className="set-section">
			<div className="set-section-title">
				<FiZap className="set-section-icon" />
				{t("settingsReview")}
				<HintTip text={t("settingsReviewDesc")} />
				<span className="set-count">{settings.reviewSkills.length}</span>
			</div>
			<ToggleRow
				title={t("goalModeEnabled")}
				tip={`${t("goalModeEnabledDesc")}\n${t("goalModeOffHint")}`}
				enabled={settings.goalModeEnabled}
				onToggle={() => setPartial({ goalModeEnabled: !settings.goalModeEnabled })}
			/>
			<ToggleRow
				title={t("delegateMode")}
				tip={`${t("delegateModeDesc")}\n${t("delegateModeOffHint")}`}
				enabled={delegateMode}
				onToggle={onToggleDelegateMode}
			/>
			<textarea
				className="set-prompt-input"
				rows={5}
				placeholder={t("reviewPromptPlaceholder")}
				value={reviewPromptDraft}
				onFocus={() => (reviewPromptFocus.current = true)}
				onBlur={() => {
					reviewPromptFocus.current = false;
					setPartial({ reviewPrompt: reviewPromptDraft });
				}}
				onChange={(e) => setReviewPromptDraft(e.target.value)}
			/>
			<div className="set-field-label">
				{t("settingsReviewSkills")}
				{isDsh && (
					<>
						{" "}
						<HintTip text={t("dshReviewPromptNote")} />
					</>
				)}
			</div>
			{settings.reviewSkills.length === 0 ? (
				<p className="set-empty">{t("noSkills")}</p>
			) : (
				<div className="set-list">
					{settings.reviewSkills.map((s) => (
						<ToggleRow
							key={`review-${s.name}`}
							title={s.name}
							subtitle={s.description}
							enabled={s.enabled}
							onToggle={() => toggleReviewSkill(s)}
						/>
					))}
				</div>
			)}
		</div>
	);
}

export interface VisionTabProps {
	settings: UiSettingsState;
	setPartial: (patch: SettingsPatch) => void;
}

/** 视觉桥（模型 + 提示词覆盖）设置（原 SettingsModal 的 tab === "vision"）。 */
export function VisionTab({ settings, setPartial }: VisionTabProps) {
	const t = useT();
	const [vbPromptDraft, setVbPromptDraft] = useState("");
	const [vbPromptMode, setVbPromptMode] = useState<"append" | "replace">("append");
	const vbPromptFocus = useRef(false);

	// 服务端快照到达时重建草稿；正在编辑（focus）时不得覆盖
	useEffect(() => {
		setVbPromptMode(settings.visionBridgePromptMode);
		if (vbPromptFocus.current) return;
		setVbPromptDraft(
			vbPromptMode === "append" || settings.visionBridgePrompt
				? settings.visionBridgePrompt
				: settings.visionBridgeDefaultPrompt || "",
		);
	}, [settings, vbPromptMode]);

	return (
		<div className="set-section">
			<div className="set-section-title">
				<FiEye className="set-section-icon" />
				{t("settingsVisionBridge")}
			</div>
			<ToggleRow
				title={t("visionBridgeEnabled")}
				tip={`${t("settingsVisionBridgeDesc")}\n${t("visionBridgeOffHint")}`}
				enabled={settings.visionBridgeEnabled}
				onToggle={() => setPartial({ visionBridgeEnabled: !settings.visionBridgeEnabled })}
			/>
			{settings.visionBridgeEnabled && (
				<FieldRow label={t("visionBridgeModel")}>
					<select
						className="set-select"
						value={settings.visionBridgeModel ?? ""}
						onChange={(e) => setPartial({ visionBridgeModel: e.target.value || null })}
					>
						<option value="">{t("visionBridgeAuto")}</option>
						{settings.visionModels.map((m) => (
							<option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
								{m.label}
							</option>
						))}
					</select>
				</FieldRow>
			)}
			{settings.visionBridgeEnabled && (
				<PromptOverrideEditor
					mode={vbPromptMode}
					onModeChange={setVbPromptMode}
					draft={vbPromptDraft}
					onDraftChange={setVbPromptDraft}
					defaultPrompt={settings.visionBridgeDefaultPrompt}
					placeholder={t("visionBridgePromptPlaceholder")}
					rows={4}
					onCommit={(mode, text) => {
						setPartial({
							visionBridgePromptMode: mode,
							visionBridgePrompt: text,
						});
					}}
					hint={
						settings.visionModels.length === 0
							? t("visionBridgeNoModels")
							: t("visionBridgeCurrent", {
									model: settings.visionBridgeModel ?? t("visionBridgeAuto"),
								})
					}
					focusRef={vbPromptFocus}
				/>
			)}
		</div>
	);
}
