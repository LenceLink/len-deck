import type React from "react";
import type { MutableRefObject, ReactNode } from "react";
import { useT } from "../../i18n";
import type { UiLayoutPrefs, UiSettingsState, UiToolPromptOverride } from "../../types";
import { HintTip } from "../HintTip";
import type { BotDraftPatch } from "../BotDraftSettings";
import type { QuickAskPatch } from "../QuickAskSettings";

export function PromptOverrideEditor({
	mode,
	onModeChange,
	draft,
	onDraftChange,
	defaultPrompt,
	placeholder,
	rows = 4,
	onCommit,
	modeLabel,
	hint,
	focusRef,
}: {
	mode: "append" | "replace";
	onModeChange: (m: "append" | "replace") => void;
	draft: string;
	onDraftChange: (v: string) => void;
	defaultPrompt?: string;
	placeholder?: string;
	rows?: number;
	onCommit: (mode: "append" | "replace", text: string) => void;
	modeLabel?: string;
	hint?: ReactNode;
	focusRef?: MutableRefObject<boolean>;
}) {
	const t = useT();

	const commit = (targetMode: "append" | "replace", targetDraft: string) => {
		const text = targetMode === "replace" && defaultPrompt && targetDraft === defaultPrompt ? "" : targetDraft;
		onCommit(targetMode, text);
	};

	return (
		<>
			<FieldRow label={modeLabel ?? t("visionBridgePromptMode")}>
				<select
					className="set-select"
					value={mode}
					onChange={(e) => {
						const m = e.target.value as "append" | "replace";
						onModeChange(m);
						commit(m, draft);
					}}
				>
					<option value="append">{t("promptModeAppend")}</option>
					<option value="replace">{t("promptModeReplace")}</option>
				</select>
			</FieldRow>
			<textarea
				className="set-prompt-input"
				rows={rows}
				placeholder={placeholder}
				value={draft}
				onFocus={() => {
					if (focusRef) focusRef.current = true;
				}}
				onBlur={() => {
					if (focusRef) focusRef.current = false;
					commit(mode, draft);
				}}
				onChange={(e) => onDraftChange(e.target.value)}
			/>
			{hint && <p className="set-hint">{hint}</p>}
		</>
	);
}

export function ToggleRow({
	title,
	subtitle,
	tip,
	enabled,
	onToggle,
	action,
	disabled,
	onInfoClick,
	infoTitle,
}: {
	title: React.ReactNode;
	subtitle?: string;
	tip?: string;
	enabled: boolean;
	onToggle: () => void;
	action?: React.ReactNode;
	disabled?: boolean;
	onInfoClick?: () => void;
	infoTitle?: string;
}) {
	const t = useT();
	return (
		<div className="set-row">
			<div
				className={`set-row-info${onInfoClick ? " clickable" : ""}`}
				onClick={onInfoClick}
				title={infoTitle}
				style={onInfoClick ? { cursor: "pointer" } : undefined}
			>
				<div className="set-row-name">
					{title}
					{tip && <HintTip text={tip} />}
				</div>
				{subtitle && <div className="set-row-desc">{subtitle}</div>}
			</div>
			{action}
			<button
				type="button"
				className={`set-switch ${enabled ? "on" : ""}`}
				role="switch"
				aria-label={typeof title === "string" ? title : undefined}
				aria-checked={enabled}
				disabled={disabled}
				title={enabled ? t("settingsEnabled") : t("settingsDisabled")}
				onClick={disabled ? undefined : onToggle}
			>
				<span className="set-switch-knob" />
			</button>
		</div>
	);
}

export const OFFICIAL_PLUGINS_REPO_URL = "https://github.com/xing-shuyin/pi-web-ui-plugins";
export const OFFICIAL_PLUGIN_CATALOG_URL = "https://xing-shuyin.github.io/pi-web-ui-plugins/catalog.json";

const CATALOG_SYNC_RECENT_KEY = "pi-web-ui:catalog-sync-urls";
const CATALOG_SYNC_RECENT_MAX = 8;

export function loadCatalogSyncRecent(): string[] {
	try {
		const raw = localStorage.getItem(CATALOG_SYNC_RECENT_KEY);
		if (!raw) return [];
		const arr: unknown = JSON.parse(raw);
		if (!Array.isArray(arr)) return [];
		return arr.filter((s): s is string => typeof s === "string" && s.trim() !== "").slice(0, CATALOG_SYNC_RECENT_MAX);
	} catch {
		return [];
	}
}

export function rememberCatalogSyncUrl(url: string): string[] {
	const src = url.trim();
	if (!src) return loadCatalogSyncRecent();
	const next = [src, ...loadCatalogSyncRecent().filter((s) => s !== src)].slice(0, CATALOG_SYNC_RECENT_MAX);
	try {
		localStorage.setItem(CATALOG_SYNC_RECENT_KEY, JSON.stringify(next));
	} catch {}
	return next;
}

