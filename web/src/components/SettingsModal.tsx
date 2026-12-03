import "../styles/settings.css";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { appConfirm } from "./AppDialog";
import { ENGINE_CATALOG } from "../../../server/engine-catalog";
import {
	FiAlertTriangle,
	FiAperture,
	FiArchive,
	FiBox,
	FiCheck,
	FiChevronDown,
	FiChevronLeft,
	FiChevronUp,
	FiClock,
	FiCpu,
	FiDownload,
	FiEdit2,
	FiEdit3,
	FiExternalLink,
	FiEye,
	FiEyeOff,
	FiFileText,
	FiFolder,
	FiGitBranch,
	FiGlobe,
	FiHelpCircle,
	FiKey,
	FiMessageSquare,
	FiMonitor,
	FiPackage,
	FiPlus,
	FiRefreshCw,
	FiSearch,
	FiSend,
	FiServer,
	FiSettings,
	FiShare2,
	FiShield,
	FiShoppingBag,
	FiVolume2,
	FiSliders,
	FiTool,
	FiTerminal,
	FiTrash2,
	FiUpload,
	FiUsers,
	FiX,
	FiZap,
} from "react-icons/fi";
import { CopyButton } from "./copy-button";
import { PluginIcon } from "../plugin-icon";
import { formatBytes } from "../format-bytes";
import { HintTip, TipButton } from "./HintTip";
import { SettingsMobileHome, type MobileSettingsGroup } from "./settings-mobile/SettingsMobileHome";
import { groupTabs } from "./settings-mobile/mobile-ia";
import { useNarrowLayout } from "./settings-mobile/use-narrow-layout";
import "./settings-mobile/settings-mobile.css";
import { sortAgentPresets, presetText } from "./DshPresetBar";
import { DSH_PERMISSION_ORDER, permDescKey, permLabelKey } from "./DshPermissionBar";
import { InstalledPluginsPanel } from "./InstalledPluginsPanel";
import { ToolPromptEditor } from "./ToolPromptEditor";
import { McpServersPanel } from "./McpServersPanel";
import { DeviceExecutionSettings } from "./DeviceExecutionSettings";
import { DesktopAppSettings } from "./DesktopAppSettings";
import { isDesktopShell } from "../desktop";
import { excludeBuiltinModules, isBuiltinModule } from "../../../server/builtin-modules";
import { SKILL_MARKETS, type SkillMarketCategory } from "../skill-catalog";
import { SUPPORTED_ENGINES } from "./EnginePicker";
import { Markdown } from "./Markdown";
import type {
	CommandDef,
	DshMarketPlugin,
	DshPatchFileInfo,
	DshPermissionOption,
	EngineId,
	RemoteMcpServer,
	RemoteSkillSummary,
	SchedulerTaskView,
	UiAgentPreset,
	UiAlign,
	UiApprovalRule,
	UiExtensionInfo,
	UiLayoutPrefs,
	UiSlotId,
	UiPluginCatalogEntry,
	UiPluginInfo,
	UiPluginUpdateInfo,
	UiSettingsState,
	UiSkillInfo,
	UiSubagentTemplate,
	UiToolPromptOverride,
} from "../types";
import { SchedulerPanel } from "./SchedulerPanel";
import { SoundSettingsPanel, TtsSettingsPanel } from "./SoundSettings";
import { NotifyToggle } from "./NotifyToggle";
import { playSound, type SoundSettings } from "../sounds";
import { speak, type TtsSettings } from "../tts";
import {
	clearPromptHistory,
	loadPromptHistory,
	loadPromptHistorySettings,
	savePromptHistorySettings,
} from "../prompt-history";
import { randomUuid } from "../uuid";
import { QuickAskSettings, type QuickAskPatch } from "./QuickAskSettings";
import { ApprovalRulesTab } from "./settings/ApprovalRulesTab";
import { DisplayTab } from "./settings/DisplayTab";
import { ModelsTab } from "./settings/ModelsTab";
import { PluginsTab } from "./settings/PluginsTab";
import { PromptTab } from "./settings/PromptTab";
import { SkillsExtensionsTab } from "./settings/SkillsExtensionsTab";
import { ToolsTab } from "./settings/ToolsTab";
import { FieldRow, PromptOverrideEditor, type SettingsPatch, ToggleRow } from "./settings/SettingsShared";
import { BotDraftSettings, type BotDraftPatch } from "./BotDraftSettings";
import type { UiExtensionInventoryEntry } from "../types";
import { SubagentTemplateWizard } from "./SubagentTemplateWizard";
import { formatTokenDraft, parseTokenInput } from "../token-input";
import {
	useWideChat,
	saveChatWidthSettings,
	useHideModelRow,
	saveHideModelRowSettings,
	useHideQuestionNav,
	saveHideQuestionNavSettings,
} from "../chat-width-settings";
import { usePresentAutoOpen, savePresentAutoOpen } from "../present-settings";
import { useSingleTildeStrikethrough, saveSingleTildeStrikethrough } from "../markdown-settings";
import { findMatchingSettingItem, getTabSearchItems } from "../settings-search-index";
import { useQuietMode, saveQuietModeSettings } from "../quiet-mode";
import { useProjectClickSwitch, saveProjectClickSwitch } from "../project-click-settings";
import { useProjectOrderManual, saveProjectOrderManual } from "../project-order-settings";
import { type SendKey, saveSendKeyPref, useEffectiveSendKey } from "../composer-keys";
import { useProjectTitle, saveTitleSettings } from "../title-settings";
import {
	useFaviconSettings,
	saveFaviconSettings,
	PRESET_FAVICON_COLORS,
	DEFAULT_FAVICON_COLOR,
	sanitizeHexColor,
} from "../favicon-settings";
import { sanitizeWallpaperUrl, fileToWallpaperUrl, saveWallpaperSettings, useWallpaperSettings } from "../wallpaper";
import { isZhLocale, useT, useI18n } from "../i18n";
import { appUrl } from "../base-url";
import { useEscapeKey } from "../shortcut-stack";
import {
	buildUiSlots,
	HIDDEN_FROM_LAYOUT_ITEM_IDS,
	REQUIRED_TOPBAR_ITEM_IDS,
	restoreAllUi,
	restoreUiItem,
	withPluginViewItems,
	type UiDiagnostic,
	type UiSlotEntry,
} from "../ui-slots";
import { ICON_EDIT_ALIGNS, alignLabel } from "../ui-layout-edit";
import type {
	CatalogSyncState,
	PluginInstallInspectState,
	PluginJobState,
	PresetCatalogState,
	PresetExportState,
	PresetImportState,
	PresetShareState,
} from "../use-chat";
import { PresetShareModal, type PresetShareTab } from "./PresetShareModal";
import { appSend, useAppGlobals, useEngineStatuses } from "../app-globals";
import { reconcileOverrideDraft, releaseConfirmedDrafts, useSettingsSync } from "../settings-sync";
import { quickPhraseDefaults } from "../quick-phrases";
import {
	DEFAULT_PROMPT_TEMPLATE,
	DEFAULT_PROMPT_DISABLED,
	PROMPT_TOKENS,
	estimatePromptTokens,
	collectTemplateTokens,
	effectiveTemplate,
	isReadonlyPromptSource,
	isLegacyPromptToken,
	overrideOf,
} from "../../../server/prompt-composer.js";
import { isWindowsPlatform } from "../notify";
import { AGENT_TOOL_CATALOG, filterToolsByPreset, presetShowsSkillCatalog } from "../../../server/tool-manager.js";

import {
	buildFlowCategories,
	buildOnDemandOptions,
	getFlowState,
	nextFlowState,
	applyFlowState,
	NEVER_LAZY_NAMES,
} from "../tool-inventory";

export interface SettingsTerminalBridge {
	create: (meta: {
		id: string;
		conversationId: string;
		title: string;
		cwd: string;
		cols: number;
		rows: number;
		running: boolean;
		exitCode: number | null;
		command?: CommandDef;
	}) => void;
	restart: (id: string) => void;
	select: (id: string) => void;
}

interface SettingsModalProps {
	initialSection?: "plugins";
	chat: {
		settings: UiSettingsState | null;
		plugins: UiPluginInfo[];
		pluginCatalog: UiPluginCatalogEntry[];
		pluginUpdates?: Record<string, UiPluginUpdateInfo> | null;
		checkingPluginUpdates?: boolean;
		pluginJobs: Record<string, PluginJobState>;
		catalogSync: CatalogSyncState | null;
		presetExport: PresetExportState | null;
		presetImport: PresetImportState | null;
		presetCatalog: PresetCatalogState | null;
		presetShare: PresetShareState | null;
		installInspect: PluginInstallInspectState | null;
		pluginsEpoch: number;
		pluginGrants: { pluginId: string; paths: string[] }[];
		pluginPermissions: {
			pluginId: string;
			family: "net" | "llm";
			hosts?: string[];
			models?: string[];
			reason?: string;
			grantedAt: number;
			session?: boolean;
		}[];
		dshPatches: { patchDir: string; files: DshPatchFileInfo[] } | null;
		dshMarket: {
			count: number;
			updated?: string;
			categories: Record<string, { en: string; zh: string }>;
			plugins: DshMarketPlugin[];
		} | null;
		dshPresets: { presets: UiAgentPreset[]; defaultPreset: string } | null;
		dshPermission: { options: DshPermissionOption[]; defaultPreset: string } | null;
		terminals: {
			id: string;
			title: string;
			conversationId: string;
			running: boolean;
			exitCode: number | null;
			command?: CommandDef;
		}[];
		state?: { cwd: string; conversationId: string; delegateMode?: boolean } | null;
		activeConversationId?: string | null;
		schedulerTasks: SchedulerTaskView[];
		mcpOAuthResult?: Extract<import("../types").ServerMessage, { type: "mcp_oauth_result" }> | null;
		mcpMarketResult?: {
			ok: boolean;
			servers: RemoteMcpServer[];
			total?: number;
			source: string;
			error?: string;
		} | null;
		skillMarketResult?: {
			ok: boolean;
			skills: RemoteSkillSummary[];
			repo: string;
			error?: string;
		} | null;
		skillContentResult?: {
			ok: boolean;
			skillId: string;
			content: string;
			error?: string;
		} | null;
	};
	terminal: SettingsTerminalBridge;
	onSwitchToTerminal: () => void;
	onClose: () => void;
	onOpenIconEdit?: () => void;
	onOpenManageModels?: () => void;
	sound: SoundSettings;
	onSoundChange: (settings: SoundSettings) => void;
	tts: TtsSettings;
	onTtsChange: (settings: TtsSettings) => void;
}

export { OFFICIAL_PLUGIN_CATALOG_URL, OFFICIAL_PLUGINS_REPO_URL, pluginOfficialUrl } from "./settings/SettingsShared";

type SettingsTab =
	| "models"
	| "prompt"
	| "quick-ask"
	| "bots"
	| "prompt-history"
	| "scheduler"
	| "tools"
	| "approval-rules"
	| "question"
	| "display"
	| "sound"
	| "quick"
	| "markers"
	| "skills"
	| "dsh-extensions"
	| "plugins"
	| "mcp"
	| "layout"
	| "review"
	| "vision"
	| "presets"
	| "dsh-presets"
	| "subagent-templates"
	| "device-collab"
	| "desktop";

