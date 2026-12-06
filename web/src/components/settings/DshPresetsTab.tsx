import { FiSliders } from "react-icons/fi";
import { useLocale, useT } from "../../i18n";
import type { DshPermissionOption, UiAgentPreset } from "../../types";
import { sortAgentPresets, presetText } from "../DshPresetBar";
import { DSH_PERMISSION_ORDER, permDescKey, permLabelKey } from "../DshPermissionBar";
import { appSend } from "../../app-globals";
import { HintTip } from "../HintTip";

export interface DshPresetsTabProps {
	dshPresets: { presets: UiAgentPreset[]; defaultPreset: string } | null;
	dshPermission: { options: DshPermissionOption[]; defaultPreset: string } | null;
}

/** DSH 预设与权限默认值设置（原 SettingsModal 的 tab === "dsh-presets"）。 */
export function DshPresetsTab({ dshPresets, dshPermission }: DshPresetsTabProps) {
	const t = useT();
	const locale = useLocale();

	const defaultAgentPreset = dshPresets
		? sortAgentPresets(dshPresets.presets).find((p) => p.id === dshPresets.defaultPreset)
		: undefined;
	const defaultAgentPresetDesc = defaultAgentPreset
		? (defaultAgentPreset.broken ?? presetText(defaultAgentPreset, locale, t).description)
		: undefined;
	const hasUserAgentPreset = !!dshPresets?.presets.some((p) => p.trust === "user");
	const showPresetConfig =
		!!(dshPresets && dshPresets.presets.length > 0) || !!(dshPermission && dshPermission.options.length > 0);

	return (
		<div className="set-section">
			<div className="set-section-title">
				<FiSliders className="set-section-icon" />
				{t("dshPreset")} & {t("dshPerm")}
				<HintTip text={t("dshDefaultPresetDesc")} />
			</div>
			<p className="set-desc" style={{ marginTop: 4, marginBottom: 12 }}>
				{t("settingsEngineDshDesc")}
			</p>
			{showPresetConfig && (
				<div className="set-preset-config" style={{ marginTop: 8 }}>
					{dshPresets && dshPresets.presets.length > 0 && (
						<>
							<div className="set-mode-row">
								<label className="set-field-label">
									{t("dshDefaultPreset")}
									<HintTip text={t("dshDefaultPresetDesc")} />
								</label>
								<select
									className="set-select"
									value={dshPresets.defaultPreset}
									onChange={(e) => appSend({ type: "dsh_preset_default", preset: e.target.value })}
								>
									{sortAgentPresets(dshPresets.presets).map((p) => (
										<option key={p.id} value={p.id} disabled={!!p.broken}>
											{presetText(p, locale, t).name}
											{p.trust === "user" ? ` · ${t("dshPresetUser")}` : ""}
											{p.broken ? ` · ${t("dshPresetBroken")}` : ""}
										</option>
									))}
								</select>
							</div>
							{defaultAgentPresetDesc && <p className="set-preset-config-desc">{defaultAgentPresetDesc}</p>}
						</>
					)}
					{dshPermission && dshPermission.options.length > 0 && (
						<>
							<div className="set-mode-row" style={{ marginTop: 14 }}>
								<label className="set-field-label">
									{t("dshPermDefault")}
									<HintTip text={t("dshPermDefaultDesc")} />
								</label>
								<select
									className="set-select"
									value={dshPermission.defaultPreset}
									onChange={(e) => appSend({ type: "dsh_permission_default", preset: e.target.value })}
								>
									{DSH_PERMISSION_ORDER.filter((v) => dshPermission.options.some((o) => o.value === v)).map((v) => (
										<option key={v} value={v}>
											{t(permLabelKey(v))}
										</option>
									))}
								</select>
							</div>
							<p className="set-preset-config-desc">{t(permDescKey(dshPermission.defaultPreset))}</p>
						</>
					)}
				</div>
			)}
			{hasUserAgentPreset && <p className="set-hint">{t("dshPresetUserNote")}</p>}
		</div>
	);
}
