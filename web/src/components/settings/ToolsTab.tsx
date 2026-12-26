import { useEffect, useState } from "react";
import { FiShield, FiSliders, FiTool } from "react-icons/fi";
import { DSH_PERMISSION_ORDER, permLabelKey } from "../DshPermissionBar";
import { isZhLocale, useI18n, useT } from "../../i18n";
import { isImeComposingKey } from "../../ime-guard";
import type { UiPluginInfo, UiSettingsState } from "../../types";
import { HintTip } from "../HintTip";
import { FieldRow, type SettingsPatch, ToggleRow } from "./SettingsShared";
import { ToolFlowGrid } from "./ToolFlowGrid";

export interface ToolsTabProps {
	settings: UiSettingsState;
	plugins: UiPluginInfo[];
	dshPermission: { options: Array<{ value: string }>; defaultPreset: string } | null;
	isDsh: boolean;
	piPresetFiltering: boolean;
	piPresetName: string;
	blockedPresetCount: number;
	blockedPluginCount: number;
	isBlockedByPreset: (name: string) => boolean;
	disabledTools: Set<string>;
	disabledPlugins: Set<string>;
	approvalPolicy: UiSettingsState["approvalPolicy"];
	setPartial: (patch: SettingsPatch) => void;
	appSend: (msg: any) => void;
	onOpenApprovalRules: () => void;
	onEditToolPrompt: (name: string) => void;
}