export function SettingsModal({ chat, ...props }: SettingsModalProps) {
	const managedChat = useMemo(
		() => ({
			...chat,
			plugins: excludeBuiltinModules(chat.plugins ?? []),
			pluginCatalog: excludeBuiltinModules(chat.pluginCatalog ?? []),
			pluginGrants: (chat.pluginGrants ?? []).filter((entry) => !isBuiltinModule(entry.pluginId)),
			pluginPermissions: (chat.pluginPermissions ?? []).filter((entry) => !isBuiltinModule(entry.pluginId)),
			pluginUpdates: chat.pluginUpdates
				? Object.fromEntries(Object.entries(chat.pluginUpdates).filter(([id]) => !isBuiltinModule(id)))
				: chat.pluginUpdates,
			pluginJobs: Object.fromEntries(
				Object.entries(chat.pluginJobs ?? {}).filter(([, job]) => !isBuiltinModule(job.pluginId ?? "")),
			),
		}),
		[chat],
	);
	useEffect(() => {
		appSend({ type: "get_settings" });
	}, [chat.state?.cwd, chat.activeConversationId]);
	if (!chat.settings) return null;
	return <LoadedSettingsModal {...props} chat={managedChat} serverSettings={chat.settings} />;
}

function LoadedSettingsModal({
	chat,
	serverSettings,
	terminal,
	initialSection,
	onSwitchToTerminal,
	onClose,
	onOpenIconEdit,
	onOpenManageModels,
	sound,
	onSoundChange,
	tts,
	onTtsChange,
}: SettingsModalProps & { serverSettings: UiSettingsState }) {
	const t = useT();
	const { locale } = useI18n();
	const tt = (k: string) => t(k as Parameters<typeof t>[0]);
	const {
		settings,
		status: saveStatus,
		failedKeys: failedSaveKeys,
		patch: sendSettingsPatch,
		retry: retryFailedSave,
		pulse: pulseSaved,
	} = useSettingsSync(serverSettings, (patch) => appSend({ type: "set_settings", ...patch } as never));
	const approvalPolicy = settings?.approvalPolicy;
	const { engine, managed } = useAppGlobals();
	const engines = useEngineStatuses();
	const isDsh = engine === "dsh";
	const isClaude = engine === "claude";
	const isCodex = engine === "codex";
	const isPi = !isDsh && !isClaude && !isCodex;
	const defaultTab: SettingsTab = isClaude || isCodex || isDsh ? "models" : "prompt";
	const [tab, setTab] = useState<SettingsTab>(initialSection ?? defaultTab);
	// 窄屏改为「首页列表 → 推入二级页」；桌面维持左右分栏。
	const narrow = useNarrowLayout();
	// 带 initialSection 打开（如「管理插件」）时直接落在该页，否则停在首页。
	const [mobileHome, setMobileHome] = useState(() => !initialSection);
	const wasNarrow = useRef(narrow);
	useEffect(() => {
		// 只在「变窄」这一下回首页（宽屏拖窄 / 横竖屏切换），避免停在一个无法返回的二级页；
		// 首帧不触发，否则会覆盖 initialSection 的深链。
		if (narrow && !wasNarrow.current) setMobileHome(true);
		wasNarrow.current = narrow;
	}, [narrow]);
	const bodyRef = useRef<HTMLDivElement>(null);
	const pendingScrollTitleRef = useRef<string | null>(null);
	useEffect(() => {
		const targetTitle = pendingScrollTitleRef.current;
		if (!targetTitle) {
			bodyRef.current?.scrollTo({ top: 0 });
			return;
		}
		pendingScrollTitleRef.current = null;
		const raf = requestAnimationFrame(() => {
			const container = bodyRef.current;
			if (!container) return;
			const needle = targetTitle.toLowerCase();
			const candidates = container.querySelectorAll<HTMLElement>(
				".set-row, .set-field, .set-section-title, .set-field-label",
			);
			for (const el of candidates) {
				if ((el.textContent ?? "").toLowerCase().includes(needle)) {
					el.scrollIntoView({ behavior: "smooth", block: "center" });
					return;
				}
			}
			container.scrollTo({ top: 0 });
		});
		return () => cancelAnimationFrame(raf);
	}, [tab]);
	const railRef = useRef<HTMLElement>(null);
	// 拉取随手问可用模型列表，供「思考过程翻译模型」下拉选择复用
	const [qaModels, setQaModels] = useState<Array<{ provider: string; id: string; label: string }> | null>(null);
	useEffect(() => {
		const controller = new AbortController();
		(async () => {
			try {
				const res = await fetch(appUrl("/api/quick-ask/models"), {
					signal: controller.signal,
					credentials: "same-origin",
				});
				const data = (await res.json()) as { models?: Array<{ provider: string; id: string; label: string }> };
				if (res.ok && Array.isArray(data.models) && !controller.signal.aborted) {
					setQaModels(data.models);
				}
			} catch {}
		})();
		return () => controller.abort();
	}, []);
	// 本地聊天字号与界面字号缩放状态，点击档位时即时高亮并同步到 localStorage / CSS 变量
	const [chatFontSize, setChatFontSize] = useState<number>(() => {
		try {
			return Number(localStorage.getItem("pi-web-ui:chat-font-size")) || 14;
		} catch {
			return 14;
		}
	});
	const [uiFontScalePct, setUiFontScalePct] = useState<number>(() => {
		try {
			return Math.round((Number(localStorage.getItem("pi-web-ui:ui-font-scale")) || 1) * 100);
		} catch {
			return 100;
		}
	});
	useLayoutEffect(() => {
		railRef.current?.querySelector(".settings-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [tab]);

	const [inspectingSkill, setInspectingSkill] = useState<{ name: string; content?: string } | null>(null);
	const [inspectLoading, setInspectLoading] = useState(false);
	const [inspectCopied, setInspectCopied] = useState(false);

	useEffect(() => {
		if (chat.skillContentResult && inspectingSkill && chat.skillContentResult.skillId === inspectingSkill.name) {
			setInspectingSkill((prev) => (prev ? { ...prev, content: chat.skillContentResult?.content || "" } : null));
			setInspectLoading(false);
		}
	}, [chat.skillContentResult]);

	const handleOpenSkillInspect = (skillName: string) => {
		setInspectingSkill({ name: skillName });
		setInspectLoading(true);
		appSend({ type: "fetch_skill_content", repo: "local", skillId: skillName });
	};

	useEffect(() => {
		if (isDsh) {
			appSend({ type: "dsh_patches_list" });
			appSend({ type: "dsh_market_fetch" });
		}
	}, [isDsh]);

	const [promptTemplateDraft, setPromptTemplateDraft] = useState("");
	const promptTemplateDraftRef = useRef(promptTemplateDraft);
	promptTemplateDraftRef.current = promptTemplateDraft;
	const templateDebounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** 模板有未回执的本地修改：服务端快照不得覆盖（focus 只是其中一种情况） */
	const templateDirtyRef = useRef(false);

	const [promptOverridesDraft, setPromptOverridesDraft] = useState<Record<string, string>>({});
	const promptOverridesDraftRef = useRef(promptOverridesDraft);
	promptOverridesDraftRef.current = promptOverridesDraft;
	/** 已改但未拿到服务端回执的 token：草稿重建时必须保留，否则“保存了又变回去” */
	const overridesDirtyRef = useRef<Set<string>>(new Set());
	const overrideCommitTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
	const templateFocus = useRef(false);
	const overrideFocus = useRef<string | null>(null);
	const [dshCustomPromptDraft, setDshCustomPromptDraft] = useState("");
	const [dshPromptMode, setDshPromptMode] = useState<"append" | "replace">("append");
	const dshCustomPromptDraftRef = useRef("");
	const dshPromptFocus = useRef(false);
	const dshPromptDebounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const [vbPromptDraft, setVbPromptDraft] = useState("");
	const [vbPromptMode, setVbPromptMode] = useState<"append" | "replace">("append");
	const vbPromptFocus = useRef(false);
	const [scmMsgDraft, setScmMsgDraft] = useState("");
	const [scmMsgMode, setScmMsgMode] = useState<"append" | "replace">("append");
	const scmMsgFocus = useRef(false);
	const [planModeDraft, setPlanModeDraft] = useState("");
	const [planModeMode, setPlanModeMode] = useState<"append" | "replace">("append");
	const planModeFocus = useRef(false);
	const [reviewPromptDraft, setReviewPromptDraft] = useState("");
	const reviewPromptFocus = useRef(false);
	const [presetName, setPresetName] = useState("");
	const [presetShareFor, setPresetShareFor] = useState<{ name: string; tab: PresetShareTab } | null>(null);
	const [tplDraft, setTplDraft] = useState<UiSubagentTemplate | null>(null);
	const [tplIsNew, setTplIsNew] = useState(false);
	const [confirmTplDelete, setConfirmTplDelete] = useState<string | null>(null);
	const [editingToolPrompt, setEditingToolPrompt] = useState<string | null>(null);
	const toolPromptEdits = settings?.toolPromptOverrides ?? {};

	const applyToolPromptOverride = (name: string, override: UiToolPromptOverride | null) =>
		setPartial({ toolPromptOverrides: { [name]: override ?? {} } });
	const promptTokenEstimate = useMemo(
		() => estimatePromptTokens(settings?.effectiveSystemPrompt ?? ""),
		[settings?.effectiveSystemPrompt],
	);
	const toolsSchemaTokenEstimate = useMemo(
		() => estimatePromptTokens(settings?.toolsSchema ?? ""),
		[settings?.toolsSchema],
	);
	const totalContextTokenEstimate = promptTokenEstimate + toolsSchemaTokenEstimate;
	const effectiveSendKey = useEffectiveSendKey();
	const [phSettings, setPhSettings] = useState(() => loadPromptHistorySettings());
	const [phCount, setPhCount] = useState(() => {
		try {
			return loadPromptHistory().length;
		} catch {
			return 0;
		}
	});
	const [phClearConfirm, setPhClearConfirm] = useState(false);
	const refreshPhCount = () => {
		try {
			setPhCount(loadPromptHistory().length);
		} catch {
			setPhCount(0);
		}
	};
	useEffect(() => {
		if (tab === "prompt-history") refreshPhCount();
	}, [tab]);
	useEffect(() => {
		if (!phClearConfirm) return;
		const id = window.setTimeout(() => setPhClearConfirm(false), 3000);
		return () => window.clearTimeout(id);
	}, [phClearConfirm]);
	const [quickNew, setQuickNew] = useState("");
	const [quickEdit, setQuickEdit] = useState<{ index: number; value: string } | null>(null);
	type _I18nKeyPreserve = "pluginCatalogTabAll" | "pluginCatalogTabCustom";

	useEffect(() => {
		if (!settings) return;
		if (!templateDirtyRef.current) {
			setPromptTemplateDraft(settings.promptTemplate ?? "");
			promptTemplateDraftRef.current = settings.promptTemplate ?? "";
		}
		// 草稿 = 服务端真值 ⊕ 本地占用（dirty / 正在编辑）的 token。
		// 不能整块用服务端值重建：一次未回执的保存会被其它字段的回执抹掉，看起来就是“保存无效”。
		const keepTokens = new Set<string>(overridesDirtyRef.current);
		if (overrideFocus.current) keepTokens.add(overrideFocus.current);
		setPromptOverridesDraft((prev) => {
			const next = reconcileOverrideDraft(prev, settings.promptOverrides, keepTokens);
			promptOverridesDraftRef.current = next;
			return next;
		});
		setVbPromptMode(settings.visionBridgePromptMode);
		if (vbPromptFocus.current) return;
		setVbPromptDraft(
			vbPromptMode === "append" || settings.visionBridgePrompt
				? settings.visionBridgePrompt
				: settings.visionBridgeDefaultPrompt || "",
		);
		setScmMsgMode(settings.scmCommitMsgPromptMode);
		if (!scmMsgFocus.current) {
			setScmMsgDraft(
				settings.scmCommitMsgPromptMode === "append" || settings.scmCommitMsgPrompt
					? settings.scmCommitMsgPrompt
					: settings.scmCommitMsgDefaultPrompt || "",
			);
		}
		setPlanModeMode(settings.planModePromptMode);
		if (!planModeFocus.current) {
			setPlanModeDraft(
				settings.planModePromptMode === "append" || settings.planModePrompt
					? settings.planModePrompt
					: settings.planModeDefaultPrompt || "",
			);
		}
		if (!reviewPromptFocus.current) setReviewPromptDraft(settings.reviewPrompt);
		setDshPromptMode(settings.promptMode ?? "append");
		if (!dshPromptFocus.current) {
			setDshCustomPromptDraft(settings.customSystemPrompt ?? "");
			dshCustomPromptDraftRef.current = settings.customSystemPrompt ?? "";
		}
	}, [settings, vbPromptMode, scmMsgMode, planModeMode]);

	// 服务端回执到达：解除本地占用（用服务端快照比对，不能用叠加了本次补丁的 settings，否则永远算“已确认”）
	useEffect(() => {
		if (!serverSettings) return;
		const released = releaseConfirmedDrafts(
			overridesDirtyRef.current,
			promptOverridesDraftRef.current,
			serverSettings.promptOverrides,
		);
		if (released.size !== overridesDirtyRef.current.size) overridesDirtyRef.current = released;
		if (templateDirtyRef.current && templateSentRef.current === (serverSettings.promptTemplate ?? "")) {
			templateDirtyRef.current = false;
		}
	}, [serverSettings]);

	const [retryDraft, setRetryDraft] = useState<string>(String(settings?.retryMaxAttempts ?? 6));
	useEffect(() => {
		setRetryDraft(String(settings?.retryMaxAttempts ?? 6));
	}, [settings?.retryMaxAttempts]);
	const [keepRecentDraft, setKeepRecentDraft] = useState<string>(String(settings?.keepRecentMessages ?? 15));
	useEffect(() => {
		setKeepRecentDraft(String(settings?.keepRecentMessages ?? 15));
	}, [settings?.keepRecentMessages]);
	const [agySteerDelayDraft, setAgySteerDelayDraft] = useState<string>(String(settings?.agySteerDelaySec ?? 1.5));
	useEffect(() => {
		setAgySteerDelayDraft(String(settings?.agySteerDelaySec ?? 1.5));
	}, [settings?.agySteerDelaySec]);
	const [softCapDraft, setSoftCapDraft] = useState<string>(
		settings?.softCapTokens && settings.softCapTokens > 0 ? formatTokenDraft(settings.softCapTokens) : "",
	);
	useEffect(() => {
		setSoftCapDraft(
			settings?.softCapTokens && settings.softCapTokens > 0 ? formatTokenDraft(settings.softCapTokens) : "",
		);
	}, [settings?.softCapTokens]);
	const [newCapModel, setNewCapModel] = useState<string>("");
	const [newCapTokens, setNewCapTokens] = useState<string>("");

	const uiDiagnostics: UiDiagnostic[] = [];
	const uiSlots = buildUiSlots(withPluginViewItems(chat.plugins), {
		locale,
		t: (key: string) => t(key as Parameters<typeof t>[0]),
		disabledPlugins: chat.settings?.disabledPlugins ?? [],
		layout: chat.settings?.uiLayout,
		diagnostics: uiDiagnostics,
	});

	const disabledTools = new Set(settings.disabledAgentTools ?? []);
	const disabledToolsCount = disabledTools.size;

	const piPresetId = isDsh ? null : (chat.dshPresets?.defaultPreset ?? null);
	const piPresetFiltering = !!piPresetId && piPresetId !== "standard";
	const piPresetAllowed: Set<string> = piPresetFiltering
		? new Set(
				filterToolsByPreset(
					[...AGENT_TOOL_CATALOG.map((e) => e.name), "bash", "read", "edit", "write"],
					piPresetId ?? undefined,
				),
			)
		: new Set(AGENT_TOOL_CATALOG.map((e) => e.name));
	const piPresetName = presetText(
		chat.dshPresets?.presets.find((pp) => pp.id === piPresetId) ?? {
			id: piPresetId ?? "",
			trust: "system",
			isDefault: false,
		},
		locale,
		t,
	).name;
	const isBlockedByPreset = (name: string) => piPresetFiltering && !piPresetAllowed.has(name);
	const blockedPresetCount = piPresetFiltering
		? AGENT_TOOL_CATALOG.filter((e) => !piPresetAllowed.has(e.name)).length
		: 0;
	const blockedPluginCount = piPresetFiltering
		? chat.plugins
				.flatMap((pp) => pp.agentTools ?? [])
				.filter((pt) => !(settings.disabledPluginTools ?? []).includes(pt.name)).length
		: 0;

	const defaultAgentPreset = chat.dshPresets
		? sortAgentPresets(chat.dshPresets.presets).find((p) => p.id === chat.dshPresets!.defaultPreset)
		: undefined;
	const defaultAgentPresetDesc = defaultAgentPreset
		? (defaultAgentPreset.broken ?? presetText(defaultAgentPreset, locale, t).description)
		: undefined;
	const hasUserAgentPreset = !!chat.dshPresets?.presets.some((p) => p.trust === "user");
	const showPresetConfig =
		!!(chat.dshPresets && chat.dshPresets.presets.length > 0) ||
		!!(chat.dshPermission && chat.dshPermission.options.length > 0);

	const pluginUpdates = chat.pluginUpdates;
	const hasBuiltinPluginUpdate = Object.values(pluginUpdates ?? {}).some((u) => u.updatable && (u.builtin ?? false));
	const hasAnyPluginUpdate = Object.values(pluginUpdates ?? {}).some((u) => u.updatable);

	const inDesktopShell = isDesktopShell();

	const tabs: {
		id: SettingsTab;
		icon: React.ReactNode;
		label: string;
		count?: number;
		dot?: boolean;
		hint?: string;
	}[] = [
		...(onOpenManageModels
			? [
					{
						id: "models" as const,
						icon: <FiCpu />,
						label: t("settingsModelsAndProviders"),
					},
				]
			: []),
		...(isPi || isDsh ? [{ id: "prompt" as const, icon: <FiFileText />, label: t("settingsSystemPrompt") }] : []),
		{ id: "quick-ask" as const, icon: <FiMessageSquare />, label: t("quickAskSettingsTitle") },
		...(isPi ? [{ id: "bots" as const, icon: <FiCpu />, label: t("settingsBotsTitle") }] : []),
		{
			id: "prompt-history",
			icon: <FiClock />,
			label: t("settingsPromptHistory"),
			count: phCount,
		},
		...(isPi
			? [
					{
						id: "scheduler" as const,
						icon: <FiClock />,
						label: t("settingsScheduler"),
						count: chat.schedulerTasks.length || undefined,
					},
				]
			: []),
		...(isDsh
			? [{ id: "question" as const, icon: <FiHelpCircle />, label: t("settingsQuestionnaire") }]
			: isPi
				? [
						{
							id: "tools" as const,
							icon: <FiTool />,
							label: t("settingsTools"),
							count: disabledToolsCount + (settings.disabledMarkers?.length ?? 0) || undefined,
						},
						{
							id: "approval-rules" as const,
							icon: <FiShield />,
							label: t("settingsApprovalRules"),
							count: (settings.approvalRules ?? []).length || undefined,
						},
					]
				: []),
		{ id: "display", icon: <FiMessageSquare />, label: t("settingsMessageDisplay") },
		{ id: "sound", icon: <FiVolume2 />, label: t("settingsSoundVoice") },
		{ id: "quick", icon: <FiSend />, label: t("quickPhrases"), count: settings.quickPhrases.length },
		...(isPi
			? [{ id: "skills" as const, icon: <FiCpu />, label: t("settingsSkills"), count: settings.skills.length }]
			: []),
		...(isPi
			? [
					{
						id: "mcp" as const,
						icon: <FiServer />,
						label: t("settingsMcp"),
						count: (settings.mcpServers ?? []).length || undefined,
						dot: (settings.mcpServers ?? []).some((s) => s.status === "error"),
					},
				]
			: []),
		{
			id: "plugins",
			icon: <FiBox />,
			label: t("settingsExtensions"),
			count: chat.plugins.length + settings.extensions.length,
			dot: hasBuiltinPluginUpdate || hasAnyPluginUpdate,
		},
		...(isDsh
			? [
					{
						id: "dsh-extensions" as const,
						icon: <FiPackage />,
						label: t("dshPlugins"),
						count: chat.dshPatches?.files.length,
					},
				]
			: []),
		{ id: "layout", icon: <FiSliders />, label: t("uiLayoutTitle") },
		...(isClaude || isCodex
			? []
			: [{ id: "review" as const, icon: <FiZap />, label: t("settingsReview"), count: settings.reviewSkills.length }]),
		...(isPi ? [{ id: "vision" as const, icon: <FiEye />, label: t("settingsVisionBridge") }] : []),
		...(isPi
			? [
					{
						id: "presets" as const,
						icon: <FiSliders />,
						label: t("settingsPresets"),
						// 提示词模板（scope:"prompt"）展示在「系统提示词」页的模板库里，不占预设计数
						count: settings.presets.filter((p) => p.scope !== "prompt").length || undefined,
					},
				]
			: []),
		...(isDsh
			? [
					{
						id: "dsh-presets" as const,
						icon: <FiSliders />,
						label: `${t("dshPreset")} & ${t("dshPerm")}`,
						hint: t("dshDefaultPresetDesc"),
					},
				]
			: []),
		...(isPi
			? [
					{
						id: "subagent-templates" as const,
						icon: <FiUsers />,
						label: t("settingsSubagentTemplates"),
						count: settings.subagentTemplates.length,
					},
				]
			: []),
		...(isPi
			? [
					{
						id: "device-collab" as const,
						icon: <FiShare2 />,
						label: t("settingsDeviceCollab"),
						hint: t("settingsDeviceCollabHint"),
					},
				]
			: []),
		...(inDesktopShell
			? [
					{
						id: "desktop" as const,
						icon: <FiMonitor />,
						label: t("settingsDesktopApp"),
						hint: t("settingsStartupModeHint"),
					},
				]
			: []),
	];

	const [tabSearchQuery, setTabSearchQuery] = useState("");
	const searchInputRef = useRef<HTMLInputElement>(null);

	// 本地动作（如插件面板自己保存）后的「已保存」脉冲；真正的保存状态由 useSettingsSync 的回执驱动
	const triggerSyncState = pulseSaved;

	useEffect(() => {
		const handleKeyDown = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
				e.preventDefault();
				searchInputRef.current?.focus();
				searchInputRef.current?.select();
			} else if (
				e.key === "/" &&
				document.activeElement?.tagName !== "INPUT" &&
				document.activeElement?.tagName !== "TEXTAREA"
			) {
				e.preventDefault();
				searchInputRef.current?.focus();
				searchInputRef.current?.select();
			}
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, []);

	const TAB_GROUPS: Record<string, "core" | "tools" | "ui" | "advanced"> = {
		models: "core",
		prompt: "core",
		"quick-ask": "core",
		bots: "core",
		presets: "core",
		"dsh-presets": "core",
		"subagent-templates": "core",

		tools: "tools",
		"approval-rules": "tools",
		question: "tools",
		mcp: "tools",
		skills: "tools",
		plugins: "tools",
		layout: "ui",
		display: "ui",
		sound: "ui",
		quick: "ui",
		vision: "ui",

		"prompt-history": "advanced",
		scheduler: "advanced",
		review: "advanced",
		"dsh-extensions": "advanced",
		"device-collab": "advanced",
	};

	// 页签搜索同义词：译文随界面语言切换，每条 key 用逗号分隔（中英文逗号都认）。
	const tabKeywords = useMemo<Record<string, string[]>>(() => {
		const split = (value: string) =>
			value
				.split(/[,，]/)
				.map((word) => word.trim())
				.filter(Boolean);
		return {
			models: split(t("settingsSearchKeywordsModels")),
			prompt: split(t("settingsSearchKeywordsPrompt")),
			"quick-ask": split(t("settingsSearchKeywordsQuickAsk")),
			"prompt-history": split(t("settingsSearchKeywordsPromptHistory")),
			scheduler: split(t("settingsSearchKeywordsScheduler")),
			tools: split(t("settingsSearchKeywordsTools")),
			"approval-rules": split(t("settingsSearchKeywordsApprovalRules")),
			question: split(t("settingsSearchKeywordsQuestion")),
			display: split(t("settingsSearchKeywordsDisplay")),
			sound: split(t("settingsSearchKeywordsSound")),
			quick: split(t("settingsSearchKeywordsQuick")),
			skills: split(t("settingsSearchKeywordsSkills")),
			extensions: split(t("settingsSearchKeywordsExtensions")),
			plugins: split(t("settingsSearchKeywordsPlugins")),
			mcp: split(t("settingsSearchKeywordsMcp")),
			layout: split(t("settingsSearchKeywordsLayout")),
			review: split(t("settingsSearchKeywordsReview")),
			vision: split(t("settingsSearchKeywordsVision")),
			presets: split(t("settingsSearchKeywordsPresets")),
			"dsh-presets": split(t("settingsSearchKeywordsDshPresets")),
			"subagent-templates": split(t("settingsSearchKeywordsSubagentTemplates")),
			"device-collab": split(t("settingsSearchKeywordsDeviceCollab")),
		};
	}, [t]);

	const GROUP_LABELS = {
		core: t("settingsGroupCore"),
		tools: t("settingsGroupTools"),
		ui: t("settingsGroupUi"),
		advanced: t("settingsGroupAdvanced"),
	};

	const GROUP_KEYS: Array<"core" | "tools" | "ui" | "advanced"> = ["core", "tools", "ui", "advanced"];

	const tabSearchItems = useMemo(() => getTabSearchItems(t, isZhLocale(locale)), [t, locale]);

	const { filteredTabs, matchedItemByTab } = useMemo(() => {
		const q = tabSearchQuery.trim().toLowerCase();
		if (!q) return { filteredTabs: tabs, matchedItemByTab: {} as Record<string, string> };
		const matchedMap: Record<string, string> = {};
		const list = tabs.filter((tb) => {
			const itemHit = findMatchingSettingItem(tabSearchItems[tb.id] ?? [], q);
			if (itemHit) matchedMap[tb.id] = itemHit;
			if (tb.label.toLowerCase().includes(q) || tb.id.toLowerCase().includes(q)) return true;
			const kw = tabKeywords[tb.id];
			if (kw && kw.some((k) => k.toLowerCase().includes(q) || q.includes(k.toLowerCase()))) return true;
			return Boolean(itemHit);
		});
		return { filteredTabs: list, matchedItemByTab: matchedMap };
	}, [tabs, tabKeywords, tabSearchItems, tabSearchQuery]);

	useEffect(() => {
		if (!tabSearchQuery.trim()) return;
		if (filteredTabs.length > 0 && !filteredTabs.some((t) => t.id === tab)) {
			setTab(filteredTabs[0].id);
		}
	}, [filteredTabs, tab, tabSearchQuery]);

	// 移动端首页：复用页签清单与既有分组，不新增任何入口或文案。
	const mobileTabOf = (tb: (typeof tabs)[number]) => ({
		id: tb.id,
		icon: tb.icon,
		label: tb.label,
		count: tb.count,
		dot: tb.dot,
		// 目前只有引擎是「不点进去也该看到」的稳定短值，其余留空，避免造文案。
		value: tb.id === "models" ? engine : undefined,
	});
	const mobileGroups: MobileSettingsGroup[] = groupTabs(tabs, (id) => TAB_GROUPS[id] ?? "ui", GROUP_KEYS).map(
		(group) => ({
			key: group.key,
			label: GROUP_LABELS[group.key as keyof typeof GROUP_LABELS] ?? "",
			tabs: group.tabs.map(mobileTabOf),
		}),
	);
	const mobileResults = filteredTabs.map((tb) => {
		const groupLabel = GROUP_LABELS[(TAB_GROUPS[tb.id] ?? "ui") as keyof typeof GROUP_LABELS] ?? "";
		const hitItem = matchedItemByTab[tb.id];
		return {
			...mobileTabOf(tb),
			group: hitItem ? (groupLabel ? `${groupLabel} · ${hitItem}` : hitItem) : groupLabel,
		};
	});
	const showMobileHome = narrow && mobileHome;

	const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "Escape") {
			if (tabSearchQuery) {
				e.preventDefault();
				e.stopPropagation();
				setTabSearchQuery("");
			}
		} else if (e.key === "Enter") {
			if (filteredTabs.length > 0) {
				e.preventDefault();
				handleTabChange(filteredTabs[0].id);
			}
		}
	};

	useEffect(() => {
		if (tabs.length === 0) return;
		if (!tabs.some((t) => t.id === tab)) {
			setTab(tabs[0].id);
		}
	}, [tabs, tab]);

	const disabledSkills = new Set(settings.disabledSkills);
	const disabledExts = new Set(settings.disabledExtensions);

	const setPartial = (patch: SettingsPatch) => sendSettingsPatch(patch as unknown as Record<string, unknown>);

	const commitQuickEdit = () => {
		if (!quickEdit || !settings) return;
		const v = quickEdit.value.trim();
		const i = quickEdit.index;
		setQuickEdit(null);
		if (!v || v === settings.quickPhrases[i]) return;
		const next = [...settings.quickPhrases];
		next[i] = v;
		setPartial({ quickPhrases: next });
	};

	const fullTextSkills = new Set(settings.skillsFullText ?? []);
	const toggleSkillFullText = (name: string) => {
		const next = new Set(fullTextSkills);
		if (next.has(name)) next.delete(name);
		else next.add(name);
		setPartial({ skillsFullText: [...next] });
	};

	const disabledPlugins = new Set(settings.disabledPlugins ?? []);
	const installedPluginIds = new Set(chat.plugins.map((p) => p.id));
	const togglePlugin = (p: UiPluginInfo) => {
		const next = new Set(disabledPlugins);
		if (next.has(p.id)) next.delete(p.id);
		else next.add(p.id);
		setPartial({ disabledPlugins: [...next] });
	};

	const toggleExtension = (e: UiExtensionInfo) => {
		const next = new Set(disabledExts);
		if (next.has(e.id)) next.delete(e.id);
		else next.add(e.id);
		setPartial({ disabledExtensions: [...next] });
	};

	// #885 统一清单：服务端 inventory 优先（extension_inventory_data，含健康），缺席时用本地快照兜底聚合。
	// 自动刷新：extension_inventory_changed（mcp.json 监听 + broadcastMcpServers）触发重拉，前端防抖由服务端 600ms 承担。
	const inventoryDirty = (chat as { extensionInventoryDirty?: number }).extensionInventoryDirty ?? 0;
	const inventoryEntries: UiExtensionInventoryEntry[] = useMemo(() => {
		const server = (chat as { extensionInventory?: UiExtensionInventoryEntry[] | null }).extensionInventory;
		if (Array.isArray(server) && server.length > 0) return server;
		const out: UiExtensionInventoryEntry[] = [];
		for (const e of settings.extensions ?? []) {
			out.push({
				name: e.id,
				source: "cli",
				enabled: e.enabled,
				description: e.path ? `${t("settingsInventoryCliDesc")} ${e.path}` : t("settingsInventoryCliDesc"),
			});
		}
		for (const p of chat.plugins ?? []) {
			out.push({
				name: p.id,
				source: "webui",
				enabled: !(settings.disabledPlugins ?? []).includes(p.id),
				version: p.version,
				description: p.description?.trim() ? p.description.trim() : t("settingsInventoryWebuiDesc"),
				...(p.error?.trim() ? { error: p.error.trim() } : {}),
			});
		}
		for (const s of settings.mcpServers ?? []) {
			const err =
				typeof (s as { error?: unknown }).error === "string" && ((s as { error?: string }).error ?? "").trim()
					? ((s as { error?: string }).error ?? "").trim()
					: undefined;
			const status =
				typeof (s as { status?: unknown }).status === "string" ? ((s as { status?: string }).status ?? "") : "";
			const health = err
				? ("error" as const)
				: s.enabled === false
					? ("stopped" as const)
					: status === "running"
						? ("online" as const)
						: status === "error"
							? ("error" as const)
							: status === "stopped"
								? ("offline" as const)
								: undefined;
			const tools = Array.isArray((s as { tools?: unknown }).tools)
				? ((s as { tools?: unknown[] }).tools ?? [])
				: undefined;
			out.push({
				name: `mcp:${s.scope}:${s.name}`,
				source: "external",
				enabled: s.enabled !== false,
				description:
					typeof (s as { description?: unknown }).description === "string" &&
					((s as { description?: string }).description ?? "").trim()
						? ((s as { description?: string }).description ?? "").trim()
						: t("settingsInventoryMcpDesc", { scope: s.scope }),
				...(err ? { error: err } : {}),
				...(health ? { health } : {}),
				...(typeof tools?.length === "number" ? { toolCount: tools.length } : {}),
			});
		}
		out.sort((a, b) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name));
		return out;
	}, [chat, settings, t]);

	useEffect(() => {
		if (tab === "plugins") {
			try {
				appSend({ type: "extension_inventory", reqId: Date.now() % 1_000_000_000 } as never);
			} catch {}
		}
	}, [tab]);

	useEffect(() => {
		if (tab !== "plugins" || inventoryDirty === 0) return;
		try {
			appSend({ type: "extension_inventory", reqId: Date.now() % 1_000_000_000 } as never);
		} catch {}
	}, [tab, inventoryDirty]);

	const runTerminalCommand = (title: string, command: string) => {
		const cmd: CommandDef = {
			name: title,
			command,
			cwd: "${pwd}",
		};
		let targetId: string;
		const existing = chat.terminals.find((tm) => tm.title === title);
		if (existing) {
			terminal.restart(existing.id);
			appSend({
				type: "run_command",
				terminalId: existing.id,
				conversationId: existing.conversationId,
				command: cmd,
				cols: 80,
				rows: 24,
			});
			targetId = existing.id;
		} else {
			targetId = randomUuid();
			terminal.create({
				id: targetId,
				conversationId: chat.activeConversationId || chat.state?.conversationId || "",
				title,
				cwd: chat.state?.cwd ?? "",
				cols: 80,
				rows: 24,
				running: true,
				exitCode: null,
				command: cmd,
			});
		}
		terminal.select(targetId);
		onSwitchToTerminal();
		onClose();
	};

	const runUninstall = (pkgName: string) => {
		runTerminalCommand(`${t("uninstallTitle")} ${pkgName}`, `pi remove npm:${pkgName}`);
	};

	const uiLayoutSections: { slot: UiSlotId; labelKey: string }[] = [
		{ slot: "topbar.primary", labelKey: "uiLayoutTopbar" },
		{ slot: "topbar.overflow", labelKey: "uiLayoutTopbarOverflow" },
		{ slot: "notice.actions", labelKey: "uiLayoutNotice" },
		{ slot: "leftpanel.sections", labelKey: "uiLayoutLeftSections" },
		{ slot: "leftpanel.projects.actions", labelKey: "uiLayoutLeftProjectsActions" },
		{ slot: "leftpanel.project", labelKey: "uiLayoutLeftProject" },
		{ slot: "leftpanel.running.actions", labelKey: "uiLayoutLeftRunningActions" },
		{ slot: "leftpanel.running", labelKey: "uiLayoutLeftRunning" },
		{ slot: "leftpanel.history.actions", labelKey: "uiLayoutLeftHistoryActions" },
		{ slot: "leftpanel.history", labelKey: "uiLayoutLeftHistory" },
		{ slot: "leftpanel.sessions", labelKey: "uiLayoutLeftSessions" },
		{ slot: "chat.header", labelKey: "uiLayoutChatHeader" },
		{ slot: "chat.empty", labelKey: "uiLayoutChatEmpty" },
		{ slot: "message.actions", labelKey: "uiLayoutMessage" },
		{ slot: "goalbar.actions", labelKey: "uiLayoutGoalbar" },
		{ slot: "composer.leading", labelKey: "uiLayoutComposerLeading" },
		{ slot: "composer.actions", labelKey: "uiLayoutComposer" },
		{ slot: "rightpanel.tabs", labelKey: "uiLayoutRightPanel" },
		{ slot: "bottomdock.tabs", labelKey: "uiLayoutBottomDock" },
		{ slot: "terminal.toolbar", labelKey: "uiLayoutTerminal" },
		{ slot: "scm.toolbar", labelKey: "uiLayoutScm" },
		{ slot: "bottombar", labelKey: "uiLayoutBottombar" },
		{ slot: "file.preview.toolbar", labelKey: "uiLayoutFilePreview" },
		{ slot: "contextmenu.topbar", labelKey: "uiLayoutContextTopbar" },
		{ slot: "contextmenu.message", labelKey: "uiLayoutContextMessage" },
		{ slot: "contextmenu.session", labelKey: "uiLayoutContextSession" },
		{ slot: "contextmenu.project", labelKey: "uiLayoutContextProject" },
		{ slot: "contextmenu.file", labelKey: "uiLayoutContextFile" },
		{ slot: "contextmenu.search", labelKey: "uiLayoutContextSearch" },
		{ slot: "contextmenu.toolcall", labelKey: "uiLayoutContextToolcall" },
		{ slot: "tool.card.footer", labelKey: "uiLayoutToolCardFooter" },
		{ slot: "settings.pages", labelKey: "uiLayoutSettingsPages" },
		{ slot: "tasks.panel", labelKey: "uiLayoutTasksPanel" },
		{ slot: "modal.dialog", labelKey: "uiLayoutModal" },
		{ slot: "sidebar.left", labelKey: "uiLayoutSidebarLeft" },
		{ slot: "sidebar.right", labelKey: "uiLayoutSidebarRight" },
	];
	const uiAlignSlots: UiSlotId[] = ["bottombar", "composer.actions", "topbar.primary", "sidebar.left", "sidebar.right"];
	const verticalAlignSlot = (slot: string) => slot === "sidebar.left" || slot === "sidebar.right";
	const uiPositionSlots: UiSlotId[] = ["topbar.primary", "bottombar", "sidebar.left", "sidebar.right"];
	const [uiLayoutFilter, setUiLayoutFilter] = useState("");
	const uiSlotTitle = (slot: UiSlotId): string => {
		const found = uiLayoutSections.find((s) => s.slot === slot);
		return found ? t(found.labelKey as Parameters<typeof t>[0]) : slot;
	};
	const layout = chat.settings?.uiLayout;
	const setLayout = (patch: UiLayoutPrefs) => setPartial({ uiLayout: { ...layout, ...patch } });
	const toggleUiHidden = (entry: UiSlotEntry) => {
		const hidden = new Set(layout?.hidden ?? []);
		const shown = new Set(layout?.shown ?? []);
		if (entry.hidden) {
			hidden.delete(entry.id);
			shown.add(entry.id);
		} else {
			hidden.add(entry.id);
			shown.delete(entry.id);
		}
		setLayout({ hidden: [...hidden], shown: [...shown] });
	};
	const moveUiEntry = (allEntries: UiSlotEntry[], rowItems: UiSlotEntry[], id: string, delta: number) => {
		const groupKeys = rowItems.map((e) => e.id);
		const idx = groupKeys.indexOf(id);
		const target = idx + delta;
		if (idx < 0 || target < 0 || target >= groupKeys.length) return;
		const nextGroup = [...groupKeys];
		const [moved] = nextGroup.splice(idx, 1);
		if (moved === undefined) return;
		nextGroup.splice(target, 0, moved);
		const groupSet = new Set(groupKeys);
		const queue = [...nextGroup];
		const next = allEntries.map((e) => (groupSet.has(e.id) ? (queue.shift() as string) : e.id));
		const inSlot = new Set(allEntries.map((e) => e.id));
		const others = (layout?.order ?? []).filter((x) => !inSlot.has(x));
		setLayout({ order: [...others, ...next] });
	};
	const setUiAlign = (id: string, align: string) => {
		if (align !== "start" && align !== "center" && align !== "end") return;
		setLayout({ align: { ...layout?.align, [id]: align } });
	};
	const setUiSlot = (id: string, targetSlot: UiSlotId) => {
		const slots = { ...layout?.slots, [id]: targetSlot };
		setLayout({ slots });
	};
	const setUiLabel = (id: string, label: string) => {
		const labels = { ...layout?.labels };
		const name = label.trim().slice(0, 60);
		if (!name) delete labels[id];
		else labels[id] = name;
		setLayout({ labels });
	};
	const restoreUi = (id: string) => setPartial({ uiLayout: restoreUiItem(layout, id) });
	const restoreUiAll = () => setPartial({ uiLayout: restoreAllUi() });

	const toggleReviewSkill = (s: UiSkillInfo) => {
		const disabled = new Set(settings.reviewSkills.filter((x) => !x.enabled).map((x) => x.name));
		if (disabled.has(s.name)) disabled.delete(s.name);
		else disabled.add(s.name);
		setPartial({ reviewDisabledSkills: [...disabled] });
	};

	/** 服务端已确认的模板值（未回执前不得被服务端快照覆盖） */
	const templateSentRef = useRef<string | null>(null);

	const clearOverrideTimer = (token: string) => {
		const timer = overrideCommitTimers.current.get(token);
		if (timer) {
			clearTimeout(timer);
			overrideCommitTimers.current.delete(token);
		}
	};

	const flushAllDrafts = () => {
		if (templateDebounceTimer.current) {
			clearTimeout(templateDebounceTimer.current);
			templateDebounceTimer.current = null;
		}
		const curTpl = promptTemplateDraftRef.current;
		if (curTpl !== (serverSettings?.promptTemplate ?? "")) {
			templateDirtyRef.current = true;
			templateSentRef.current = curTpl;
			setPartial({ promptTemplate: curTpl });
		}
		templateFocus.current = false;

		for (const token of overrideCommitTimers.current.keys()) clearOverrideTimer(token);
		const curOvs = promptOverridesDraftRef.current;
		// 比对基准必须是服务端真值：拿叠加了 pending 的 settings 比会把未回执的修改当成已保存
		const savedOvs = serverSettings?.promptOverrides ?? {};
		const patchOvs: Record<string, string> = {};
		let hasOvsDiff = false;
		for (const tk of new Set([...Object.keys(curOvs), ...overridesDirtyRef.current])) {
			const val = curOvs[tk] ?? "";
			const def = settings?.promptSourceDefaults?.[tk] ?? "";
			const effVal = val.trim() && val === def ? "" : val;
			if (effVal !== (savedOvs[tk] ?? "")) {
				patchOvs[tk] = effVal;
				hasOvsDiff = true;
			}
		}
		if (hasOvsDiff) {
			for (const tk of Object.keys(patchOvs)) overridesDirtyRef.current.add(tk);
			setPartial({ promptOverrides: patchOvs });
		}
		overrideFocus.current = null;

		if (dshPromptDebounceTimer.current) {
			clearTimeout(dshPromptDebounceTimer.current);
			dshPromptDebounceTimer.current = null;
		}
		const curDshPrompt = dshCustomPromptDraftRef.current;
		if (curDshPrompt !== (serverSettings?.customSystemPrompt ?? "")) {
			setPartial({ customSystemPrompt: curDshPrompt });
		}
		dshPromptFocus.current = false;
	};

	const handleClose = () => {
		flushAllDrafts();
		onClose();
	};

	const handleTabChange = (nextTab: SettingsTab) => {
		flushAllDrafts();
		const hitItem = tabSearchQuery.trim() ? matchedItemByTab[nextTab] : undefined;
		pendingScrollTitleRef.current = hitItem ?? null;
		setTab(nextTab);
		if (narrow) setMobileHome(false);
	};

	useEscapeKey(handleClose, !tplDraft && !editingToolPrompt && !presetShareFor && !inspectingSkill);
	useEscapeKey(() => setInspectingSkill(null), Boolean(inspectingSkill));

	useEffect(() => {
		return () => {
			flushAllDrafts();
		};
	}, []);

	return (
		<div className={`modal-backdrop${narrow ? " settings-mobile-backdrop" : ""}`} onClick={handleClose}>
			<div
				className={`modal settings-modal${narrow ? " is-mobile" : ""}${showMobileHome ? " is-mobile-home" : ""}`}
				onClick={(e) => e.stopPropagation()}
			>
				<div className="modal-head settings-cmd-head">
					<div className="settings-head-brand">
						{narrow && (
							<button
								type="button"
								className="settings-mobile-back"
								onClick={() => setMobileHome(true)}
								aria-label={t("settingsTitle")}
								title={t("settingsTitle")}
							>
								<FiChevronLeft aria-hidden="true" />
							</button>
						)}
						<FiSettings className="modal-head-icon" />
						<h2>{narrow ? (tabs.find((item) => item.id === tab)?.label ?? t("settingsTitle")) : t("settingsTitle")}</h2>
						<HintTip text={t("settingsDesc")} />
					</div>

					<div className="settings-cmd-wrap">
						<FiSearch className="settings-cmd-icon" />
						<input
							ref={searchInputRef}
							type="text"
							className="settings-cmd-input"
							placeholder={t("settingsSearchPlaceholder")}
							value={tabSearchQuery}
							onChange={(e) => setTabSearchQuery(e.target.value)}
							onKeyDown={handleSearchKeyDown}
						/>
						{tabSearchQuery ? (
							<button
								type="button"
								className="settings-cmd-clear"
								aria-label="Clear search"
								onClick={() => setTabSearchQuery("")}
							>
								<FiX />
							</button>
						) : (
							<span className="settings-kbd-chip">
								{typeof navigator !== "undefined" && /mac/i.test(navigator.userAgent) ? "⌘K" : "Ctrl K"}
							</span>
						)}
					</div>

					<div className="settings-head-actions">
						<button
							type="button"
							className={`settings-live-pill${saveStatus === "saving" ? " syncing" : ""}${
								saveStatus === "failed" ? " failed" : ""
							}`}
							title={
								saveStatus === "failed"
									? failedSaveKeys.length > 0
										? `${t("settingsSaveFailed")} · ${failedSaveKeys.join(", ")}`
										: t("settingsSaveFailed")
									: t("settingsAutoSavedTip")
							}
							onClick={saveStatus === "failed" ? retryFailedSave : undefined}
						>
							<span className="settings-live-dot" />
							<span className="settings-live-text">
								{saveStatus === "saving"
									? t("settingsSaveSaving")
									: saveStatus === "failed"
										? t("settingsSaveFailed")
										: t("settingsSaveSaved")}
							</span>
						</button>
						<button
							type="button"
							className="modal-close settings-modal-close"
							aria-label={t("close")}
							onClick={handleClose}
						>
							<FiX />
						</button>
					</div>
				</div>

				<div className="settings-layout">
					<nav className="settings-rail" aria-label={t("settingsTitle")} ref={railRef}>
						{tabSearchQuery.trim() ? (
							filteredTabs.length > 0 ? (
								filteredTabs.map((tb) => (
									<button
										key={tb.id}
										type="button"
										data-tab={tb.id}
										className={`settings-tab${tab === tb.id ? " active" : ""}`}
										aria-current={tab === tb.id ? "true" : undefined}
										title={matchedItemByTab[tb.id] ? `${tb.label} · ${matchedItemByTab[tb.id]}` : (tb.hint ?? tb.label)}
										onClick={() => handleTabChange(tb.id)}
									>
										<span className="settings-tab-icon">{tb.icon}</span>
										<span className="settings-tab-label">{tb.label}</span>
										{tb.count !== undefined && <span className="set-count">{tb.count}</span>}
										{tb.dot && <span className="update-dot" style={{ marginLeft: 4 }} />}
									</button>
								))
							) : (
								<div className="settings-search-empty">{t("settingsSearchEmpty")}</div>
							)
						) : (
							GROUP_KEYS.map((grpKey) => {
								const grpTabs = tabs.filter((tb) => (TAB_GROUPS[tb.id] ?? "ui") === grpKey);
								if (grpTabs.length === 0) return null;
								return (
									<div key={grpKey} className="settings-group">
										<div className="settings-group-title">{GROUP_LABELS[grpKey]}</div>
										{grpTabs.map((tb) => (
											<button
												key={tb.id}
												type="button"
												data-tab={tb.id}
												className={`settings-tab${tab === tb.id ? " active" : ""}`}
												aria-current={tab === tb.id ? "true" : undefined}
												title={
													matchedItemByTab[tb.id] ? `${tb.label} · ${matchedItemByTab[tb.id]}` : (tb.hint ?? tb.label)
												}
												onClick={() => handleTabChange(tb.id)}
											>
												<span className="settings-tab-icon">{tb.icon}</span>
												<span className="settings-tab-label">{tb.label}</span>
												{tb.count !== undefined && <span className="set-count">{tb.count}</span>}
												{tb.dot && <span className="update-dot" style={{ marginLeft: 4 }} />}
											</button>
										))}
									</div>
								);
							})
						)}
					</nav>
					{showMobileHome && (
						<SettingsMobileHome
							groups={mobileGroups}
							results={mobileResults}
							query={tabSearchQuery}
							onQueryChange={setTabSearchQuery}
							onOpen={(id) => handleTabChange(id as SettingsTab)}
							onClose={handleClose}
							saveStatus={saveStatus}
							onRetrySave={retryFailedSave}
						/>
					)}
					<div className="modal-body" ref={bodyRef}>
						{tab === "models" && (
							<ModelsTab
								settings={settings}
								engine={engine}
								engines={engines}
								isCodex={isCodex}
								isClaude={isClaude}
								isDsh={isDsh}
								setPartial={setPartial}
								appSend={appSend}
								runTerminalCommand={runTerminalCommand}
								onOpenManageModels={onOpenManageModels}
							/>
						)}

						{tab === "prompt" && (
							<PromptTab
								settings={settings}
								serverSettings={serverSettings}
								isDsh={isDsh}
								promptTokenEstimate={promptTokenEstimate}
								toolsSchemaTokenEstimate={toolsSchemaTokenEstimate}
								totalContextTokenEstimate={totalContextTokenEstimate}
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
								dshPromptMode={dshPromptMode}
								setDshPromptMode={setDshPromptMode}
								dshCustomPromptDraft={dshCustomPromptDraft}
								setDshCustomPromptDraft={setDshCustomPromptDraft}
								dshCustomPromptDraftRef={dshCustomPromptDraftRef}
								dshPromptFocus={dshPromptFocus}
								dshPromptDebounceTimer={dshPromptDebounceTimer}
								scmMsgMode={scmMsgMode}
								setScmMsgMode={setScmMsgMode}
								scmMsgDraft={scmMsgDraft}
								setScmMsgDraft={setScmMsgDraft}
								scmMsgFocus={scmMsgFocus}
								planModeMode={planModeMode}
								setPlanModeMode={setPlanModeMode}
								planModeDraft={planModeDraft}
								setPlanModeDraft={setPlanModeDraft}
								planModeFocus={planModeFocus}
								setPartial={setPartial}
								appSend={appSend}
								onJumpToModels={() => handleTabChange("models")}
								onOpenPresetShare={setPresetShareFor}
							/>
						)}

						{tab === "quick-ask" && <QuickAskSettings settings={settings} onChange={setPartial} />}
						{tab === "bots" && <BotDraftSettings settings={settings} onChange={setPartial} />}

						{tab === "scheduler" && !isDsh && (
							<SchedulerPanel
								tasks={chat.schedulerTasks}
								cwd={chat.state?.cwd ?? ""}
								models={settings.subagentModels}
							/>
						)}
						{tab === "prompt-history" && (
							<div className="set-section">
								<div className="set-section-title">
									<FiClock className="set-section-icon" />
									{t("settingsPromptHistory")}
									<HintTip text={t("settingsPromptHistoryDesc")} />
									<span className="set-count">{t("promptHistoryCount", { n: String(phCount) })}</span>
								</div>
								{phCount === 0 ? (
									<p className="set-empty">{t("promptHistoryEmpty")}</p>
								) : (
									<p className="set-hint">{t("promptHistoryCount", { n: String(phCount) })}</p>
								)}
								<FieldRow label={t("promptHistoryMax")} tip={t("promptHistoryMaxHint")} htmlFor="ph-max">
									<input
										id="ph-max"
										className="set-input"
										type="number"
										min={1}
										max={500}
										step={1}
										value={String(phSettings.maxEntries)}
										onChange={(e) => {
											const v = Math.floor(Number(e.target.value) || 0);
											const next = { ...phSettings, maxEntries: v };
											setPhSettings(next);
										}}
										onBlur={() => {
											const norm = { ...phSettings };
											if (!Number.isFinite(norm.maxEntries) || norm.maxEntries < 1) norm.maxEntries = 1;
											if (norm.maxEntries > 500) norm.maxEntries = 500;
											norm.maxEntries = Math.floor(norm.maxEntries);
											setPhSettings(norm);
											savePromptHistorySettings(norm);
											refreshPhCount();
										}}
									/>
								</FieldRow>
								<ToggleRow
									title={t("promptHistoryCharLimit")}
									tip={t("promptHistoryCharLimitHint")}
									enabled={phSettings.charLimitEnabled}
									onToggle={() => {
										const next = { ...phSettings, charLimitEnabled: !phSettings.charLimitEnabled };
										setPhSettings(next);
										savePromptHistorySettings(next);
										refreshPhCount();
									}}
								/>
								{phSettings.charLimitEnabled && (
									<FieldRow label={t("promptHistoryCharLimit")} htmlFor="ph-char-limit">
										<input
											id="ph-char-limit"
											className="set-input"
											type="number"
											min={100}
											max={20000}
											step={100}
											placeholder={t("promptHistoryCharLimitPlaceholder")}
											value={String(phSettings.charLimit)}
											onChange={(e) => {
												const v = Math.floor(Number(e.target.value) || 0);
												setPhSettings({ ...phSettings, charLimit: v });
											}}
											onBlur={() => {
												let v = Math.floor(Number(phSettings.charLimit) || 0);
												if (!Number.isFinite(v) || v < 100) v = 100;
												if (v > 20000) v = 20000;
												const norm = { ...phSettings, charLimit: v };
												setPhSettings(norm);
												savePromptHistorySettings(norm);
												refreshPhCount();
											}}
										/>
									</FieldRow>
								)}
								<div className="set-field" style={{ marginTop: 12 }}>
									<button
										type="button"
										className={`set-uninstall${phClearConfirm ? " confirm" : ""}`}
										disabled={phCount === 0}
										title={phCount === 0 ? t("promptHistoryEmpty") : t("promptHistoryClear")}
										onClick={() => {
											if (!phClearConfirm) {
												setPhClearConfirm(true);
												return;
											}
											clearPromptHistory();
											setPhClearConfirm(false);
											refreshPhCount();
										}}
									>
										<FiTrash2 /> {phClearConfirm ? t("promptHistoryClearConfirm") : t("promptHistoryClear")}
									</button>
									{phCount > 0 && (
										<span className="set-hint" style={{ marginLeft: 8 }}>
											{t("promptHistoryCount", { n: String(phCount) })}
										</span>
									)}
								</div>
								<p className="set-hint">
									<FiArchive style={{ verticalAlign: "-2px", marginRight: 4 }} />
									{t("settingsPromptHistoryDesc")}
								</p>
							</div>
						)}

						{tab === "tools" && (
							<ToolsTab
								settings={settings}
								plugins={chat.plugins}
								dshPermission={chat.dshPermission}
								isDsh={isDsh}
								piPresetFiltering={piPresetFiltering}
								piPresetName={piPresetName}
								blockedPresetCount={blockedPresetCount}
								blockedPluginCount={blockedPluginCount}
								isBlockedByPreset={isBlockedByPreset}
								disabledTools={disabledTools}
								disabledPlugins={disabledPlugins}
								approvalPolicy={approvalPolicy}
								setPartial={setPartial}
								appSend={appSend}
								onOpenApprovalRules={() => setTab("approval-rules")}
								onEditToolPrompt={(name) => setEditingToolPrompt(name)}
							/>
						)}

						{tab === "question" && (
							<div className="set-section">
								<div className="set-section-title">
									<FiHelpCircle className="set-section-icon" />
									{t("settingsQuestionnaire")}
								</div>
								<ToggleRow
									title={t("questionnaireEnabled")}
									tip={`${t("questionnaireEnabledDesc")}\n${t("questionnaireOffHint")}`}
									enabled={settings.questionnaireEnabled}
									onToggle={() => setPartial({ questionnaireEnabled: !settings.questionnaireEnabled })}
								/>
							</div>
						)}

						{tab === "display" && (
							<DisplayTab settings={settings} isDsh={isDsh} isPi={isPi} qaModels={qaModels} setPartial={setPartial} />
						)}

						{tab === "sound" && (
							<div className="set-section">
								<div className="set-section-title">
									<FiVolume2 className="set-section-icon" />
									{t("settingsSoundVoice")}
								</div>
								<SoundSettingsPanel
									settings={sound}
									onChange={onSoundChange}
									onPreview={(kind) => playSound(kind, sound)}
								/>
								<NotifyToggle />
								<TtsSettingsPanel
									settings={tts}
									onChange={onTtsChange}
									onPreview={() => speak(t("ttsPreviewLine"), { ...tts, enabled: true })}
								/>
							</div>
						)}

						{tab === "quick" && (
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
																onClick={() =>
																	setPartial({ quickPhrases: settings.quickPhrases.filter((_, j) => j !== i) })
																}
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
						)}

						{(tab === "skills" || tab === "dsh-extensions") && (
							<SkillsExtensionsTab
								tab={tab}
								settings={settings}
								engine={engine}
								isDsh={isDsh}
								isPi={isPi}
								piPresetFiltering={piPresetFiltering}
								piPresetId={piPresetId}
								piPresetName={piPresetName}
								fullTextSkills={fullTextSkills}
								setPartial={setPartial}
								onToggleSkillFullText={toggleSkillFullText}
								onInspectSkill={handleOpenSkillInspect}
								chat={chat}
								appSend={appSend}
							/>
						)}
						{tab === "layout" && (
							<div className="set-section">
								<div className="set-section-title">
									<FiSliders className="set-section-icon" />
									{t("uiLayoutTitle")}
									{onOpenIconEdit && (
										<button
											type="button"
											className="set-uninstall"
											style={{ marginLeft: "auto" }}
											title={t("uiIconEditHint")}
											onClick={onOpenIconEdit}
										>
											<FiEdit2 />
											{t("uiIconEdit")}
										</button>
									)}
									<button
										type="button"
										className="set-uninstall"
										style={onOpenIconEdit ? undefined : { marginLeft: "auto" }}
										onClick={restoreUiAll}
									>
										{t("uiLayoutRestoreAll")}
									</button>
								</div>
								<div className="set-note">{t("uiLayoutHint")}</div>
								<label className="set-toggle" title="sideDockFloat">
									<input
										type="checkbox"
										checked={layout?.sideDockFloat === true}
										onChange={(e) => setLayout({ sideDockFloat: e.target.checked })}
									/>
									<span>{t("uiLayoutSideDockFloat")}</span>
								</label>
								{uiDiagnostics.length > 0 &&
									(() => {
										const hasIssues = uiDiagnostics.some((d) => d.level === "warn" || d.level === "error");
										return (
											<details
												className={`set-ui-diag${hasIssues ? "" : " info-only"}`}
												open={uiDiagnostics.some((d) => d.level === "error")}
											>
												<summary>
													{hasIssues ? "⚠ " : "ℹ "}
													{t("uiLayoutDiagTitle", { n: uiDiagnostics.length })}
												</summary>
												<ul className="set-ui-diag-list">
													{uiDiagnostics.map((d, i) => (
														<li
															key={`${d.pluginId ?? "host"}:${d.entryId ?? i}`}
															className={`set-ui-diag-item ${d.level}`}
														>
															{d.pluginId ? <code>{d.pluginId}</code> : null}
															{d.entryId ? <code>{d.entryId}</code> : null}
															<span>{d.message}</span>
														</li>
													))}
												</ul>
												<div className="set-ui-diag-hint">{t("uiLayoutDiagHint")}</div>
											</details>
										);
									})()}
								<input
									className="set-ui-filter"
									value={uiLayoutFilter}
									placeholder={t("uiLayoutSearch")}
									aria-label={t("uiLayoutSearch")}
									onChange={(e) => setUiLayoutFilter(e.target.value)}
								/>
								{uiLayoutSections.map(({ slot, labelKey }) => {
									const entries = (uiSlots[slot] ?? []).filter(
										(e) =>
											(isDsh ||
												(e.id !== "host:composer-dsh-perm" &&
													e.id !== "host:composer-dsh-preset" &&
													e.id !== "host:goal-plan")) &&
											!HIDDEN_FROM_LAYOUT_ITEM_IDS.has(e.id),
									);
									const q = uiLayoutFilter.trim().toLowerCase();
									const grouped = !q && uiAlignSlots.includes(slot);
									const segments: { align: string | null; items: UiSlotEntry[] }[] = grouped
										? (["start", "center", "end"] as const)
												.map((align) => ({ align, items: entries.filter((e) => e.align === align) }))
												.filter((g) => g.items.length > 0)
										: [
												{
													align: null,
													items: q
														? entries.filter((e) => `${e.label} ${e.id} ${e.source}`.toLowerCase().includes(q))
														: entries,
												},
											];
									const total = segments.reduce((n, g) => n + g.items.length, 0);
									if (q && total === 0) return null;
									const renderRow = (it: UiSlotEntry, rowItems: UiSlotEntry[]) => {
										const idx = rowItems.findIndex((e) => e.id === it.id);
										const required = REQUIRED_TOPBAR_ITEM_IDS.has(it.id);
										return (
											<div key={it.id} className="set-row">
												<label className="set-toggle" title={required ? t("uiLayoutRequired") : it.id}>
													<input
														type="checkbox"
														checked={!it.hidden}
														disabled={required}
														onChange={() => toggleUiHidden(it)}
													/>
													<span>
														{it.icon ? `${it.icon} ` : ""}
														{it.label}
													</span>
												</label>
												<div className="set-row-actions">
													{it.arrangedBy.length > 0 && (
														<span className="set-ui-source" title={it.arrangedBy.join(", ")}>
															{t("uiLayoutArranged")}
														</span>
													)}
													{it.movedFrom && (
														<span className="set-ui-source" title={it.id}>
															{t("uiLayoutMovedFrom")}: {uiSlotTitle(it.movedFrom)}
														</span>
													)}
													{uiPositionSlots.includes(slot) && (
														<label className="set-ui-align" title={t("uiLayoutPosition")}>
															<select
																value={slot}
																onChange={(e) => setUiSlot(it.id, e.target.value as UiSlotId)}
																aria-label={t("uiLayoutPosition")}
															>
																<option value="topbar.primary">{t("uiLayoutPosTop")}</option>
																<option value="bottombar">{t("uiLayoutPosBottom")}</option>
																<option value="sidebar.left">{t("uiLayoutPosLeft")}</option>
																<option value="sidebar.right">{t("uiLayoutPosRight")}</option>
															</select>
														</label>
													)}
													{uiAlignSlots.includes(slot) && (
														<label className="set-ui-align" title={t("uiLayoutAlign")}>
															<select
																value={it.align}
																onChange={(e) => setUiAlign(it.id, e.target.value)}
																aria-label={t("uiLayoutAlign")}
															>
																{ICON_EDIT_ALIGNS.map((al) => (
																	<option key={al} value={al}>
																		{alignLabel(t, al, verticalAlignSlot(slot))}
																	</option>
																))}
															</select>
														</label>
													)}
													<input
														key={`${it.id}:${layout?.labels?.[it.id] ?? ""}`}
														className="set-ui-label"
														defaultValue={layout?.labels?.[it.id] ?? ""}
														placeholder={t("uiLayoutRename")}
														title={t("uiLayoutRename")}
														aria-label={t("uiLayoutRename")}
														onBlur={(e) => {
															if (e.target.value !== (layout?.labels?.[it.id] ?? "")) setUiLabel(it.id, e.target.value);
														}}
														onKeyDown={(e) => {
															if (e.key === "Enter" && !e.nativeEvent.isComposing)
																(e.target as HTMLInputElement).blur();
														}}
													/>
													{it.userOverrides.length > 0 && (
														<button type="button" className="set-uninstall" onClick={() => restoreUi(it.id)}>
															{t("uiLayoutRestore")}
														</button>
													)}
													<button
														type="button"
														className="set-uninstall"
														disabled={!!q || idx <= 0}
														onClick={() => moveUiEntry(entries, rowItems, it.id, -1)}
													>
														↑
													</button>
													<button
														type="button"
														className="set-uninstall"
														disabled={!!q || idx < 0 || idx >= rowItems.length - 1}
														onClick={() => moveUiEntry(entries, rowItems, it.id, 1)}
													>
														↓
													</button>
												</div>
											</div>
										);
									};
									return (
										<div key={slot} className="set-ui-slot">
											<div className="set-ui-slot-title">{t(labelKey as Parameters<typeof t>[0])}</div>
											{slot === "topbar.primary" && (
												<label className="set-toggle" title="topbarText">
													<input
														type="checkbox"
														checked={layout?.topbarText !== false}
														onChange={(e) => setLayout({ topbarText: e.target.checked })}
													/>
													<span>{t("uiLayoutTopbarText")}</span>
												</label>
											)}
											{entries.length === 0 ? (
												<div className="set-empty">{t("uiLayoutEmpty")}</div>
											) : (
												segments.map((seg) => (
													<Fragment key={seg.align ?? "all"}>
														{seg.align && (
															<div className="set-ui-slot-title set-ui-seg">
																{alignLabel(t, seg.align as UiAlign, verticalAlignSlot(slot))}
															</div>
														)}
														{seg.items.map((it) => renderRow(it, seg.items))}
													</Fragment>
												))
											)}
										</div>
									);
								})}
							</div>
						)}

						{tab === "plugins" && (
							<PluginsTab
								managed={managed}
								settings={settings}
								plugins={chat.plugins}
								pluginCatalog={chat.pluginCatalog}
								pluginUpdates={chat.pluginUpdates ?? {}}
								pluginJobs={chat.pluginJobs ?? {}}
								pluginsEpoch={chat.pluginsEpoch}
								pluginGrants={chat.pluginGrants}
								pluginPermissions={chat.pluginPermissions ?? []}
								installInspect={chat.installInspect}
								catalogSync={chat.catalogSync}
								inventoryEntries={inventoryEntries}
								pageEntries={uiSlots["settings.pages"]}
								installedPluginIds={installedPluginIds}
								hasBuiltinPluginUpdate={hasBuiltinPluginUpdate}
								hasAnyPluginUpdate={hasAnyPluginUpdate}
								togglePlugin={togglePlugin}
								toggleExtension={toggleExtension}
								runTerminalCommand={runTerminalCommand}
								runUninstall={runUninstall}
								scrollToTop={() => bodyRef.current?.scrollTo({ top: 0 })}
								appSend={appSend}
							/>
						)}

						{tab === "review" && (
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
									enabled={chat.state?.delegateMode === true}
									onToggle={() => appSend({ type: "set_delegate_mode", enabled: !(chat.state?.delegateMode === true) })}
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
						)}

						{tab === "vision" && (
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
						)}

						{tab === "dsh-presets" && isDsh && (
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
										{chat.dshPresets && chat.dshPresets.presets.length > 0 && (
											<>
												<div className="set-mode-row">
													<label className="set-field-label">
														{t("dshDefaultPreset")}
														<HintTip text={t("dshDefaultPresetDesc")} />
													</label>
													<select
														className="set-select"
														value={chat.dshPresets.defaultPreset}
														onChange={(e) => appSend({ type: "dsh_preset_default", preset: e.target.value })}
													>
														{sortAgentPresets(chat.dshPresets.presets).map((p) => (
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
										{chat.dshPermission && chat.dshPermission.options.length > 0 && (
											<>
												<div className="set-mode-row" style={{ marginTop: 14 }}>
													<label className="set-field-label">
														{t("dshPermDefault")}
														<HintTip text={t("dshPermDefaultDesc")} />
													</label>
													<select
														className="set-select"
														value={chat.dshPermission.defaultPreset}
														onChange={(e) => appSend({ type: "dsh_permission_default", preset: e.target.value })}
													>
														{DSH_PERMISSION_ORDER.filter((v) =>
															chat.dshPermission!.options.some((o) => o.value === v),
														).map((v) => (
															<option key={v} value={v}>
																{t(permLabelKey(v))}
															</option>
														))}
													</select>
												</div>
												<p className="set-preset-config-desc">{t(permDescKey(chat.dshPermission.defaultPreset))}</p>
											</>
										)}
									</div>
								)}
								{hasUserAgentPreset && <p className="set-hint">{t("dshPresetUserNote")}</p>}
							</div>
						)}

						{tab === "presets" && isPi && (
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
											setPresetShareFor({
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
										onClick={() => setPresetShareFor({ name: "", tab: "import" })}
									>
										<FiUpload />
										{t("presetShareImportBtn")}
									</button>
									<button
										type="button"
										className="set-preset-share-btn"
										title={t("presetShareBrowseBtn")}
										onClick={() => setPresetShareFor({ name: "", tab: "browse" })}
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
															{p.disabledExtensions.length > 0 &&
																` · ${t("settingsExtensions")} ${p.disabledExtensions.length}`}
														</div>
													</div>
													<div className="set-row-actions">
														<button
															type="button"
															className="set-icon-btn"
															title={t("presetShare")}
															onClick={() => setPresetShareFor({ name: p.name, tab: "export" })}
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
						)}

						{tab === "mcp" && <McpServersPanel settings={settings} chat={chat} />}

						{tab === "subagent-templates" && (
							<div className="set-section">
								<div className="set-section-title">
									<FiUsers className="set-section-icon" />
									{t("settingsSubagentTemplates")}
									<HintTip text={t("settingsSubagentTemplatesDesc")} />
									<span className="set-count">{settings.subagentTemplates.length}</span>
									<button
										type="button"
										className="set-save-btn"
										title={t("subagentTemplateNew")}
										onClick={() => {
											setTplDraft({
												name: "",
												description: "",
												promptMode: "replace",
												systemPrompt: "",
												enabledSkills: [],
												enabledExtensions: [],
												model: "",
												thinkingLevel: "",
												enabled: true,
												// 新建模板显式定为常规：不让名字里的 explore / review 把用户新写的模板悄悄锁成只读
												securityMode: "normal" as const,
											});
											setTplIsNew(true);
										}}
									>
										<FiPlus /> {t("subagentTemplateNew")}
									</button>
								</div>

								<FieldRow label={t("subagentDefaultModelLabel")} tip={t("subagentDefaultModelHint")}>
									<select
										className="set-select"
										value={settings.subagentDefaultModel ?? ""}
										onChange={(e) => setPartial({ subagentDefaultModel: e.target.value || null })}
									>
										<option value="">{t("subagentFollowMain")}</option>
										{settings.subagentModels.map((m) => (
											<option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
												{m.label}
											</option>
										))}
									</select>
								</FieldRow>
								{settings.subagentModels.length === 0 && <p className="set-hint">{t("subagentNoModels")}</p>}
								{engine === "pi" && (
									<>
										<FieldRow label={t("subagentMaxDepth")} tip={t("subagentMaxDepthDesc")}>
											<select
												className="set-select"
												value={settings.subagentMaxDepth ?? 0}
												onChange={(e) => setPartial({ subagentMaxDepth: Number(e.target.value) })}
											>
												<option value={0}>{t("subagentMaxDepthUnlimited")}</option>
												{[...new Set([1, 2, 3, 4, 5, settings.subagentMaxDepth ?? 0])]
													.filter((n) => n > 0)
													.map((n) => (
														<option key={n} value={n}>
															{n}
														</option>
													))}
											</select>
										</FieldRow>
										<FieldRow label={t("subagentAutoWakeMaxTurns")} tip={t("subagentAutoWakeMaxTurnsDesc")}>
											<select
												className="set-select"
												value={settings.subagentAutoWakeMaxTurns ?? 5}
												onChange={(e) => setPartial({ subagentAutoWakeMaxTurns: Number(e.target.value) })}
											>
												<option value={0}>{t("subagentAutoWakeMaxTurnsUnlimited")}</option>
												{[...new Set([1, 2, 3, 5, 8, 10, 15, 20, settings.subagentAutoWakeMaxTurns ?? 5])]
													.filter((n) => n > 0)
													.sort((a, b) => a - b)
													.map((n) => (
														<option key={n} value={n}>
															{n}
														</option>
													))}
											</select>
										</FieldRow>
									</>
								)}

								{tplDraft && (
									<SubagentTemplateWizard
										draft={tplDraft}
										isNew={tplIsNew}
										skills={settings.skills}
										extensions={settings.extensions}
										models={settings.subagentModels}
										onChange={setTplDraft}
										onClose={() => setTplDraft(null)}
										onSave={(d) => {
											appSend({ type: "save_subagent_template", template: d });
											setTplDraft(null);
										}}
									/>
								)}

								{settings.subagentTemplates.length === 0 ? (
									<p className="set-empty">{t("noSubagentTemplates")}</p>
								) : (
									<div className="set-list set-list-flat">
										{settings.subagentTemplates.map((tp) => (
											<div className="set-row" key={tp.name}>
												<div className="set-row-info">
													<div className="set-row-name">
														{tp.name}
														{settings.subagentDefaultTemplates.includes(tp.name) && (
															<span className="tpl-badge default">{t("tplDefaultBadge")}</span>
														)}
														{!tp.enabled && <span className="tpl-badge">{t("subagentTemplateClosed")}</span>}
														{tp.securityMode === "readonly" && (
															<span className="tpl-badge secure">{t("tplSecurityBadgeReadonly")}</span>
														)}
														{tp.securityMode === "verify" && (
															<span className="tpl-badge secure">{t("tplSecurityBadgeVerify")}</span>
														)}
													</div>
													<div className="set-row-desc">
														{(!isZhLocale(locale) && tp.descriptionEn ? tp.descriptionEn : tp.description) ||
															`${tp.promptMode === "replace" ? t("promptModeReplace") : t("promptModeAppend")}`}
														{tp.model ? ` · ${t("tplModelLabel")} ${tp.model}` : ` · ${t("subagentFollowMain")}`}
														{tp.thinkingLevel
															? ` · ${t("tplThinkingLabel")} ${tt(`thinking.${tp.thinkingLevel}`)}`
															: ""}
														{tp.enabledSkills.length > 0 && ` · ${t("tplSkillsLabel")} ${tp.enabledSkills.length}`}
														{tp.enabledExtensions.length > 0 &&
															` · ${t("tplExtensionsLabel")} ${tp.enabledExtensions.length}`}
														{!tp.description &&
															tp.enabledSkills.length === 0 &&
															tp.enabledExtensions.length === 0 &&
															` · ${t("tplInherit")}`}
													</div>
												</div>
												<div className="set-row-actions">
													<button
														type="button"
														className={`set-switch${tp.enabled ? " on" : ""}`}
														role="switch"
														aria-checked={tp.enabled}
														title={`${tp.enabled ? t("subagentTemplateDisable") : t("subagentTemplateEnable")} · ${t(
															"subagentTemplateOffHint",
														)}`}
														onClick={() =>
															appSend({ type: "save_subagent_template", template: { ...tp, enabled: !tp.enabled } })
														}
													>
														<span className="set-switch-knob" />
													</button>
													<button
														type="button"
														className="set-uninstall"
														title={t("subagentTemplateEdit")}
														onClick={() => {
															setTplDraft({ ...tp });
															setTplIsNew(false);
														}}
													>
														{t("subagentTemplateEdit")}
													</button>
													{confirmTplDelete === tp.name ? (
														<button
															type="button"
															className="set-uninstall confirm"
															title={t("uninstallConfirmHint")}
															onClick={() => {
																appSend({ type: "delete_subagent_template", name: tp.name });
																setConfirmTplDelete(null);
															}}
														>
															{t("uninstallConfirm")}
														</button>
													) : (
														<button
															type="button"
															className="set-icon-btn danger"
															title={t("tplDelete")}
															onClick={() => setConfirmTplDelete(tp.name)}
														>
															<FiTrash2 />
														</button>
													)}
												</div>
											</div>
										))}
									</div>
								)}
							</div>
						)}

						{tab === "device-collab" && isPi && <DeviceExecutionSettings onNotice={() => triggerSyncState()} />}

						{tab === "desktop" && inDesktopShell && <DesktopAppSettings plugins={chat.plugins} />}

						{tab === "approval-rules" && !isDsh && <ApprovalRulesTab settings={settings} appSend={appSend} />}
						{editingToolPrompt && (
							<ToolPromptEditor
								name={editingToolPrompt}
								override={toolPromptEdits[editingToolPrompt] ?? null}
								onApply={applyToolPromptOverride}
								onClose={() => setEditingToolPrompt(null)}
							/>
						)}
					</div>
				</div>
			</div>

			{presetShareFor !== null && (
				<PresetShareModal
					presets={settings.presets}
					plugins={chat.plugins}
					pluginCatalog={chat.pluginCatalog}
					pluginJobs={chat.pluginJobs}
					disabledPlugins={settings.disabledPlugins}
					presetExport={chat.presetExport}
					presetImport={chat.presetImport}
					presetCatalog={chat.presetCatalog}
					presetShare={chat.presetShare}
					initialPreset={presetShareFor.name}
					initialTab={presetShareFor.tab}
					onClose={() => setPresetShareFor(null)}
				/>
			)}

			{inspectingSkill && (
				<div className="modal-backdrop" onClick={() => setInspectingSkill(null)} style={{ zIndex: 1200 }}>
					<div className="modal-dialog skill-inspect-dialog" onClick={(e) => e.stopPropagation()}>
						<div className="modal-header">
							<div className="modal-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
								<span>📦</span>
								<span>{t("skillInspectModalTitle", { name: inspectingSkill.name })}</span>
							</div>
							<button
								type="button"
								className="modal-close"
								onClick={() => setInspectingSkill(null)}
								aria-label={t("close")}
							>
								<FiX />
							</button>
						</div>
						<div className="skill-inspect-body">
							{inspectLoading && !inspectingSkill.content ? (
								<div style={{ textAlign: "center", padding: "48px 0", color: "var(--text-dim)" }}>
									<FiRefreshCw
										className="spin"
										style={{ fontSize: "24px", marginBottom: "12px", display: "inline-block" }}
									/>
									<div>{t("skillContentLoading")}</div>
								</div>
							) : inspectingSkill.content ? (
								<div className="skill-inspect-markdown">
									<Markdown text={inspectingSkill.content} />
								</div>
							) : (
								<div style={{ textAlign: "center", padding: "48px 0", color: "var(--text-faint)" }}>暂无指令内容</div>
							)}
						</div>
						<div className="skill-inspect-footer">
							<div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
								{inspectingSkill.content && (
									<button
										type="button"
										className="btn small"
										onClick={() => {
											navigator.clipboard.writeText(inspectingSkill.content || "").then(() => {
												setInspectCopied(true);
												setTimeout(() => setInspectCopied(false), 1500);
											});
										}}
									>
										{inspectCopied ? t("copiedSkillContent") : t("copySkillContent")}
									</button>
								)}
								<button
									type="button"
									className={`skill-fulltext-chip${fullTextSkills.has(inspectingSkill.name) ? " on" : ""}`}
									title={t("skillFullTextDesc")}
									onClick={() => toggleSkillFullText(inspectingSkill.name)}
								>
									{fullTextSkills.has(inspectingSkill.name) && <span className="skill-fulltext-check">✓</span>}
									{t("skillFullTextShort")}
								</button>
							</div>
							<button type="button" className="btn primary small" onClick={() => setInspectingSkill(null)}>
								{t("close")}
							</button>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
