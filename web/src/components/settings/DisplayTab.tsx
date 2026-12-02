import { FiMessageSquare } from "react-icons/fi";
import { useT } from "../../i18n";
import type { UiSettingsState } from "../../types";
import { DisplayAppearanceSection } from "./DisplayAppearanceSection";
import { DisplayBehaviorSection } from "./DisplayBehaviorSection";
import { FieldRow, type SettingsPatch } from "./SettingsShared";

export interface DisplayTabProps {
	settings: UiSettingsState;
	isDsh: boolean;
	isPi: boolean;
	qaModels: Array<{ provider: string; id: string; label: string }> | null;
	setPartial: (patch: SettingsPatch) => void;
}

export function DisplayTab({ settings, qaModels, setPartial }: DisplayTabProps) {
	const t = useT();

	return (
		<>
			<div className="set-section">
				<div className="set-section-title">{t("questionQueueTitle")}</div>
				<FieldRow label={t("questionPresentation")} tip={t("questionPresentationDesc")}>
					<select
						className="set-input"
						value={settings.questionPresentation ?? "queue"}
						onChange={(e) => setPartial({ questionPresentation: e.target.value as "queue" | "all" | "manual" })}
					>
						<option value="queue">{t("questionPresentationQueue")}</option>
						<option value="all">{t("questionPresentationAll")}</option>
						<option value="manual">{t("questionPresentationManual")}</option>
					</select>
				</FieldRow>
				<FieldRow label={t("toolApprovalPresentation")} tip={t("toolApprovalPresentationDesc")}>
					<select
						className="set-input"
						value={settings.toolApprovalPresentation ?? "all"}
						onChange={(e) =>
							setPartial({ toolApprovalPresentation: e.target.value as "queue" | "all" | "manual" })
						}
					>
						<option value="queue">{t("questionPresentationQueue")}</option>
						<option value="all">{t("toolApprovalPresentationAll")}</option>
						<option value="manual">{t("questionPresentationManual")}</option>
					</select>
				</FieldRow>
				<FieldRow label={t("questionTimeoutSeconds")} tip={t("questionTimeoutSecondsDesc")}>
					<input
						className="set-input"
						type="number"
						min={0}
						max={86400}
						step={1}
						value={settings.questionTimeoutSeconds ?? 240}
						onChange={(e) => {
							const value = Number(e.target.value);
							if (Number.isSafeInteger(value) && value >= 0 && value <= 86400)
								setPartial({ questionTimeoutSeconds: value });
						}}
					/>
				</FieldRow>
			</div>
			<div className="set-section">
				<div className="set-section-title">
					<FiMessageSquare className="set-section-icon" />
					{t("settingsMessageDisplay")}
				</div>
				<DisplayBehaviorSection settings={settings} qaModels={qaModels} setPartial={setPartial} />
				<DisplayAppearanceSection />
			</div>
		</>
	);
}