export function ToolsTab({
	settings,
	plugins,
	dshPermission,
	isDsh,
	piPresetFiltering,
	piPresetName,
	blockedPresetCount,
	blockedPluginCount,
	isBlockedByPreset,
	disabledTools,
	disabledPlugins,
	approvalPolicy,
	setPartial,
	appSend,
	onOpenApprovalRules,
	onEditToolPrompt,
}: ToolsTabProps) {
	const t = useT();
	const { locale } = useI18n();
	const [expandedToolConfigs, setExpandedToolConfigs] = useState<Set<string>>(() => new Set());
	const toggleToolConfigExpand = (name: string) => {
		setExpandedToolConfigs((prev) => {
			const next = new Set(prev);
			if (next.has(name)) next.delete(name);
			else next.add(name);
			return next;
		});
	};

	const [idleMsDraft, setIdleMsDraft] = useState<string>(String(settings?.terminalBashIdleMs ?? 15000));
	useEffect(() => {
		setIdleMsDraft(String(settings?.terminalBashIdleMs ?? 15000));
	}, [settings?.terminalBashIdleMs]);
	const [maxMsDraft, setMaxMsDraft] = useState<string>(String(settings?.terminalBashMaxForegroundMs ?? 60000));
	useEffect(() => {
		setMaxMsDraft(String(settings?.terminalBashMaxForegroundMs ?? 60000));
	}, [settings?.terminalBashMaxForegroundMs]);
	const [watchdogMinDraft, setWatchdogMinDraft] = useState<string>(
		String(Math.round((settings?.toolWatchdogTimeoutMs ?? 1200000) / 60_000)),
	);
	useEffect(() => {
		setWatchdogMinDraft(String(Math.round((settings?.toolWatchdogTimeoutMs ?? 1200000) / 60_000)));
	}, [settings?.toolWatchdogTimeoutMs]);

	return (
		<div className="set-section">
			<div className="set-section-title">
				<FiTool className="set-section-icon" />
				{t("settingsTools")}
			</div>
			{piPresetFiltering && (
				<p className="set-catalog-hint warn">
					{t("toolsPresetBanner", { name: piPresetName, count: blockedPresetCount + blockedPluginCount })}{" "}
					<button
						type="button"
						className="chip"
						onClick={() => appSend({ type: "dsh_preset_default", preset: "standard" })}
					>
						{t("toolsBackToStandard")}
					</button>
				</p>
			)}
			<ToggleRow
				title={t("readDirEnabled")}
				tip={t("readDirEnabledDesc")}
				enabled={settings.readDirEnabled !== false}
				onToggle={() => setPartial({ readDirEnabled: settings.readDirEnabled === false })}
			/>
			{!isDsh && (
				<ToggleRow
					title={t("toolLazyLoading")}
					tip={t("toolLazyLoadingDesc")}
					enabled={settings.toolLazyLoading === true}
					onToggle={() => setPartial({ toolLazyLoading: settings.toolLazyLoading !== true })}
				/>
			)}

			<ToggleRow
				title={t("toolApprovalEnabled")}
				tip={isDsh ? t("toolApprovalDshNotice") : t("toolApprovalEnabledDesc")}
				enabled={!isDsh && settings.toolApprovalEnabled !== false}
				disabled={isDsh}
				onToggle={() => {
					if (isDsh) return;
					setPartial({ toolApprovalEnabled: settings.toolApprovalEnabled === false });
				}}
				action={
					!isDsh ? (
						<button
							type="button"
							className="tpl-chip"
							onClick={onOpenApprovalRules}
							title={t("settingsApprovalRulesDesc")}
						>
							<FiShield /> {t("manageApprovalRules")}
						</button>
					) : undefined
				}
			/>
			{isDsh && (
				<p className="set-catalog-hint warn" style={{ marginTop: 4, marginBottom: 8 }}>
					{t("toolApprovalDshNotice")}
				</p>
			)}
			{dshPermission && dshPermission.options.length > 0 && (
				<div className="set-mode-row" style={{ marginTop: 8, marginBottom: 8 }}>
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
			)}
			{approvalPolicy?.allowAll || (approvalPolicy?.categories.length ?? 0) > 0 ? (
				<div className="set-field" style={{ marginTop: 8 }}>
					<div className="set-field-label">
						{t("toolApprovalPolicyTitle")}
						<HintTip text={t("toolApprovalPolicyHint")} />
					</div>
					{approvalPolicy?.allowAll && (
						<div className="set-row">
							<span className="set-hint">{t("toolApprovalPolicyAllowAll")}</span>
							<button
								type="button"
								className="btn"
								onClick={() => appSend({ type: "set_approval_policy", allowAll: false })}
							>
								{t("toolApprovalPolicyRevoke")}
							</button>
						</div>
					)}
					{(approvalPolicy?.categories ?? []).map((c) => (
						<div className="set-row" key={c.id}>
							<span className="set-hint">{isZhLocale(locale) ? c.label : c.labelEn}</span>
							<button
								type="button"
								className="btn"
								onClick={() =>
									appSend({
										type: "set_approval_policy",
										categories: (approvalPolicy?.categories ?? []).filter((x) => x.id !== c.id).map((x) => x.id),
									})
								}
							>
								{t("toolApprovalPolicyRevoke")}
							</button>
						</div>
					))}
				</div>
			) : null}
			<FieldRow label={t("toolWatchdogTimeout")} tip={t("toolWatchdogTimeoutDesc")} htmlFor="tool-watchdog-timeout">
				<input
					id="tool-watchdog-timeout"
					className="set-input"
					type="number"
					min={0}
					step={1}
					placeholder={t("toolWatchdogOff")}
					value={watchdogMinDraft}
					onChange={(e) => setWatchdogMinDraft(e.target.value)}
					onBlur={() => {
						const raw = watchdogMinDraft.trim();
						const min = raw === "" ? 20 : Math.max(0, Math.floor(Number(raw) || 0));
						setWatchdogMinDraft(String(min));
						const ms = min * 60_000;
						if (ms !== settings.toolWatchdogTimeoutMs) {
							setPartial({ toolWatchdogTimeoutMs: ms });
						}
					}}
					onKeyDown={(e) => {
						if (isImeComposingKey(e.nativeEvent)) return;
						if (e.key === "Enter") (e.target as HTMLInputElement).blur();
					}}
				/>
			</FieldRow>
			<ToggleRow
				title={t("terminalBashTakeover")}
				tip={t("terminalBashTakeoverDesc")}
				enabled={settings.terminalBash}
				onToggle={() => setPartial({ terminalBash: !settings.terminalBash })}
			/>
			{settings.terminalBash && (
				<>
					<FieldRow label={t("terminalBashIdleMs")} tip={t("terminalBashIdleMsDesc")} htmlFor="tb-idle-ms">
						<input
							id="tb-idle-ms"
							className="set-input"
							type="number"
							min={0}
							step={1000}
							value={idleMsDraft}
							onChange={(e) => setIdleMsDraft(e.target.value)}
							onBlur={() => {
								const n = Math.max(0, Math.floor(Number(idleMsDraft) || 0));
								setIdleMsDraft(String(n));
								if (n !== settings.terminalBashIdleMs) {
									setPartial({ terminalBashIdleMs: n });
								}
							}}
						/>
					</FieldRow>
					<FieldRow
						label={t("terminalBashMaxForegroundMs")}
						tip={t("terminalBashMaxForegroundMsDesc")}
						htmlFor="tb-max-ms"
					>
						<input
							id="tb-max-ms"
							className="set-input"
							type="number"
							min={0}
							step={1000}
							value={maxMsDraft}
							onChange={(e) => setMaxMsDraft(e.target.value)}
							onBlur={() => {
								const n = Math.max(0, Math.floor(Number(maxMsDraft) || 0));
								setMaxMsDraft(String(n));
								if (n !== settings.terminalBashMaxForegroundMs) {
									setPartial({ terminalBashMaxForegroundMs: n });
								}
							}}
						/>
					</FieldRow>
				</>
			)}

			<ToolFlowGrid
				settings={settings}
				plugins={plugins}
				isDsh={isDsh}
				piPresetName={piPresetName}
				isBlockedByPreset={isBlockedByPreset}
				disabledTools={disabledTools}
				disabledPlugins={disabledPlugins}
				setPartial={setPartial}
				onEditToolPrompt={onEditToolPrompt}
			/>

			<div className="set-field-label">{t("toolsSectionOther")}</div>
			{(() => {
				const blocked = isBlockedByPreset("codemode");
				const active = !blocked && !disabledTools.has("codemode");
				if (!active) return null;
				const expanded = expandedToolConfigs.has("codemode");
				return (
					<div className="tool-sub-config-card">
						<div className="tool-sub-config-row">
							<label className="set-field-label">
								{t("codemodeModeLabel")}
								<HintTip text={t("codemodeModeHint")} />
							</label>
							<div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
								<button
									type="button"
									className={`set-icon-btn tool-sub-config-btn${expanded ? " active" : ""}`}
									title={expanded ? t("collapseSection") : t("expandSection")}
									aria-expanded={expanded}
									aria-label={expanded ? t("collapseSection") : t("expandSection")}
									onClick={() => toggleToolConfigExpand("codemode")}
								>
									<FiSliders />
								</button>
								<select
									className="set-select"
									style={{ width: "auto", minWidth: 140 }}
									value={settings.codemodeMode ?? "on"}
									onChange={(e) => setPartial({ codemodeMode: e.target.value as "on" | "only" })}
								>
									<option value="on">{t("codemodeModeOn")}</option>
									<option value="only">{t("codemodeModeOnly")}</option>
								</select>
							</div>
						</div>
						{expanded && (
							<div className="tool-sub-config-row">
								<label className="set-field-label">
									{t("codemodeInlineBudgetLabel")}
									<HintTip text={t("codemodeInlineBudgetHint")} />
								</label>
								<input
									type="number"
									className="set-input"
									style={{ width: 100, textAlign: "right" }}
									min={500}
									max={50000}
									step={500}
									value={settings.codemodeInlineBudget ?? 3000}
									onChange={(e) => {
										const val = parseInt(e.target.value, 10);
										if (!isNaN(val) && val > 0) {
											setPartial({ codemodeInlineBudget: val });
										}
									}}
								/>
							</div>
						)}
					</div>
				);
			})()}
		</div>
	);
}