export function pluginOfficialUrl(entry?: { homepage?: string; source?: string } | null): string | null {
	if (entry?.homepage && /^https?:\/\//i.test(entry.homepage)) {
		return entry.homepage;
	}
	const src = entry?.source?.trim();
	if (!src) return null;
	if (/^https?:\/\//i.test(src)) return src;
	if (src.startsWith("git@github.com:")) {
		return `https://github.com/${src.slice("git@github.com:".length).replace(/\.git$/, "")}`;
	}
	const parts = src.split("/");
	if (parts.length === 2 && !parts[0].includes(":") && !parts[1].includes(":")) {
		return `https://github.com/${parts[0]}/${parts[1]}`;
	}
	if (parts.length > 2 && !src.includes(":")) {
		return `https://github.com/${parts[0]}/${parts[1]}/tree/main/${parts.slice(2).join("/")}`;
	}
	return null;
}

export function FieldRow({
	label,
	tip,
	htmlFor,
	children,
}: {
	label: string;
	tip?: string;
	htmlFor?: string;
	children: React.ReactNode;
}) {
	return (
		<div className="set-row set-field-row">
			<label className="set-row-name" htmlFor={htmlFor}>
				{label}
				{tip && <HintTip text={tip} />}
			</label>
			{children}
		</div>
	);
}

export interface SettingsPatch extends QuickAskPatch, BotDraftPatch {
	nativeCliInheritModel?: UiSettingsState["nativeCliInheritModel"];
	chatUploadMaxMb?: number;
	workspaceUploadMaxMb?: number;
	folderUploadMaxMb?: number;
	promptMode?: "append" | "replace";
	customSystemPrompt?: string;
	promptTemplate?: string;
	promptOverrides?: Record<string, string>;
	promptDisabled?: string[];
	toolPromptOverrides?: Record<string, UiToolPromptOverride>;
	disabledSkills?: string[];
	disabledExtensions?: string[];
	disabledPlugins?: string[];
	hiddenEngines?: string[];
	defaultEngine?: string | null;
	uiLayout?: UiLayoutPrefs;
	disabledAgentTools?: string[];
	toolOnDemandTools?: string[];
	disabledPluginTools?: string[];
	terminalToolsEnabled?: boolean;
	terminalBash?: boolean;
	terminalBashIdleMs?: number;
	terminalBashMaxForegroundMs?: number;
	toolWatchdogTimeoutMs?: number;
	readDirEnabled?: boolean;
	toolLazyLoading?: boolean;
	codemodeMode?: "on" | "only";
	codemodeInlineBudget?: number;
	toolApprovalEnabled?: boolean;
	questionnaireEnabled?: boolean;
	questionPresentation?: "queue" | "all" | "manual";
	toolApprovalPresentation?: "queue" | "all" | "manual";
	questionTimeoutSeconds?: number;
	goalModeEnabled?: boolean;
	parallelReminderEnabled?: boolean;
	autoResumeOnRestart?: boolean;
	thinkingWrap?: boolean;
	toolAutoCollapse?: boolean;
	toolsWrap?: boolean;
	mergeWorkCluster?: boolean;
	thinkingTranslateModel?: string | null;
	billionContextEnabled?: boolean;
	piElsewhereEnabled?: boolean;
	agyReviewAutoApprove?: boolean;
	agyNativeRollback?: boolean;
	agySteerOnSend?: boolean;
	agySteerDelaySec?: number;
	toolImagesEnabled?: boolean;
	engineIdleTimeoutMin?: number;
	engineKeepCount?: number;
	keepRecentMessages?: number;
	reversePagination?: boolean;
	showForkedParentSessions?: boolean;
	retainFinishedConversations?: boolean;
	openRecentSessionOnProjectSwitch?: boolean;
	devNoCache?: boolean;
	autoReload?: boolean;
	skillsFullText?: string[];
	skillsCatalogMaxDesc?: number;
	skillsCatalogShowLocation?: boolean;
	skillsCatalogBudget?: number;
	skillsMaxFileBytes?: number;
	skillsFullTextMaxBytes?: number;
	quickPhrases?: string[];
	quickPhrasesEnabled?: boolean;
	minimalNewChat?: boolean;
	preserveDraftAcrossConversations?: boolean;
	visionBridgeEnabled?: boolean;
	visionBridgeModel?: string | null;
	visionBridgePromptMode?: "append" | "replace";
	visionBridgePrompt?: string;
	scmCommitMsgPromptMode?: "append" | "replace";
	scmCommitMsgPrompt?: string;
	planModePromptMode?: "append" | "replace";
	planModePrompt?: string;
	planModeDefaultPrompt?: string;
	subagentDefaultModel?: string | null;
	subagentMaxDepth?: number;
	subagentAutoWakeMaxTurns?: number;
	retryMaxAttempts?: number;
	steeringMode?: "all" | "one-at-a-time";
	followUpMode?: "all" | "one-at-a-time";
	softCapTokens?: number;
	softCapByModel?: Record<string, number>;
	reviewPrompt?: string;
	reviewDisabledSkills?: string[];
	disabledMarkers?: string[];
}
