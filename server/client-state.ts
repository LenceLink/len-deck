import { readFileSync, renameSync } from "node:fs";
import { DEFAULT_HIDDEN_ENGINES, defaultHiddenEngines } from "../shared/hidden-engines.js";
import {
	DEFAULT_ENGINE_IDLE_TIMEOUT_MIN,
	DEFAULT_ENGINE_KEEP_COUNT,
	setEngineIdleTimeoutMin,
	setEngineKeepCount,
} from "./domains/engine-idle-timeout.js";
import {
	DEFAULT_AGY_MAGPIE_DUAL_ROUTE,
	DEFAULT_AGY_MAGPIE_GATEWAY_URL,
	setAgyMagpieDualRoute,
	setAgyMagpieGatewayUrl,
} from "./domains/agy-magpie-route.js";
import { normalizeNativeCliInheritModel, isEngineId, type NativeCliInheritModel } from "./engine-catalog.js";
import { normalizeUploadMaxMb, WORKSPACE_UPLOAD_DEFAULT_MB, WORKSPACE_UPLOAD_MAX_MB } from "./payload-limits.js";
import * as fsPromises from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { readFileRetry, writeAtomic } from "./atomic-file.js";
import { createLogger } from "./logger.js";
import { normalizeAutoCompactionInstructions, normalizeSoftCapByModel, normalizeSoftCapTokens } from "./soft-cap.js";
import {
	deriveLegacy,
	legacyToDisabled,
	normalizeDisabledAgentTools,
	normalizeToolOnDemandList,
} from "./tool-manager.js";
import { normalizeToolPromptOverrides, type ToolPromptOverrideMap } from "./tool-prompt-overrides.js";
import { UI_SLOTS } from "./plugin-ui-slots.js";
import { BUILTIN_SOUL_TEXTS, DEFAULT_PROMPT_DISABLED, isPromptToken } from "./prompt-composer.js";
import { isPromptOnlyPreset } from "./preset-fields.js";
import type { EngineId, QueueMode, ThinkingLevel, UiAlign, UiLayoutPrefs, UiSlotId } from "./protocol.js";
import {
	DEFAULT_QUICK_ASK_TRANSLATE_PROMPT,
	mergeQuickAskSettings,
	normalizeQuickAskSettings,
	type QuickAskSettings,
} from "./quick-ask-settings.js";
import { mergeBotDraftSettings, normalizeBotDraftSettings, type BotDraftSettings } from "./bot-draft-settings.js";

const stateLog = createLogger("client-state");

export type PromptMode = "append" | "replace";

export function normalizeQueueMode(value: unknown): QueueMode {
	return value === "one-at-a-time" ? value : "all";
}

export function normalizePromptDisabled(
	stored?: { promptDisabled?: string[]; _promptPluginDevConfigured?: boolean } | null,
): string[] {
	if (!stored || stored.promptDisabled === undefined) {
		return [...DEFAULT_PROMPT_DISABLED];
	}
	// 已下线的来源（guidelines / pi_docs 等）从存量名单里剔除，否则面板会一直显示一个不存在的停用项。
	const list = stored.promptDisabled.filter((t) => typeof t === "string" && isPromptToken(t));
	if (!stored._promptPluginDevConfigured && !list.includes("plugin_dev")) {
		list.push("plugin_dev");
	}
	return list;
}

/**
 * 存量覆盖收敛：
 * - 已下线 / 不存在的来源键直接丢掉（否则永远删不掉的死子键）；
 * - soul 文案与内置默认逐字相同 → 丢掉（等于没覆盖，走自动内容才不会在面板里假“已改”）。
 */
export function normalizePromptOverrides(overrides?: Record<string, string> | null): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(overrides ?? {})) {
		if (typeof value !== "string" || !isPromptToken(key)) continue;
		if (key === "soul" && BUILTIN_SOUL_TEXTS.includes(value.trim())) continue;
		out[key] = value;
	}
	return out;
}

export const DEFAULT_RETRY_MAX_ATTEMPTS = 6;

export const DEFAULT_TOOL_WATCHDOG_TIMEOUT_MS = (() => {
	const v = Number(process.env.PI_WEB_TOOL_TIMEOUT_MS);
	return Number.isFinite(v) && v >= 0 ? v : 20 * 60_000;
})();

export const DEFAULT_KEEP_RECENT_MESSAGES = 15;
export const KEEP_RECENT_MESSAGES_MIN = 5;
export const KEEP_RECENT_MESSAGES_MAX = 100;

export const DEFAULT_AGY_STEER_DELAY_SEC = 1.5;
export const AGY_STEER_DELAY_MIN_SEC = 0;
export const AGY_STEER_DELAY_MAX_SEC = 60;

/** 归一化 agy 插队延迟发送秒数（允许 0–60 秒，最多保留两位小数） */
export function normalizeAgySteerDelaySec(v: unknown): number {
	if (v === null || v === undefined || v === "") return DEFAULT_AGY_STEER_DELAY_SEC;
	const n = Number(v);
	if (!Number.isFinite(n)) return DEFAULT_AGY_STEER_DELAY_SEC;
	const clamped = Math.min(AGY_STEER_DELAY_MAX_SEC, Math.max(AGY_STEER_DELAY_MIN_SEC, n));
	return Math.round(clamped * 100) / 100;
}

export function normalizeKeepRecentMessages(v: unknown): number {
	if (v === null || v === undefined || v === "") return DEFAULT_KEEP_RECENT_MESSAGES;
	const n = Math.floor(Number(v));
	if (!Number.isFinite(n)) return DEFAULT_KEEP_RECENT_MESSAGES;
	if (n < KEEP_RECENT_MESSAGES_MIN) return KEEP_RECENT_MESSAGES_MIN;
	if (n > KEEP_RECENT_MESSAGES_MAX) return KEEP_RECENT_MESSAGES_MAX;
	return n;
}

export function normalizeToolWatchdogTimeoutMs(v: unknown): number {
	if (v === null || v === undefined || v === "") return DEFAULT_TOOL_WATCHDOG_TIMEOUT_MS;
	const n = Math.floor(Number(v));
	if (!Number.isFinite(n) || n < 0) return DEFAULT_TOOL_WATCHDOG_TIMEOUT_MS;
	return n;
}

export const BG_CLEANUP_MINUTES = [0, 15, 30, 60, 120] as const;

export function normalizeBgCleanupMinutes(v: unknown): number {
	const n = Math.floor(Number(v));
	if (!Number.isFinite(n) || n <= 0) return 0;
	let best = 0;
	for (const step of BG_CLEANUP_MINUTES) if (step <= n && step > best) best = step;
	return best;
}

export const TOOL_WATCHDOG_EXPLICIT_GRACE_MS = 5_000;

export function effectiveToolWatchdogMs(baseMs: number, toolName?: string, args?: unknown): number {
	if (!Number.isFinite(baseMs) || baseMs <= 0) return 0;
	let ms = baseMs;
	if (toolName === "bash" && args && typeof args === "object") {
		const raw = (args as { timeout?: unknown }).timeout;
		const sec = typeof raw === "number" ? raw : Number(raw);
		if (Number.isFinite(sec) && sec > 0) ms = Math.max(ms, sec * 1000 + TOOL_WATCHDOG_EXPLICIT_GRACE_MS);
	}
	return ms;
}

export function normalizeDisabledPluginTools(v: unknown): string[] {
	if (!Array.isArray(v)) return [];
	const out: string[] = [];
	for (const x of v) {
		if (typeof x !== "string") continue;
		const name = x.trim();
		if (!name || name.length > 128 || out.includes(name)) continue;
		out.push(name);
		if (out.length >= 256) break;
	}
	return out;
}

export function normalizeRetryMaxAttempts(v: unknown): number {
	const n = Math.floor(Number(v));
	if (!Number.isFinite(n)) return DEFAULT_RETRY_MAX_ATTEMPTS;
	return Math.min(100, Math.max(0, n));
}

export function defaultSubagentAutoWakeMaxTurns(): number {
	const raw = process.env.PI_WEB_SUBAGENT_AUTO_WAKE_MAX_TURNS;
	if (raw !== undefined && raw.trim() !== "") {
		const v = Number(raw);
		if (Number.isFinite(v) && v >= 0) {
			return Math.floor(v);
		}
	}
	return 5;
}

export function normalizeSubagentAutoWakeMaxTurns(v: unknown): number {
	if (v === null || v === undefined || v === "") return defaultSubagentAutoWakeMaxTurns();
	const n = Math.floor(Number(v));
	if (!Number.isFinite(n) || n < 0) return defaultSubagentAutoWakeMaxTurns();
	return n;
}

export function normalizeUiLayout(v: unknown): UiLayoutPrefs {
	if (!v || typeof v !== "object" || Array.isArray(v)) return {};
	const o = v as Record<string, unknown>;
	const arr = (x: unknown, max: number): string[] | undefined => {
		if (!Array.isArray(x)) return undefined;
		const out = [
			...new Set(x.filter((s): s is string => typeof s === "string" && s.length > 0 && s.length <= 96)),
		].slice(0, max);
		return out.length ? out : undefined;
	};
	const dict = (x: unknown, max: number): Record<string, string> | undefined => {
		if (!x || typeof x !== "object" || Array.isArray(x)) return undefined;
		const out: Record<string, string> = {};
		for (const [k, val] of Object.entries(x as Record<string, unknown>).slice(0, max)) {
			if (k.length > 0 && k.length <= 96 && typeof val === "string" && val.length > 0 && val.length <= 120) {
				out[k] = val;
			}
		}
		return Object.keys(out).length ? out : undefined;
	};
	const BRAND_NEW = "host:brand";
	const isBrandOld = (id: string): boolean => id === "host:brand-logo" || id === "host:brand-name";
	const mapBrandList = (list: string[] | undefined): string[] | undefined => {
		if (!list) return undefined;
		const out: string[] = [];
		for (const id of list) {
			const mapped = isBrandOld(id) ? BRAND_NEW : id;
			if (!out.includes(mapped)) out.push(mapped);
		}
		return out.length ? out : undefined;
	};
	const foldBrandDict = (
		src: Record<string, string> | undefined,
		logoFirst: boolean,
	): Record<string, string> | undefined => {
		if (!src) return undefined;
		const out: Record<string, string> = {};
		for (const [k, val] of Object.entries(src)) {
			if (isBrandOld(k)) continue;
			out[k] = val;
		}
		if (out[BRAND_NEW] === undefined) {
			const picked = logoFirst
				? (src["host:brand-logo"] ?? src["host:brand-name"])
				: (src["host:brand-name"] ?? src["host:brand-logo"]);
			if (picked !== undefined) out[BRAND_NEW] = picked;
		}
		return Object.keys(out).length ? out : undefined;
	};
	const hidden = mapBrandList(arr(o.hidden, 200));
	const shown = mapBrandList(arr(o.shown, 200));
	const order = mapBrandList(arr(o.order, 200));
	const groups = foldBrandDict(dict(o.groups, 200), true);
	const labels = foldBrandDict(dict(o.labels, 200), false);
	let align: Record<string, UiAlign> | undefined;
	if (o.align && typeof o.align === "object" && !Array.isArray(o.align)) {
		align = {};
		for (const [k, val] of Object.entries(o.align as Record<string, unknown>).slice(0, 200)) {
			if (k.length > 0 && k.length <= 96 && (val === "start" || val === "center" || val === "end")) {
				align[k] = val;
			}
		}
		if (Object.keys(align).length === 0) align = undefined;
	}
	if (align && ("host:brand-logo" in align || "host:brand-name" in align)) {
		const out: Record<string, UiAlign> = {};
		for (const [k, val] of Object.entries(align)) {
			if (k === "host:brand-logo" || k === "host:brand-name") continue;
			out[k] = val;
		}
		if (out[BRAND_NEW] === undefined) {
			const picked = align["host:brand-logo"] ?? align["host:brand-name"];
			if (picked !== undefined) out[BRAND_NEW] = picked;
		}
		align = Object.keys(out).length ? out : undefined;
	}
	const topbarText = typeof o.topbarText === "boolean" ? (o.topbarText as boolean) : undefined;
	const sideDockFloat = typeof o.sideDockFloat === "boolean" ? (o.sideDockFloat as boolean) : undefined;
	let slots: Record<string, UiSlotId> | undefined;
	if (o.slots && typeof o.slots === "object" && !Array.isArray(o.slots)) {
		slots = {};
		for (const [k, val] of Object.entries(o.slots as Record<string, unknown>).slice(0, 200)) {
			if (k.length > 0 && k.length <= 96 && typeof val === "string" && UI_SLOTS.has(val)) {
				slots[k] = val as UiSlotId;
			}
		}
		if (Object.keys(slots).length === 0) slots = undefined;
	}
	if (slots && ("host:brand-logo" in slots || "host:brand-name" in slots)) {
		const out: Record<string, UiSlotId> = {};
		for (const [k, val] of Object.entries(slots)) {
			if (k === "host:brand-logo" || k === "host:brand-name") continue;
			out[k] = val;
		}
		if (out[BRAND_NEW] === undefined) {
			const picked = slots["host:brand-logo"] ?? slots["host:brand-name"];
			if (picked !== undefined) out[BRAND_NEW] = picked;
		}
		slots = Object.keys(out).length ? out : undefined;
	}
	return {
		...(hidden ? { hidden } : {}),
		...(shown ? { shown } : {}),
		...(order ? { order } : {}),
		...(groups ? { groups } : {}),
		...(align ? { align } : {}),
		...(labels ? { labels } : {}),
		...(topbarText !== undefined ? { topbarText } : {}),
		...(sideDockFloat !== undefined ? { sideDockFloat } : {}),
		...(slots ? { slots } : {}),
	};
}

export const DEFAULT_UI_LAYOUT: UiLayoutPrefs = Object.freeze({
	// 默认布局即作者自用布局：新装或从未改过布局的实例按这份初始化，
	// 已存过 uiLayout 的实例仍用自己的值（见 readSettings），改这里不影响他们。
	hidden: ["host:brand", "host:browser"],
	shown: ["host:open-project", "host:worktrees", "host:theme"],
	order: [
		"host:conn",
		"host:engine",
		"host:ctx",
		"host:cost",
		"host:cache",
		"host:msg-count",
		"host:plugin-status",
		"host:working",
		"host:status-delegate",
		"host:host-metrics",
		"host:cwd",
		"host:reload",
		"host:settings",
		"host:git",
		"host:plugins",
		"host:search",
		"host:zen-mode",
		"host:device-center",
		"host:new-ephemeral-chat",
		"host:new-sandbox",
		"host:tasks",
		"host:canvas",
		"host:worktrees",
		"host:theme",
		"host:new-chat",
		"host:chat",
		"host:terminal",
		"host:open-project",
	],
	align: {
		"host:brand": "center",
		"host:open-project": "start",
		"host:new-ephemeral-chat": "end",
		"host:chat": "start",
		"host:new-chat": "start",
		"host:terminal": "start",
		"host:git": "end",
		"host:theme": "end",
		"host:browser": "start",
		"host:worktrees": "end",
	} as Record<string, UiAlign>,
	topbarText: false,
	sideDockFloat: true,
});

export function normalizeSkillList(v: unknown): string[] {
	return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

export const DEFAULT_SKILLS_CATALOG_MAX_DESC = 250;
export const DEFAULT_SKILLS_CATALOG_BUDGET = 20000;
export const DEFAULT_SKILLS_MAX_FILE_BYTES = 8192;
export const DEFAULT_SKILLS_FULL_TEXT_MAX_BYTES = 32768;
export const MAX_SKILLS_MAX_FILE_BYTES = 1024 * 1024;
export const MAX_SKILLS_FULL_TEXT_MAX_BYTES = 4 * 1024 * 1024;

export function normalizeSkillsMaxFileBytes(v: unknown): number {
	if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
		return Math.min(Math.floor(v), MAX_SKILLS_MAX_FILE_BYTES);
	}
	return DEFAULT_SKILLS_MAX_FILE_BYTES;
}

export function normalizeSkillsFullTextMaxBytes(v: unknown): number {
	if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
		return Math.min(Math.floor(v), MAX_SKILLS_FULL_TEXT_MAX_BYTES);
	}
	return DEFAULT_SKILLS_FULL_TEXT_MAX_BYTES;
}

export function normalizeSkillsCatalogMaxDesc(v: unknown): number {
	if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
		return Math.floor(v);
	}
	return DEFAULT_SKILLS_CATALOG_MAX_DESC;
}

export function normalizeSkillsCatalogBudget(v: unknown): number {
	if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
		return Math.floor(v);
	}
	return DEFAULT_SKILLS_CATALOG_BUDGET;
}

/**
 * 延迟加载总闸的出厂默认：**关**（2026-12 改回默认关：开启后工具集中途变化会改写 system/tools，打断前缀缓存）。
 * 部署级可用环境变量 `PI_WEB_TOOL_LAZY_LOADING` 覆盖（1/true/on/yes → 开，0/false/off/no → 关），
 * 只作默认值：用户已存盘的设置优先。名单为空时开与不开等价（没有任何工具可加载）。
 */
export const DEFAULT_TOOL_LAZY_LOADING = (() => {
	const v = (process.env.PI_WEB_TOOL_LAZY_LOADING ?? "").trim().toLowerCase();
	if (!v) return false;
	return v === "1" || v === "true" || v === "on" || v === "yes";
})();

export const DEFAULT_CODEMODE_MODE: "on" | "only" = "on";
export const DEFAULT_CODEMODE_INLINE_BUDGET = 3000;

export function normalizeCodemodeMode(v: unknown): "on" | "only" {
	return v === "only" ? "only" : "on";
}

export function normalizeCodemodeInlineBudget(v: unknown): number {
	if (typeof v === "number" && Number.isFinite(v) && v > 0) {
		return Math.floor(v);
	}
	return DEFAULT_CODEMODE_INLINE_BUDGET;
}

export interface ClientSettings {
	promptMode: PromptMode;
	customSystemPrompt: string;
	promptTemplate: string;
	promptOverrides: Record<string, string>;
	promptDisabled: string[];
	_promptPluginDevConfigured?: boolean;
	toolPromptOverrides: ToolPromptOverrideMap;
	disabledSkills: string[];
	disabledExtensions: string[];
	nativeCliInheritModel: NativeCliInheritModel;
	terminalToolsEnabled: boolean;
	terminalBash: boolean;
	terminalBashIdleMs: number;
	terminalBashMaxForegroundMs: number;
	toolWatchdogTimeoutMs: number;
	readDirEnabled: boolean;
	bgAutoCleanupMin: number;
	engineIdleTimeoutMin: number;
	engineKeepCount: number;
	agyMagpieDualRoute?: boolean;
	agyMagpieGatewayUrl?: string;
	toolLazyLoading: boolean;
	codemodeMode: "on" | "only";
	codemodeInlineBudget: number;
	disabledAgentTools: string[];
	/** 按需列表：列内工具直接关闭（`effectiveDisabledAgentTools` 取并集）。 */
	toolOnDemandTools: string[];
	disabledPluginTools?: string[];
	questionnaireEnabled: boolean;
	questionPresentation?: "queue" | "all" | "manual";
	toolApprovalPresentation?: "queue" | "all" | "manual";
	questionTimeoutSeconds?: number;
	toolApprovalEnabled: boolean;
	parallelReminderEnabled: boolean;
	/** 服务重启后是否自动在后台继续之前进行中的会话（默认开启） */
	autoResumeOnRestart?: boolean;
	goalModeEnabled: boolean;
	chatUploadMaxMb?: number;
	workspaceUploadMaxMb?: number;
	folderUploadMaxMb?: number;
	visionBridgeEnabled: boolean;
	visionBridgeModel: string | null;
	visionBridgePromptMode: PromptMode;
	visionBridgePrompt: string;
	scmCommitMsgPromptMode: PromptMode;
	scmCommitMsgPrompt: string;
	quickAskEnabled: boolean;
	quickAskModel: string | null;
	billionContextEnabled?: boolean;
	piElsewhereEnabled?: boolean;
	agyNativeRollback?: boolean;
	agySteerOnSend?: boolean;
	agySteerDelaySec?: number;
	quickAskThinking: ThinkingLevel;
	botDraftModel: BotDraftSettings["botDraftModel"];
	botDraftThinking: BotDraftSettings["botDraftThinking"];
	quickAskSystemPrompt: string;
	quickAskExplainPrompt: string;
	quickAskTranslateModel: QuickAskSettings["quickAskTranslateModel"];
	quickAskTranslateThinking: QuickAskSettings["quickAskTranslateThinking"];
	quickAskTranslateEnabled: QuickAskSettings["quickAskTranslateEnabled"];
	quickAskTranslateTarget: QuickAskSettings["quickAskTranslateTarget"];
	quickAskTranslateStyle: QuickAskSettings["quickAskTranslateStyle"];
	quickAskTranslatePrompt: QuickAskSettings["quickAskTranslatePrompt"];
	quickAskReferenceMenus: QuickAskSettings["quickAskReferenceMenus"];
	quickAskConversationScope: QuickAskSettings["quickAskConversationScope"];
	quickAskFolderScope: QuickAskSettings["quickAskFolderScope"];
	planModePromptMode: PromptMode;
	planModePrompt: string;
	reviewPrompt: string;
	reviewDisabledSkills: string[];
	disabledPlugins?: string[];
	uiLayout?: UiLayoutPrefs;
	thinkingWrap: boolean;
	toolAutoCollapse?: boolean;
	devNoCache?: boolean;
	autoReload?: boolean;
	toolsWrap: boolean;
	mergeWorkCluster?: boolean;
	toolImagesEnabled: boolean;
	keepRecentMessages: number;
	reversePagination?: boolean;
	showForkedParentSessions?: boolean;
	retainFinishedConversations?: boolean;
	archivedSessions?: string[];
	hiddenEngines?: string[];
	defaultEngine?: EngineId;
	openRecentSessionOnProjectSwitch?: boolean;
	skillsFullText: string[];
	skillsCatalogMaxDesc: number;
	skillsCatalogShowLocation: boolean;
	skillsCatalogBudget: number;
	skillsMaxFileBytes: number;
	skillsFullTextMaxBytes: number;
	subagentDefaultModel?: string | null;
	subagentMaxDepth?: number;
	subagentAutoWakeMaxTurns?: number;
	steeringMode: QueueMode;
	followUpMode: QueueMode;
	retryMaxAttempts: number;
	softCapTokens: number;
	softCapByModel: Record<string, number>;
	autoCompactionInstructions?: string;
	quickPhrases: string[];
	quickPhrasesEnabled: boolean;
	minimalNewChat: boolean;
	preserveDraftAcrossConversations: boolean;
	defaultAgentPreset?: string;
	defaultPermissionPreset?: string;
	/** Claude Code engine: permission mode surfaced in Settings (env remains the fallback). */
	claudePermissionMode?: string;
}

export const DEFAULT_DARK_MINIMAL_SETTINGS: ClientSettings = Object.freeze({
	promptMode: "append",
	customSystemPrompt:
		"回答尽量简短：先给结论，再给必要细节；不要复述我的问题，不要写“好的/当然可以”这类开场白。代码只在必要时给完整片段。",
	promptTemplate: "",
	promptOverrides: {
		append:
			"使用gh fnm uv\npr和issue处理完要回复 并且关闭, 分支合并之后就删除\n处理问题时 跳出“修补表象、头痛医头”的打地鼠视角 寻找根本的解决办法",
	},
	promptDisabled: ["plugin_dev"],
	_promptPluginDevConfigured: false,
	toolPromptOverrides: {},
	disabledSkills: [],
	disabledExtensions: [],
	disabledAgentTools: [
		"powershell",
		"ls",
		"delegate_task",
		"phone",
		"phone_files",
		"browser_page",
		"browser_script",
		"browser_design",
		"patch",
		"lsp",
		"eval",
		"tool_search",
		"mcp_manage",
		"sandbox",
		"worktree",
		"canvas",
		"terminal",
		"present_files",
	],
	toolOnDemandTools: ["agent_bot", "schedule", "compact_context"],
	disabledPluginTools: [
		"notes_add",
		"notes_list",
		"notes_reminder",
		"notes_todo",
		"notes_update",
		"transcribe_audio",
		"mail",
		"sftp",
		"image_watermark",
		"image_transform",
		"image_pick_color",
		"image_info",
		"image_config_service",
		"image_compress",
		"doubao_tts",
		"db_connections",
		"db_databases",
		"db_query",
		"db_redis_cmd",
		"db_redis_get",
		"db_redis_keys",
		"db_rows",
		"db_schema",
		"db_tables",
		"image_services",
		"image_generate",
		"browser_use",
		"live2d",
		"live_preview",
		"matrix",
		"music_control",
		"pm2",
		"qq",
		"quota_status",
		"session_migrate_export",
		"session_migrate_from_jsonl",
		"session_migrate_import",
		"session_migrate_scan",
		"slack",
		"telegram",
		"tunnel_fetch",
		"wecom",
		"whatsapp",
		"dingtalk",
		"discord",
		"feishu",
		"legado_book_sources",
		"legado_rules",
		"imessage",
		"legado_source_probe",
		"legado_run_rule",
		"bili_ask",
		"bili_comments",
		"bili_deepen",
		"bili_delivery",
		"bili_dm_messages",
		"bili_dm_sessions",
		"bili_duty_run",
		"bili_fav_add",
		"bili_fav_folders",
		"bili_hot_videos",
		"bili_index",
		"bili_login_poll",
		"bili_login_start",
		"bili_rank",
		"bili_related",
		"bili_reply",
		"bili_resolve_uid",
		"bili_search",
		"bili_send_message",
		"bili_status",
		"bili_subtitle",
		"bili_taste",
		"bili_up_videos",
		"bili_video_content",
		"bili_video_info",
		"bili_whoami",
		"stroll_ask",
		"stroll_comments",
		"stroll_deepen",
		"stroll_delivery",
		"stroll_dm_messages",
		"stroll_dm_sessions",
		"stroll_duty_run",
		"stroll_fav_add",
		"stroll_fav_folders",
		"stroll_hot_videos",
		"stroll_index",
		"stroll_login_poll",
		"stroll_login_start",
		"stroll_rank",
		"stroll_related",
		"stroll_reply",
		"stroll_resolve_uid",
		"stroll_search",
		"stroll_send_message",
		"stroll_status",
		"stroll_subtitle",
		"stroll_taste",
		"stroll_up_videos",
		"stroll_video_content",
		"stroll_video_info",
		"stroll_whoami",
		"tts",
		"office",
		"desktop_click",
		"desktop_drag",
		"desktop_elements",
		"desktop_key",
		"desktop_screenshot",
		"desktop_scroll",
		"desktop_type",
		"desktop_window",
		"wechat_send",
		"remote_term",
		"notes",
		"frp",
		"web_capture_state",
		"web_capture_log",
		"web_capture_steps",
		"web_capture_note",
		"web_capture_clear",
		"web_capture_report",
	],
	// Native CLIs inherit the conversation's model by default, so claude/codex need no own login;
	// agy only accepts its own model names, so it stays opt-in.
	nativeCliInheritModel: { claude: true, codex: true },
	terminalToolsEnabled: false,
	terminalBash: false,
	terminalBashIdleMs: 15_000,
	terminalBashMaxForegroundMs: 60_000,
	toolWatchdogTimeoutMs: DEFAULT_TOOL_WATCHDOG_TIMEOUT_MS,
	readDirEnabled: true,
	bgAutoCleanupMin: 0,
	engineIdleTimeoutMin: DEFAULT_ENGINE_IDLE_TIMEOUT_MIN,
	engineKeepCount: DEFAULT_ENGINE_KEEP_COUNT,
	agyMagpieDualRoute: DEFAULT_AGY_MAGPIE_DUAL_ROUTE,
	agyMagpieGatewayUrl: DEFAULT_AGY_MAGPIE_GATEWAY_URL,
	toolLazyLoading: DEFAULT_TOOL_LAZY_LOADING,
	codemodeMode: "on",
	codemodeInlineBudget: 3000,
	toolApprovalEnabled: true,
	questionnaireEnabled: true,
	questionPresentation: "queue",
	toolApprovalPresentation: "all",
	questionTimeoutSeconds: 240,
	goalModeEnabled: false,
	parallelReminderEnabled: true,
	autoResumeOnRestart: true,
	thinkingWrap: false,
	toolAutoCollapse: true,
	toolsWrap: false,
	mergeWorkCluster: true,
	toolImagesEnabled: true,
	keepRecentMessages: 15,
	reversePagination: false,
	showForkedParentSessions: true,
	retainFinishedConversations: false,
	archivedSessions: [],
	hiddenEngines: defaultHiddenEngines(),
	openRecentSessionOnProjectSwitch: true,
	skillsFullText: [],
	skillsCatalogMaxDesc: 250,
	skillsCatalogShowLocation: false,
	skillsCatalogBudget: 20000,
	skillsMaxFileBytes: 8192,
	skillsFullTextMaxBytes: 32768,
	chatUploadMaxMb: 20,
	workspaceUploadMaxMb: WORKSPACE_UPLOAD_DEFAULT_MB,
	folderUploadMaxMb: 32,
	visionBridgeEnabled: true,
	visionBridgeModel: null,
	visionBridgePromptMode: "append",
	visionBridgePrompt: "",
	scmCommitMsgPromptMode: "append",
	scmCommitMsgPrompt: "",
	quickAskEnabled: true,
	quickAskModel: null,
	billionContextEnabled: false,
	piElsewhereEnabled: false,
	agyNativeRollback: true,
	agySteerOnSend: true,
	agySteerDelaySec: DEFAULT_AGY_STEER_DELAY_SEC,
	quickAskThinking: "off",
	botDraftModel: null,
	botDraftThinking: "off",
	quickAskSystemPrompt: "",
	quickAskExplainPrompt: "解释下: {{input}}",
	quickAskTranslateModel: "free/auto",
	quickAskTranslateThinking: "off",
	quickAskTranslateEnabled: true,
	quickAskTranslateTarget: "auto",
	quickAskTranslateStyle: "natural",
	quickAskTranslatePrompt: DEFAULT_QUICK_ASK_TRANSLATE_PROMPT,
	quickAskReferenceMenus: true,
	quickAskConversationScope: "recent",
	quickAskFolderScope: "listing",
	planModePromptMode: "append",
	planModePrompt: "",
	subagentDefaultModel: null,
	subagentMaxDepth: 0,
	subagentAutoWakeMaxTurns: 5,
	steeringMode: "all",
	followUpMode: "all",
	retryMaxAttempts: 3,
	softCapTokens: 0,
	softCapByModel: {},
	autoCompactionInstructions: "",
	quickPhrases: ["继续", "上传发布", "上传github", "处理pr", "处理issue", "还有更好的方式吗", "关闭回复issue"],
	quickPhrasesEnabled: true,
	minimalNewChat: false,
	preserveDraftAcrossConversations: true,
	reviewPrompt: "",
	reviewDisabledSkills: ["reverse-engineer-anything"],
	disabledPlugins: [
		"approval-gate",
		"db-client",
		"dingtalk",
		"discord",
		"feishu",
		"image-toolkit",
		"imessage",
		"live-preview",
		"matrix",
		"mermaid",
		"pm2-manager",
		"run-trace",
		"session-migrate",
		"slack",
		"telegram",
		"tunnel",
		"vscode-editor",
		"wallpaper-engine",
		"wecom",
		"whatsapp",
		"legado-web",
		"webmail",
	],
	uiLayout: DEFAULT_UI_LAYOUT,
	defaultAgentPreset: "standard",
	defaultPermissionPreset: "workspace-write-never",
});

export const DEFAULT_CLIENT_SETTINGS: ClientSettings = DEFAULT_DARK_MINIMAL_SETTINGS;

export interface SettingsPreset extends Partial<ClientSettings> {
	name: string;
	plugins?: import("./protocol.js").UiPresetPluginDependency[];
}

export function settingsPresetToUi(p: SettingsPreset): import("./protocol.js").UiSettingsPreset {
	return {
		name: p.name,
		...(isPromptOnlyPreset(p) ? { scope: "prompt" as const } : {}),
		...(p.plugins ? { plugins: p.plugins } : {}),
		promptMode: p.promptMode === "replace" ? "replace" : "append",
		customSystemPrompt: p.customSystemPrompt ?? "",
		promptTemplate: p.promptTemplate ?? "",
		promptOverrides: { ...p.promptOverrides },
		promptDisabled: [...(p.promptDisabled ?? [])],
		disabledSkills: [...(p.disabledSkills ?? [])],
		disabledExtensions: [...(p.disabledExtensions ?? [])],
		reviewPrompt: p.reviewPrompt ?? "",
		reviewDisabledSkills: [...(p.reviewDisabledSkills ?? [])],
	};
}

export function extensionKey(e: {
	sourceInfo?: { origin?: string; source?: string; path?: string };
	path: string;
}): string {
	const src = e.sourceInfo;
	if (src?.origin === "package" && src.source) return src.source;
	return src?.path ?? e.path;
}

export function extensionKeyCandidates(e: {
	sourceInfo?: { origin?: string; source?: string; path?: string };
	path: string;
}): string[] {
	const keys = new Set<string>([extensionKey(e)]);
	const norm = e.path.replace(/\\/g, "/");
	const marker = "/node_modules/";
	const idx = norm.lastIndexOf(marker);
	if (idx !== -1) {
		const segs = norm.slice(idx + marker.length).split("/");
		const name = segs[0]?.startsWith("@") && segs[1] ? `${segs[0]}/${segs[1]}` : segs[0];
		if (name) keys.add(`npm:${name}`);
	}
	return [...keys];
}

export function isInternalExtension(e: { path: string; hidden?: boolean }): boolean {
	return Boolean(e.hidden) || e.path.startsWith("<inline:") || e.path.startsWith("<builtin:");
}

export function isExtensionDisabled(
	e: {
		sourceInfo?: { origin?: string; source?: string; path?: string };
		path: string;
		hidden?: boolean;
	},
	disabled: readonly string[],
): boolean {
	if (isInternalExtension(e)) return false;
	if (disabled.length === 0) return false;
	const keys = extensionKeyCandidates(e);
	return disabled.some((d) => keys.includes(d));
}

export function isExtensionEnabled(
	e: {
		sourceInfo?: { origin?: string; source?: string; path?: string };
		path: string;
		hidden?: boolean;
	},
	enabled: readonly string[],
): boolean {
	if (isInternalExtension(e)) return true;
	if (enabled.length === 0) return true;
	const keys = extensionKeyCandidates(e);
	return enabled.some((d) => keys.includes(d));
}

export const MAX_WORKSPACE_ROOTS = 8;

export function normalizeWorkspaceRoots(v: unknown): string[] {
	if (!Array.isArray(v)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of v) {
		if (typeof raw !== "string") continue;
		const p = raw.trim();
		if (!p || !isAbsolute(p)) continue;
		const abs = resolve(p);
		const key = normalizePathKey(abs);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(abs);
		if (out.length >= MAX_WORKSPACE_ROOTS) break;
	}
	return out;
}

export interface MarkerSettings {
	/** 已关闭的标记名。全局状态由此派生：任意一个标记开着 = 全局启用，全部关闭 = 全局关闭。 */
	disabledMarkers: string[];
}

/** 出厂默认关闭的内联标记（单源：客户端状态默认值、MarkerService 均取此处）。 */
export const DEFAULT_DISABLED_MARKERS: readonly string[] = ["notify", "action", "suggest"];

export interface EngineSessionBookmark {
	/** 该引擎上次使用的工作目录 */
	cwd?: string;
	/** 该引擎上次停留的会话标识（UniversalSession 为 convId，pi 引擎为 sessionFile 路径） */
	sessionRef?: string;
	/** 最近更新时间 */
	updatedAt?: number;
}

export interface InterruptedRunEntry {
	title: string;
	cwd: string;
	at: number;
	sessionFile?: string;
	engineId?: string;
	sessionId?: string;
}

export interface InterruptedClientGroup {
	clientId: string;
	engineId: string;
	entries: InterruptedRunEntry[];
}

export interface ClientState {
	lastCwd?: string;
	projects: { path: string; lastUsed: number }[];
	goalPrefs?: {
		reviewModel: string | null;
		maxRounds: number;
		locked: boolean;
		execModel?: string | null;
	};
	settings?: ClientSettings;
	presets?: SettingsPreset[];
	interrupted?: InterruptedRunEntry[];
	removedProjects?: string[];
	workspaceRoots?: Record<string, string[]>;
	projectProviderKeys?: Record<string, Record<string, string>>;
	projectModels?: Record<string, string>;
	engineProjectModels?: Record<string, Record<string, string>>;
	defaultModel?: string;
	defaultModels?: Record<string, string>;
	newChatModels?: Record<string, string>;
	/** 按引擎记忆的「上次新建会话权限模式」（与历史会话隔离） */
	newChatPermissionModes?: Record<string, string>;
	defaultProviderKeys?: Record<string, string>;
	markers?: MarkerSettings;
	pinnedSessions?: Record<string, string[]>;
	sessionTitles?: Record<string, Record<string, string>>;
	locale?: string;
	engine?: EngineId;
	defaultEngine?: EngineId;
	/** 按引擎隔离的上一次会话书签（键为 EngineId），切换引擎或重启后优先恢复对应引擎自己的目录与会话 */
	engineSessions?: Record<string, EngineSessionBookmark>;
	lastActive?: number;
}

export function normalizeStoredEngineId(raw: unknown): EngineId | undefined {
	return isEngineId(raw) ? raw : undefined;
}

export function normalizePathKey(p: string): string {
	// 空路径不能落到 resolve("")（会变成服务进程当前目录，导致所有缺省路径共用一个键）
	if (!p || !p.trim()) {
		return "";
	}
	if (p.startsWith("ssh://")) {
		return p;
	}
	try {
		if (process.platform === "win32") {
			return resolve(p).toLowerCase();
		}
		if (/^[a-zA-Z]:[\\/]/.test(p)) {
			const drive = p.slice(0, 2).toLowerCase();
			// 尾部斜杠也要归一：win32 走 resolve() 已经去掉了，这条非 win32 分支是自己拼的，
			// 留着会让 "e:/work/p" 与 "E:\\work\\p\\" 被当成两个目录（cwd 比对 / 缓存键 / 去重全分叉）。
			const rest = p.slice(2).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "");
			return (drive + rest).toLowerCase();
		}
		return resolve(p);
	} catch {
		return process.platform === "win32" ? p.toLowerCase() : p;
	}
}

export const CLIENT_STATE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export const MAX_TRACKED_CLIENTS = 50;
export const RECENT_PROJECTS_MAX = 100;

export const CLIENT_STATE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface SharedSettingsChange {
	readonly version: number;
	readonly clientId: string;
	readonly before: ClientSettings;
	readonly settings: ClientSettings;
}

function freezeSettings<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		for (const child of Object.values(value)) freezeSettings(child);
		Object.freeze(value);
	}
	return value;
}

function isStateRecord(value: unknown): value is Record<string, ClientState> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 中断续跑的时效上限：超过这个时长的中断记录不再自动续跑，只提示手动恢复
 * （避免重启后把很久以前的中断重放成新回合）。
 */
export const INTERRUPTED_RESUME_TTL_MS = 2 * 60 * 60 * 1000;

export class ClientStateStore {
	private cache: Record<string, ClientState> | null = null;
	/** 原文件读不出来时置位：读不到 ≠ 没有内容，本次运行一律不写盘，避免把读不到的原文件覆盖成空壳。 */
	private writeBlocked = false;
	private settingsVersion = 0;
	private settingsSnapshot: ClientSettings | undefined;
	private readonly settingsListeners = new Set<(change: SharedSettingsChange) => void | Promise<void>>();

	subscribeSettings(listener: (change: SharedSettingsChange) => void | Promise<void>): () => void {
		this.settingsListeners.add(listener);
		return () => {
			this.settingsListeners.delete(listener);
		};
	}

	getSettingsSnapshot(clientId: string): ClientSettings {
		return (this.settingsSnapshot ??= freezeSettings(this.readSettings(clientId)));
	}

	getSettingsVersion(): number {
		return this.settingsVersion;
	}

	private lastSweepAt = 0;
	private pendingRaw: string | null = null;
	private persistChain: Promise<void> = Promise.resolve();
	private persistScheduled = false;

	constructor(
		private filePath: string,
		_options?: { asyncPersist?: boolean },
	) {
		// 写入统一走非阻塞串行队列（X-01）：保留 asyncPersist 选项仅用于兼容既有调用点。
	}

	private static readonly GLOBAL_SETTINGS_KEY = "__settings__";

	get dataDir(): string {
		return dirname(this.filePath);
	}

	private loadedFromReadError = false;

	/**
	 * 异步预热：启动期在首个同步读取前 await，用带退避重试的非阻塞读把缓存建好。
	 * 后续同步 load() 直接命中缓存，不再在事件循环上做同步文件读。
	 */
	async warmUp(): Promise<void> {
		if (this.cache && !this.loadedFromReadError) {
			this.sweepStaleClientsIfNeeded();
			return;
		}
		let raw: string | undefined;
		let readError: unknown = null;
		try {
			raw = await readFileRetry(this.filePath);
		} catch (error) {
			readError = error;
			raw = undefined;
		}
		// 若已有成功加载的缓存则不重复初始化；若仅是同步兜底读失败建立的空缓存且异步读成功，允许用真实内容恢复。
		if (this.cache && !this.loadedFromReadError) return;
		if (readError !== null && (readError as NodeJS.ErrnoException).code !== "ENOENT") {
			// 读不出来时既备份不了也拿不到原文：再按空库写盘就是销毁用户设置，只能让本次运行只读。
			this.writeBlocked = true;
			this.loadedFromReadError = true;
			console.error(
				`[client-state] 读取 ${this.filePath} 失败，本次以空设置启动并停止写盘（原文件保持不动）`,
				readError,
			);
			stateLog.error("state_read_failed", {
				filePath: this.filePath,
				error: readError instanceof Error ? readError.message.slice(0, 500) : String(readError).slice(0, 500),
			});
		} else {
			this.writeBlocked = false;
			this.loadedFromReadError = false;
		}
		this.initializeFromRaw(raw);
	}

	private load(): Record<string, ClientState> {
		if (this.cache) {
			this.sweepStaleClientsIfNeeded();
			return this.cache;
		}
		let raw: string | undefined;
		try {
			// 冷启动兜底：普通单次同步读，不做阻塞退避；正常启动路径已由 warmUp() 预热缓存。
			raw = readFileSync(this.filePath, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				// 读不出来时既备份不了也拿不到原文：再按空库写盘就是销毁用户设置，只能让本次运行只读。
				this.writeBlocked = true;
				this.loadedFromReadError = true;
				console.error(`[client-state] 读取 ${this.filePath} 失败，本次以空设置启动并停止写盘（原文件保持不动）`, error);
				stateLog.error("state_read_failed", {
					filePath: this.filePath,
					error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
				});
			}
			raw = undefined;
		}
		return this.initializeFromRaw(raw);
	}

	/** 用已读到的原文初始化缓存（含解析、迁移与过期清理）；raw=undefined 表示文件不存在或读取失败。 */
	private initializeFromRaw(raw: string | undefined): Record<string, ClientState> {
		this.cache = {};
		if (raw !== undefined) {
			try {
				const parsed: unknown = JSON.parse(raw);
				if (isStateRecord(parsed)) {
					this.cache = parsed;
				} else {
					this.preserveUnreadable(raw, new Error(`顶层类型不可用：${Array.isArray(parsed) ? "array" : typeof parsed}`));
				}
			} catch (error) {
				this.preserveUnreadable(raw, error);
			}
		}
		let migrated = false;
		const globalState = (this.cache[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		const globalSet = new Set((globalState.removedProjects ?? []).map(normalizePathKey));
		for (const [id, cState] of Object.entries(this.cache)) {
			if (id !== ClientStateStore.GLOBAL_SETTINGS_KEY && cState.removedProjects?.length) {
				for (const p of cState.removedProjects) {
					const key = normalizePathKey(p);
					if (!globalSet.has(key)) {
						globalSet.add(key);
						(globalState.removedProjects ??= []).push(p);
						migrated = true;
					}
				}
			}
		}
		const projectsByKey = new Map<string, ClientState["projects"][number]>();
		for (const state of Object.values(this.cache)) {
			for (const project of state.projects ?? []) {
				const key = normalizePathKey(project.path);
				if (globalSet.has(key)) continue;
				const existing = projectsByKey.get(key);
				if (!existing || project.lastUsed > existing.lastUsed) projectsByKey.set(key, project);
			}
		}
		const projects = [...projectsByKey.values()].sort((a, b) => b.lastUsed - a.lastUsed).slice(0, RECENT_PROJECTS_MAX);
		const previousProjects = globalState.projects ?? [];
		if (
			projects.length !== previousProjects.length ||
			projects.some((p, i) => p.path !== previousProjects[i].path || p.lastUsed !== previousProjects[i].lastUsed)
		) {
			globalState.projects = projects;
			migrated = true;
		}
		this.lastSweepAt = Date.now();
		const evicted = this.sweepDeadClients();
		if (migrated || evicted > 0) {
			this.save();
		}
		return this.cache;
	}

	private sweepStaleClientsIfNeeded(): void {
		if (Date.now() - this.lastSweepAt < CLIENT_STATE_SWEEP_INTERVAL_MS) return;
		this.lastSweepAt = Date.now();
		if (this.sweepDeadClients() > 0) this.save();
	}

	private sweepDeadClients(): number {
		const all = this.cache;
		if (!all) return 0;
		const now = Date.now();
		const dead = new Set<string>();
		const activity = new Map<string, number>();
		for (const [id, state] of Object.entries(all)) {
			if (id === ClientStateStore.GLOBAL_SETTINGS_KEY) continue;
			let at = state.lastActive ?? 0;
			if (at <= 0) {
				for (const p of state.projects ?? []) if (p.lastUsed > at) at = p.lastUsed;
				for (const i of state.interrupted ?? []) if (i.at > at) at = i.at;
				if (at > 0) state.lastActive = at;
			}
			activity.set(id, at);
			if (at > 0 && now - at > CLIENT_STATE_RETENTION_MS) dead.add(id);
		}
		if (activity.size - dead.size > MAX_TRACKED_CLIENTS) {
			const survivors = [...activity.entries()].filter(([id]) => !dead.has(id)).sort((a, b) => b[1] - a[1]);
			for (const [id] of survivors.slice(MAX_TRACKED_CLIENTS)) dead.add(id);
		}
		for (const id of dead) delete all[id];
		return dead.size;
	}

	private touchClient(all: Record<string, ClientState>, clientId: string): void {
		const state = all[clientId];
		if (state) state.lastActive = Date.now();
	}

	/**
	 * 解析失败/结构不认识时不能直接降级成空库——下一次 save 会把用户全部设置覆盖掉。
	 * 先把原文件改名留存（与 `composer-drafts` / `model-admin` 同一套 `.corrupt-<ts>` 约定：改名而非拷贝，
	 * 免得下一次启动又对同一个坏文件留第二份副本），再做空库启动；写盘不禁用——备份已落盘，可写才不会
	 * 让整个设置面板跟着失效。
	 */
	private preserveUnreadable(raw: string, error: unknown): void {
		if (!raw.trim()) return; // 0 字节 / 全空白：没有内容可救，也不留空副本
		const backup = `${this.filePath}.corrupt-${Date.now()}`;
		try {
			renameSync(this.filePath, backup);
			console.error(`[client-state] ${this.filePath} 无法解析，已改名留存到 ${backup}，本次以空设置启动`, error);
			stateLog.warn("state_corrupt_quarantined", {
				filePath: this.filePath,
				backup,
				error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
			});
		} catch (backupError) {
			// 无法备份时严禁继续覆盖原损坏文件：停写并保留现场
			this.writeBlocked = true;
			console.error(`[client-state] ${this.filePath} 无法解析且无法留存，本次运行停止写盘以保护原文件`, backupError);
			stateLog.error("state_corrupt_unrecoverable", {
				filePath: this.filePath,
				error: backupError instanceof Error ? backupError.message.slice(0, 500) : String(backupError).slice(0, 500),
			});
		}
	}

	private save(): void {
		// 备份已完成（见 preserveUnreadable）才允许继续写；读不到原文件的场景没备份可做，
		// 只能拒绝覆盖并如实报错——不许把“没写盘”装成保存成功。
		if (this.writeBlocked) {
			throw new Error(`配置文件读取失败，本次运行不写盘以避免覆盖：${this.filePath}`);
		}
		// 异步串行合并落盘（X-01）：内存状态先行生效，连续写自动合并为最新快照，
		// 消除请求路径上的同步 fsync / Windows EBUSY 退避阻塞；失败记入 lastPersistError 由 flush() 抛出。
		this.pendingRaw = JSON.stringify(this.cache, null, 2);
		// 已有更新的完整快照排队，清空旧的失败快照，避免 flush() 把陈旧内容回写覆盖新状态。
		this.lastFailedRaw = null;
		if (!this.persistScheduled) {
			this.persistScheduled = true;
			this.persistChain = this.persistChain.then(() => this.drainAsyncPersist());
		}
	}

	private lastPersistError: unknown = null;
	private lastFailedRaw: string | null = null;

	private async drainAsyncPersist(): Promise<void> {
		while (this.pendingRaw !== null) {
			const raw = this.pendingRaw;
			this.pendingRaw = null;
			try {
				await writeAtomic(this.filePath, raw);
				this.lastPersistError = null;
				this.lastFailedRaw = null;
			} catch (error) {
				this.lastPersistError = error;
				if (this.pendingRaw === null) this.lastFailedRaw = raw;
				console.error(`[client-state] 异步写盘失败（${this.filePath}）:`, error);
				stateLog.error("state_persist_failed", {
					filePath: this.filePath,
					error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
				});
			}
		}
		this.persistScheduled = false;
	}

	/** 等待所有在飞与排队的异步状态落盘完成（用于进程关停与测试验收，X-01）。 */
	async flush(): Promise<void> {
		// 仅在当前无在飞/排队写盘时才重投上次失败快照，防止覆盖正在落盘的新状态。
		if (!this.persistScheduled && this.pendingRaw === null && this.lastFailedRaw !== null) {
			this.pendingRaw = this.lastFailedRaw;
			this.lastFailedRaw = null;
		}
		while (this.persistScheduled || this.pendingRaw !== null) {
			if (!this.persistScheduled && this.pendingRaw !== null) {
				this.persistScheduled = true;
				this.persistChain = this.persistChain.then(() => this.drainAsyncPersist());
			}
			await this.persistChain;
		}
		if (this.lastPersistError !== null) {
			const err = this.lastPersistError;
			this.lastPersistError = null;
			throw err;
		}
	}

	get(clientId: string): ClientState {
		return this.load()[clientId] ?? { projects: [] };
	}

	/**
	 * 记录一个项目。
	 * - `promote`（默认）= 真实对话活动，把 `lastUsed` 顶到当前时间；项目排序只认这个。
	 * - `promote: false` = 浏览/切换/恢复，只记 `lastCwd`、清 tombstone、缺省登记（`lastUsed: 0`），
	 *   不刷新时间，所以只是点开看看不会把项目顶到最新。
	 */
	remember(clientId: string, cwd: string, opts?: { promote?: boolean }): void {
		const all = this.load();
		const state = (all[clientId] ??= { projects: [] });
		this.touchClient(all, clientId);
		state.lastCwd = cwd;
		const now = Date.now();
		const targetKey = normalizePathKey(cwd);
		const promote = opts?.promote !== false;
		// Also persist in global settings so new tabs and sessions inherit it immediately
		const globalState = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		if (promote) {
			state.projects = [
				{ path: cwd, lastUsed: now },
				...state.projects.filter((p) => normalizePathKey(p.path) !== targetKey),
			].slice(0, RECENT_PROJECTS_MAX);
			globalState.projects = [
				{ path: cwd, lastUsed: now },
				...(globalState.projects ?? []).filter((p) => normalizePathKey(p.path) !== targetKey),
			].slice(0, RECENT_PROJECTS_MAX);
		} else {
			// 浏览不算「最近对话」：已登记的不动时间，没登记的补一条 lastUsed: 0 留着位置
			if (!state.projects.some((p) => normalizePathKey(p.path) === targetKey)) {
				state.projects = [{ path: cwd, lastUsed: 0 }, ...state.projects].slice(0, RECENT_PROJECTS_MAX);
			}
			if (!(globalState.projects ?? []).some((p) => normalizePathKey(p.path) === targetKey)) {
				globalState.projects = [{ path: cwd, lastUsed: 0 }, ...(globalState.projects ?? [])].slice(
					0,
					RECENT_PROJECTS_MAX,
				);
			}
		}
		// Opening the workspace again clears its removal tombstone across all clients and global settings.
		for (const cState of Object.values(all)) {
			if (cState.removedProjects?.length) {
				cState.removedProjects = cState.removedProjects.filter((p) => normalizePathKey(p) !== targetKey);
			}
		}
		this.save();
	}

	removeProject(clientId: string, cwd: string): void {
		const all = this.load();
		const targetKey = normalizePathKey(cwd);
		const state = (all[clientId] ??= { projects: [] });
		this.touchClient(all, clientId);
		state.projects = state.projects.filter((p) => normalizePathKey(p.path) !== targetKey);
		if (state.lastCwd && normalizePathKey(state.lastCwd) === targetKey) delete state.lastCwd;
		const removed = (state.removedProjects ?? []).filter((p) => normalizePathKey(p) !== targetKey);
		removed.push(cwd);
		state.removedProjects = removed;

		const globalState = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		const globalRemoved = (globalState.removedProjects ?? []).filter((p) => normalizePathKey(p) !== targetKey);
		globalRemoved.push(cwd);
		globalState.removedProjects = globalRemoved;

		for (const cState of Object.values(all)) {
			if (cState.projects) {
				cState.projects = cState.projects.filter((p) => normalizePathKey(p.path) !== targetKey);
			}
			// 同步清理所有客户端指向已移除项目的 lastCwd 与引擎书签，防止刷新重连时按书签自动恢复目录并清除墓碑
			if (cState.lastCwd && normalizePathKey(cState.lastCwd) === targetKey) {
				delete cState.lastCwd;
			}
			if (cState.engineSessions) {
				for (const [eng, bookmark] of Object.entries(cState.engineSessions)) {
					if (bookmark?.cwd && normalizePathKey(bookmark.cwd) === targetKey) {
						delete cState.engineSessions[eng];
					}
				}
				if (Object.keys(cState.engineSessions).length === 0) {
					delete cState.engineSessions;
				}
			}
		}
		this.save();
	}

	getRemovedProjects(clientId: string): string[] {
		const all = this.load();
		const clientRemoved = all[clientId]?.removedProjects ?? [];
		const globalRemoved = all[ClientStateStore.GLOBAL_SETTINGS_KEY]?.removedProjects ?? [];
		if (globalRemoved.length === 0) return clientRemoved;
		if (clientRemoved.length === 0) return globalRemoved;
		const seen = new Set<string>();
		const result: string[] = [];
		for (const p of [...clientRemoved, ...globalRemoved]) {
			const key = normalizePathKey(p);
			if (!seen.has(key)) {
				seen.add(key);
				result.push(p);
			}
		}
		return result;
	}

	/**
	 * Get recent projects merged across the client's own history, global settings,
	 * and other clients in this store, filtering out tombstoned paths and non-existent paths.
	 *
	 * 性能（issue #441）：先按 lastUsed 排序截断到 30 条，再对候选做存活性探测——
	 * 旧实现先对全部合并路径逐个同步 existsSync 再截断，Windows 上已断连的网络
	 * 驱动器单次 existsSync 可阻塞数秒且直接跑在事件循环上，会把整个服务界面
	 * （所有客户端 WS/HTTP）冻结。截断后探测把单次探测次数封顶 30；探测改异步
	 * fsPromises.access（调用链本就是 async），不再阻塞事件循环。代价是前 30 名
	 * 里有失效路径时不再回补更旧的项目（列表可能短于 30），属可接受的取舍。
	 */
	async getRecentProjects(clientId: string): Promise<{ path: string; lastUsed: number }[]> {
		const all = this.load();
		const removedKeys = new Set(this.getRemovedProjects(clientId).map(normalizePathKey));
		const map = new Map<string, { path: string; lastUsed: number }>();

		const merge = (list?: { path: string; lastUsed: number }[]) => {
			if (!list) return;
			for (const p of list) {
				if (!p?.path) continue;
				const key = normalizePathKey(p.path);
				if (removedKeys.has(key)) continue;
				const existing = map.get(key);
				if (!existing || p.lastUsed > existing.lastUsed) {
					map.set(key, { path: p.path, lastUsed: p.lastUsed });
				}
			}
		};

		// Merge client's own projects first, then global settings, then all other clients
		merge(all[clientId]?.projects);
		merge(all[ClientStateStore.GLOBAL_SETTINGS_KEY]?.projects);
		for (const [id, cState] of Object.entries(all)) {
			if (id !== clientId && id !== ClientStateStore.GLOBAL_SETTINGS_KEY) {
				merge(cState.projects);
			}
		}

		const candidates = [...map.values()].sort((a, b) => b.lastUsed - a.lastUsed).slice(0, RECENT_PROJECTS_MAX);
		const probes = await Promise.allSettled(candidates.map((p) => this.pathExists(p.path)));
		return candidates.filter((_, i) => {
			const probe = probes[i];
			return probe?.status === "fulfilled" && probe.value;
		});
	}

	protected async pathExists(path: string): Promise<boolean> {
		if (path.startsWith("ssh://")) {
			return true;
		}
		return fsPromises.access(path).then(
			() => true,
			() => false,
		);
	}

	/**
	 * 不再提供「扫盘发现项目」写入：项目只由 `remember()` 登记（用户在 pi-web-ui 真的打开/使用过）。
	 */

	getGoalPrefs(clientId: string): ClientState["goalPrefs"] {
		const s = this.load()[clientId];
		if (!s?.goalPrefs) return undefined;
		return {
			reviewModel: s.goalPrefs.reviewModel ?? null,
			maxRounds: s.goalPrefs.maxRounds ?? 0,
			locked: s.goalPrefs.locked ?? true,
			execModel: s.goalPrefs.execModel ?? null,
		};
	}

	getWorkspaceRoots(clientId: string, cwd: string): string[] {
		return this.load()[clientId]?.workspaceRoots?.[cwd] ?? [];
	}

	saveWorkspaceRoots(clientId: string, cwd: string, roots: string[]): void {
		const all = this.load();
		const state = (all[clientId] ??= { projects: [] });
		this.touchClient(all, clientId);
		const next = normalizeWorkspaceRoots(roots);
		if (next.length === 0) {
			if (state.workspaceRoots) {
				delete state.workspaceRoots[cwd];
				if (Object.keys(state.workspaceRoots).length === 0) delete state.workspaceRoots;
			}
			this.save();
			return;
		}
		(state.workspaceRoots ??= {})[cwd] = next;
		this.save();
	}

	saveLocale(clientId: string, locale: string): void {
		const code = locale.trim().slice(0, 16);
		if (!code) return;
		const all = this.load();
		const state = (all[clientId] ??= { projects: [] });
		this.touchClient(all, clientId);
		if (state.locale === code) return;
		state.locale = code;
		this.save();
	}

	saveGoalPrefs(clientId: string, prefs: ClientState["goalPrefs"]): void {
		const all = this.load();
		const state = (all[clientId] ??= { projects: [] });
		this.touchClient(all, clientId);
		state.goalPrefs = {
			reviewModel: prefs?.reviewModel ?? null,
			maxRounds: prefs?.maxRounds ?? 0,
			locked: prefs?.locked ?? true,
			execModel: prefs?.execModel ?? null,
		};
		this.save();
	}

	/**
	 * 记录某客户端在服务停机时仍在运行的会话。
	 * - 传入 engineId 时，仅替换该引擎名下的旧记录，保留同客户端其他引擎的中断记录，避免多引擎互相覆盖；
	 * - 未传 engineId 时视为 "pi"（向后兼容旧调用方）。
	 */
	saveInterrupted(clientId: string, list: InterruptedRunEntry[], engineId?: string): void {
		if (list.length === 0) return;
		const all = this.load();
		const state = (all[clientId] ??= { projects: [] });
		this.touchClient(all, clientId);
		const normalizedEngine = (engineId ?? list[0]?.engineId ?? "pi").trim() || "pi";
		const normalized = list.slice(0, 8).map((entry) => ({
			...entry,
			engineId: (entry.engineId ?? normalizedEngine).trim() || "pi",
		}));
		const others = (state.interrupted ?? []).filter(
			(entry) => ((entry.engineId ?? "pi").trim() || "pi") !== normalizedEngine,
		);
		state.interrupted = [...others, ...normalized].slice(-24);
		this.save();
	}

	/**
	 * 只读中断列表：续跑链路以「成功才 ack」为准，所以取用与删除必须分开
	 * （`takeInterrupted` 是旧的「取完即清」语义，不再用于续跑）。
	 * 传入 engineId 时仅返回归属该引擎的条目（无 engineId 的历史记录默认归属 "pi"）。
	 */
	listInterrupted(clientId: string, engineId?: string): NonNullable<ClientState["interrupted"]> {
		const list = this.load()[clientId]?.interrupted;
		if (!list?.length) return [];
		const filtered = engineId ? list.filter((entry) => ((entry.engineId ?? "pi").trim() || "pi") === engineId) : list;
		return filtered.length ? structuredClone(filtered) : [];
	}

	/** 列出所有存在待恢复中断记录的 (clientId, engineId) 分组，供服务启动时后台自动续跑 */
	listAllInterrupted(): InterruptedClientGroup[] {
		const all = this.load();
		const groups: InterruptedClientGroup[] = [];
		for (const [clientId, state] of Object.entries(all)) {
			if (!state?.interrupted?.length) continue;
			const byEngine = new Map<string, InterruptedRunEntry[]>();
			for (const entry of state.interrupted) {
				const eid = (entry.engineId ?? "pi").trim() || "pi";
				let bucket = byEngine.get(eid);
				if (!bucket) {
					bucket = [];
					byEngine.set(eid, bucket);
				}
				bucket.push(structuredClone(entry));
			}
			for (const [engineId, entries] of byEngine) {
				groups.push({ clientId, engineId, entries });
			}
		}
		return groups;
	}

	/** 按 `sessionFile || sessionId || ""` 精确剔除已成功续跑的记录；传入 engineId 时仅操作该引擎。 */
	dropInterrupted(clientId: string, keys: string[], engineId?: string): void {
		const all = this.load();
		const state = all[clientId];
		if (!state?.interrupted?.length || keys.length === 0) return;
		const drop = new Set(keys);
		const kept = state.interrupted.filter((entry) => {
			if (engineId && ((entry.engineId ?? "pi").trim() || "pi") !== engineId) return true;
			const key = entry.sessionFile || entry.sessionId || "";
			return !drop.has(key);
		});
		if (kept.length === state.interrupted.length) return;
		this.touchClient(all, clientId);
		if (kept.length > 0) state.interrupted = kept;
		else delete state.interrupted;
		this.save();
	}

	takeInterrupted(clientId: string): ClientState["interrupted"] {
		const all = this.load();
		const state = all[clientId];
		const list = state?.interrupted;
		if (list?.length && state) {
			this.touchClient(all, clientId);
			delete state.interrupted;
			this.save();
		}
		return list;
	}

	getSettings(clientId: string): ClientSettings {
		return structuredClone(this.getSettingsSnapshot(clientId));
	}

	private readSettings(_clientId: string): ClientSettings {
		const s = this.load()[ClientStateStore.GLOBAL_SETTINGS_KEY];
		const stored = structuredClone(s?.settings);
		let promptTemplate = "";
		let promptOverrides: Record<string, string> = {};
		if (stored?.promptTemplate !== undefined) {
			promptTemplate = stored.promptTemplate ?? "";
			promptOverrides = normalizePromptOverrides(stored?.promptOverrides);
		} else if (stored && typeof stored.customSystemPrompt === "string" && stored.customSystemPrompt.trim()) {
			promptOverrides = normalizePromptOverrides({
				[stored.promptMode === "replace" ? "soul" : "append"]: stored.customSystemPrompt,
			});
		} else if (!stored) {
			promptOverrides = { ...DEFAULT_CLIENT_SETTINGS.promptOverrides };
		}
		return {
			promptMode: stored?.promptMode === "replace" ? "replace" : "append",
			customSystemPrompt: stored?.customSystemPrompt ?? (stored ? "" : DEFAULT_CLIENT_SETTINGS.customSystemPrompt),
			promptTemplate,
			promptOverrides,
			promptDisabled: normalizePromptDisabled(stored),
			_promptPluginDevConfigured: stored?._promptPluginDevConfigured,
			toolPromptOverrides: normalizeToolPromptOverrides(stored?.toolPromptOverrides),
			disabledSkills: stored?.disabledSkills ?? (stored ? [] : [...DEFAULT_CLIENT_SETTINGS.disabledSkills]),
			disabledExtensions: stored?.disabledExtensions ?? (stored ? [] : [...DEFAULT_CLIENT_SETTINGS.disabledExtensions]),
			disabledAgentTools:
				stored?.disabledAgentTools !== undefined
					? legacyToDisabled(stored)
					: stored
						? legacyToDisabled(stored ?? {})
						: [...DEFAULT_CLIENT_SETTINGS.disabledAgentTools],
			toolOnDemandTools: normalizeToolOnDemandList(
				stored?.toolOnDemandTools ?? (stored ? undefined : DEFAULT_CLIENT_SETTINGS.toolOnDemandTools),
			),
			disabledPluginTools:
				stored?.disabledPluginTools !== undefined
					? normalizeDisabledPluginTools(stored.disabledPluginTools)
					: stored
						? []
						: [...(DEFAULT_CLIENT_SETTINGS.disabledPluginTools ?? [])],
			nativeCliInheritModel: normalizeNativeCliInheritModel(stored?.nativeCliInheritModel),
			terminalToolsEnabled:
				stored?.disabledAgentTools !== undefined
					? deriveLegacy(legacyToDisabled(stored)).terminalToolsEnabled
					: (stored?.terminalToolsEnabled ?? (stored ? false : DEFAULT_CLIENT_SETTINGS.terminalToolsEnabled)),
			terminalBash: stored?.terminalBash ?? (stored ? false : DEFAULT_CLIENT_SETTINGS.terminalBash),
			terminalBashIdleMs: stored?.terminalBashIdleMs ?? (stored ? 15_000 : DEFAULT_CLIENT_SETTINGS.terminalBashIdleMs),
			terminalBashMaxForegroundMs:
				stored?.terminalBashMaxForegroundMs ?? (stored ? 60_000 : DEFAULT_CLIENT_SETTINGS.terminalBashMaxForegroundMs),
			toolWatchdogTimeoutMs: normalizeToolWatchdogTimeoutMs(stored?.toolWatchdogTimeoutMs),
			readDirEnabled: stored?.readDirEnabled ?? true,
			bgAutoCleanupMin: normalizeBgCleanupMinutes(
				stored?.bgAutoCleanupMin ?? (stored ? 0 : DEFAULT_CLIENT_SETTINGS.bgAutoCleanupMin),
			),
			engineIdleTimeoutMin: setEngineIdleTimeoutMin(stored?.engineIdleTimeoutMin ?? DEFAULT_ENGINE_IDLE_TIMEOUT_MIN),
			engineKeepCount: setEngineKeepCount(stored?.engineKeepCount ?? DEFAULT_ENGINE_KEEP_COUNT),
			agyMagpieGatewayUrl: setAgyMagpieGatewayUrl(stored?.agyMagpieGatewayUrl ?? DEFAULT_AGY_MAGPIE_GATEWAY_URL),
			agyMagpieDualRoute: setAgyMagpieDualRoute(stored?.agyMagpieDualRoute ?? DEFAULT_AGY_MAGPIE_DUAL_ROUTE),
			toolLazyLoading: stored?.toolLazyLoading ?? DEFAULT_TOOL_LAZY_LOADING,
			codemodeMode: normalizeCodemodeMode(stored?.codemodeMode),
			codemodeInlineBudget: normalizeCodemodeInlineBudget(stored?.codemodeInlineBudget),
			toolApprovalEnabled: stored?.toolApprovalEnabled ?? (stored ? true : DEFAULT_CLIENT_SETTINGS.toolApprovalEnabled),
			questionnaireEnabled:
				stored?.disabledAgentTools !== undefined
					? deriveLegacy(legacyToDisabled(stored)).questionnaireEnabled
					: (stored?.questionnaireEnabled ?? true),
			questionPresentation:
				stored?.questionPresentation === "all" || stored?.questionPresentation === "manual"
					? stored.questionPresentation
					: "queue",
			toolApprovalPresentation:
				stored?.toolApprovalPresentation === "queue" || stored?.toolApprovalPresentation === "manual"
					? stored.toolApprovalPresentation
					: "all",
			questionTimeoutSeconds:
				Number.isFinite(stored?.questionTimeoutSeconds) && Number(stored?.questionTimeoutSeconds) >= 0
					? Math.floor(Number(stored?.questionTimeoutSeconds))
					: 240,
			goalModeEnabled: stored?.goalModeEnabled ?? true,
			parallelReminderEnabled: stored?.parallelReminderEnabled ?? true,
			autoResumeOnRestart: stored?.autoResumeOnRestart ?? true,
			thinkingWrap: stored?.thinkingWrap ?? false,
			toolAutoCollapse: stored?.toolAutoCollapse ?? true,
			devNoCache: stored?.devNoCache,
			autoReload: stored?.autoReload,
			toolsWrap: stored?.toolsWrap ?? (stored ? true : DEFAULT_CLIENT_SETTINGS.toolsWrap),
			mergeWorkCluster: stored?.mergeWorkCluster ?? true,
			billionContextEnabled: stored?.billionContextEnabled ?? false,
			piElsewhereEnabled: stored?.piElsewhereEnabled ?? false,
			agyNativeRollback: stored?.agyNativeRollback ?? true,
			agySteerOnSend: stored?.agySteerOnSend ?? true,
			agySteerDelaySec: normalizeAgySteerDelaySec(stored?.agySteerDelaySec),
			toolImagesEnabled: stored?.toolImagesEnabled ?? true,
			keepRecentMessages: normalizeKeepRecentMessages(stored?.keepRecentMessages),
			reversePagination: stored?.reversePagination ?? false,
			showForkedParentSessions: stored?.showForkedParentSessions ?? true,
			retainFinishedConversations: stored?.retainFinishedConversations ?? false,
			archivedSessions: Array.isArray(stored?.archivedSessions)
				? [...new Set(stored.archivedSessions.filter((x) => typeof x === "string" && x.trim()))]
				: [],
			hiddenEngines: Array.isArray(stored?.hiddenEngines)
				? [...new Set(stored.hiddenEngines.filter((x) => typeof x === "string" && x.trim()))]
				: [...DEFAULT_HIDDEN_ENGINES],
			defaultEngine: normalizeStoredEngineId(stored?.defaultEngine ?? this.getDefaultEngine()),
			openRecentSessionOnProjectSwitch:
				stored?.openRecentSessionOnProjectSwitch ?? DEFAULT_CLIENT_SETTINGS.openRecentSessionOnProjectSwitch,
			skillsFullText: normalizeSkillList(stored?.skillsFullText),
			skillsCatalogMaxDesc: normalizeSkillsCatalogMaxDesc(stored?.skillsCatalogMaxDesc),
			skillsCatalogShowLocation: Boolean(stored?.skillsCatalogShowLocation ?? false),
			skillsCatalogBudget: normalizeSkillsCatalogBudget(stored?.skillsCatalogBudget),
			skillsMaxFileBytes: normalizeSkillsMaxFileBytes(stored?.skillsMaxFileBytes),
			skillsFullTextMaxBytes: normalizeSkillsFullTextMaxBytes(stored?.skillsFullTextMaxBytes),
			chatUploadMaxMb: normalizeUploadMaxMb(stored?.chatUploadMaxMb, 20),
			workspaceUploadMaxMb: normalizeUploadMaxMb(
				stored?.workspaceUploadMaxMb,
				WORKSPACE_UPLOAD_DEFAULT_MB,
				WORKSPACE_UPLOAD_MAX_MB,
			),
			folderUploadMaxMb: normalizeUploadMaxMb(stored?.folderUploadMaxMb, 32),
			visionBridgeEnabled: stored?.visionBridgeEnabled ?? (stored ? true : DEFAULT_CLIENT_SETTINGS.visionBridgeEnabled),
			visionBridgeModel: stored?.visionBridgeModel ?? null,
			visionBridgePromptMode: stored?.visionBridgePromptMode === "replace" ? "replace" : "append",
			visionBridgePrompt: stored?.visionBridgePrompt ?? "",
			scmCommitMsgPromptMode: stored?.scmCommitMsgPromptMode === "replace" ? "replace" : "append",
			scmCommitMsgPrompt: stored?.scmCommitMsgPrompt ?? "",
			...normalizeQuickAskSettings(stored ?? {}),
			...normalizeBotDraftSettings(stored ?? {}),
			planModePromptMode: stored?.planModePromptMode === "replace" ? "replace" : "append",
			planModePrompt: stored?.planModePrompt ?? "",
			subagentDefaultModel: stored?.subagentDefaultModel ?? null,
			subagentMaxDepth: stored?.subagentMaxDepth ?? 0,
			subagentAutoWakeMaxTurns: normalizeSubagentAutoWakeMaxTurns(
				stored?.subagentAutoWakeMaxTurns ?? (stored ? undefined : DEFAULT_CLIENT_SETTINGS.subagentAutoWakeMaxTurns),
			),
			steeringMode: normalizeQueueMode(stored?.steeringMode),
			followUpMode: normalizeQueueMode(stored?.followUpMode),
			retryMaxAttempts: normalizeRetryMaxAttempts(stored?.retryMaxAttempts),
			softCapTokens: normalizeSoftCapTokens(stored?.softCapTokens),
			softCapByModel: normalizeSoftCapByModel(stored?.softCapByModel),
			autoCompactionInstructions: normalizeAutoCompactionInstructions(stored?.autoCompactionInstructions),
			quickPhrases: stored?.quickPhrases ?? [...DEFAULT_CLIENT_SETTINGS.quickPhrases],
			quickPhrasesEnabled: stored?.quickPhrasesEnabled ?? true,
			minimalNewChat: stored?.minimalNewChat ?? false,
			preserveDraftAcrossConversations: stored?.preserveDraftAcrossConversations ?? true,
			reviewPrompt: stored?.reviewPrompt ?? "",
			reviewDisabledSkills:
				stored?.reviewDisabledSkills ?? (stored ? [] : [...DEFAULT_CLIENT_SETTINGS.reviewDisabledSkills]),
			disabledPlugins: stored?.disabledPlugins ?? (stored ? [] : [...(DEFAULT_CLIENT_SETTINGS.disabledPlugins ?? [])]),
			uiLayout: stored?.uiLayout ? normalizeUiLayout(stored.uiLayout) : structuredClone(DEFAULT_UI_LAYOUT),
			defaultAgentPreset:
				typeof stored?.defaultAgentPreset === "string" && stored.defaultAgentPreset
					? stored.defaultAgentPreset
					: "standard",
			defaultPermissionPreset:
				typeof stored?.defaultPermissionPreset === "string" && stored.defaultPermissionPreset
					? stored.defaultPermissionPreset
					: stored
						? "workspace-write-never"
						: (DEFAULT_CLIENT_SETTINGS.defaultPermissionPreset ?? "workspace-write-never"),
			claudePermissionMode:
				typeof stored?.claudePermissionMode === "string" && stored.claudePermissionMode
					? stored.claudePermissionMode
					: undefined,
		};
	}

	/** Persist the settings-panel state (partial merge) — global shared config. */
	saveSettings(_clientId: string, settings: Partial<ClientSettings>): ClientSettings {
		const before = this.getSettingsSnapshot(_clientId);
		const all = this.load();
		const state = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		const cur = state.settings ?? ({} as ClientSettings);
		state.settings = {
			promptMode: settings.promptMode ?? cur.promptMode ?? "append",
			customSystemPrompt: settings.customSystemPrompt ?? cur.customSystemPrompt ?? "",
			promptTemplate: settings.promptTemplate ?? cur.promptTemplate ?? "",
			promptOverrides: { ...(settings.promptOverrides ?? cur.promptOverrides) },
			promptDisabled:
				settings.promptDisabled !== undefined
					? [...settings.promptDisabled]
					: (cur.promptDisabled ?? [...DEFAULT_PROMPT_DISABLED]),
			_promptPluginDevConfigured:
				settings.promptDisabled !== undefined ? true : (cur._promptPluginDevConfigured ?? false),
			toolPromptOverrides: normalizeToolPromptOverrides(settings.toolPromptOverrides ?? cur.toolPromptOverrides),
			disabledSkills: settings.disabledSkills ?? cur.disabledSkills ?? [],
			disabledExtensions: settings.disabledExtensions ?? cur.disabledExtensions ?? [],
			disabledAgentTools: normalizeDisabledAgentTools(settings.disabledAgentTools ?? cur.disabledAgentTools),
			toolOnDemandTools: normalizeToolOnDemandList(settings.toolOnDemandTools ?? cur.toolOnDemandTools),
			disabledPluginTools: normalizeDisabledPluginTools(settings.disabledPluginTools ?? cur.disabledPluginTools),
			nativeCliInheritModel: {
				...normalizeNativeCliInheritModel(cur.nativeCliInheritModel),
				...normalizeNativeCliInheritModel(settings.nativeCliInheritModel),
			},
			terminalToolsEnabled: settings.terminalToolsEnabled ?? cur.terminalToolsEnabled ?? false,
			terminalBash: settings.terminalBash ?? cur.terminalBash ?? false,
			terminalBashIdleMs: settings.terminalBashIdleMs ?? cur.terminalBashIdleMs ?? 15_000,
			terminalBashMaxForegroundMs: settings.terminalBashMaxForegroundMs ?? cur.terminalBashMaxForegroundMs ?? 60_000,
			toolWatchdogTimeoutMs: normalizeToolWatchdogTimeoutMs(
				settings.toolWatchdogTimeoutMs ?? cur.toolWatchdogTimeoutMs ?? DEFAULT_TOOL_WATCHDOG_TIMEOUT_MS,
			),
			readDirEnabled: settings.readDirEnabled ?? cur.readDirEnabled ?? true,
			bgAutoCleanupMin: normalizeBgCleanupMinutes(settings.bgAutoCleanupMin ?? cur.bgAutoCleanupMin),
			engineIdleTimeoutMin: setEngineIdleTimeoutMin(settings.engineIdleTimeoutMin ?? cur.engineIdleTimeoutMin),
			engineKeepCount: setEngineKeepCount(settings.engineKeepCount ?? cur.engineKeepCount),
			agyMagpieGatewayUrl: setAgyMagpieGatewayUrl(settings.agyMagpieGatewayUrl ?? cur.agyMagpieGatewayUrl),
			agyMagpieDualRoute: setAgyMagpieDualRoute(settings.agyMagpieDualRoute ?? cur.agyMagpieDualRoute),
			toolLazyLoading: settings.toolLazyLoading ?? cur.toolLazyLoading ?? DEFAULT_TOOL_LAZY_LOADING,
			codemodeMode: normalizeCodemodeMode(settings.codemodeMode ?? cur.codemodeMode ?? DEFAULT_CODEMODE_MODE),
			codemodeInlineBudget: normalizeCodemodeInlineBudget(
				settings.codemodeInlineBudget ?? cur.codemodeInlineBudget ?? DEFAULT_CODEMODE_INLINE_BUDGET,
			),
			toolApprovalEnabled: settings.toolApprovalEnabled ?? cur.toolApprovalEnabled ?? true,
			questionnaireEnabled: settings.questionnaireEnabled ?? cur.questionnaireEnabled ?? true,
			questionPresentation: settings.questionPresentation ?? cur.questionPresentation ?? "queue",
			toolApprovalPresentation: settings.toolApprovalPresentation ?? cur.toolApprovalPresentation ?? "all",
			questionTimeoutSeconds: settings.questionTimeoutSeconds ?? cur.questionTimeoutSeconds ?? 240,
			goalModeEnabled: settings.goalModeEnabled ?? cur.goalModeEnabled ?? true,
			parallelReminderEnabled: settings.parallelReminderEnabled ?? cur.parallelReminderEnabled ?? true,
			autoResumeOnRestart: settings.autoResumeOnRestart ?? cur.autoResumeOnRestart ?? true,
			thinkingWrap: settings.thinkingWrap ?? cur.thinkingWrap ?? false,
			toolAutoCollapse: settings.toolAutoCollapse ?? cur.toolAutoCollapse ?? true,
			devNoCache: settings.devNoCache ?? cur.devNoCache,
			autoReload: settings.autoReload ?? cur.autoReload,
			toolsWrap: settings.toolsWrap ?? cur.toolsWrap ?? true,
			mergeWorkCluster: settings.mergeWorkCluster ?? cur.mergeWorkCluster ?? true,
			billionContextEnabled: settings.billionContextEnabled ?? cur.billionContextEnabled ?? false,
			piElsewhereEnabled: settings.piElsewhereEnabled ?? cur.piElsewhereEnabled ?? false,
			agyNativeRollback: settings.agyNativeRollback ?? cur.agyNativeRollback ?? true,
			agySteerOnSend: settings.agySteerOnSend ?? cur.agySteerOnSend ?? true,
			agySteerDelaySec: normalizeAgySteerDelaySec(settings.agySteerDelaySec ?? cur.agySteerDelaySec),
			toolImagesEnabled: settings.toolImagesEnabled ?? cur.toolImagesEnabled ?? true,
			keepRecentMessages: normalizeKeepRecentMessages(
				settings.keepRecentMessages ?? cur.keepRecentMessages ?? DEFAULT_KEEP_RECENT_MESSAGES,
			),
			reversePagination: settings.reversePagination ?? cur.reversePagination ?? false,
			showForkedParentSessions: settings.showForkedParentSessions ?? cur.showForkedParentSessions ?? true,
			retainFinishedConversations: settings.retainFinishedConversations ?? cur.retainFinishedConversations ?? false,
			archivedSessions: Array.isArray(settings.archivedSessions)
				? [...new Set(settings.archivedSessions.filter((x) => typeof x === "string" && x.trim()))]
				: Array.isArray(cur.archivedSessions)
					? [...cur.archivedSessions]
					: [],
			hiddenEngines: Array.isArray(settings.hiddenEngines)
				? [...new Set(settings.hiddenEngines.filter((x) => typeof x === "string" && x.trim()))]
				: Array.isArray(cur.hiddenEngines)
					? [...cur.hiddenEngines]
					: [...DEFAULT_HIDDEN_ENGINES],
			defaultEngine: (() => {
				if ("defaultEngine" in settings) {
					const raw = settings.defaultEngine as unknown;
					if (raw === null || raw === "") {
						delete state.defaultEngine;
						return undefined;
					}
					const parsed = normalizeStoredEngineId(raw);
					if (parsed) {
						state.defaultEngine = parsed;
						return parsed;
					}
				}
				return normalizeStoredEngineId(cur.defaultEngine ?? state.defaultEngine);
			})(),
			openRecentSessionOnProjectSwitch:
				settings.openRecentSessionOnProjectSwitch ?? cur.openRecentSessionOnProjectSwitch ?? true,
			skillsFullText: normalizeSkillList(settings.skillsFullText ?? cur.skillsFullText),
			skillsCatalogMaxDesc: normalizeSkillsCatalogMaxDesc(
				settings.skillsCatalogMaxDesc ?? cur.skillsCatalogMaxDesc ?? DEFAULT_SKILLS_CATALOG_MAX_DESC,
			),
			skillsCatalogShowLocation:
				settings.skillsCatalogShowLocation !== undefined
					? Boolean(settings.skillsCatalogShowLocation)
					: (cur.skillsCatalogShowLocation ?? false),
			skillsCatalogBudget: normalizeSkillsCatalogBudget(
				settings.skillsCatalogBudget ?? cur.skillsCatalogBudget ?? DEFAULT_SKILLS_CATALOG_BUDGET,
			),
			skillsMaxFileBytes: normalizeSkillsMaxFileBytes(
				settings.skillsMaxFileBytes ?? cur.skillsMaxFileBytes ?? DEFAULT_SKILLS_MAX_FILE_BYTES,
			),
			skillsFullTextMaxBytes: normalizeSkillsFullTextMaxBytes(
				settings.skillsFullTextMaxBytes ?? cur.skillsFullTextMaxBytes ?? DEFAULT_SKILLS_FULL_TEXT_MAX_BYTES,
			),
			chatUploadMaxMb: normalizeUploadMaxMb(settings.chatUploadMaxMb ?? cur.chatUploadMaxMb, 20),
			workspaceUploadMaxMb: normalizeUploadMaxMb(
				settings.workspaceUploadMaxMb ?? cur.workspaceUploadMaxMb,
				WORKSPACE_UPLOAD_DEFAULT_MB,
				WORKSPACE_UPLOAD_MAX_MB,
			),
			folderUploadMaxMb: normalizeUploadMaxMb(settings.folderUploadMaxMb ?? cur.folderUploadMaxMb, 32),
			visionBridgeEnabled: settings.visionBridgeEnabled ?? cur.visionBridgeEnabled ?? true,
			visionBridgeModel:
				"visionBridgeModel" in settings ? (settings.visionBridgeModel ?? null) : (cur.visionBridgeModel ?? null),
			subagentDefaultModel:
				"subagentDefaultModel" in settings
					? (settings.subagentDefaultModel ?? null)
					: (cur.subagentDefaultModel ?? null),
			subagentMaxDepth: settings.subagentMaxDepth ?? cur.subagentMaxDepth ?? 0,
			subagentAutoWakeMaxTurns: normalizeSubagentAutoWakeMaxTurns(
				settings.subagentAutoWakeMaxTurns ?? cur.subagentAutoWakeMaxTurns,
			),
			steeringMode: normalizeQueueMode(settings.steeringMode ?? cur.steeringMode),
			followUpMode: normalizeQueueMode(settings.followUpMode ?? cur.followUpMode),
			retryMaxAttempts: normalizeRetryMaxAttempts(
				settings.retryMaxAttempts ?? cur.retryMaxAttempts ?? DEFAULT_RETRY_MAX_ATTEMPTS,
			),
			softCapTokens: normalizeSoftCapTokens(settings.softCapTokens ?? cur.softCapTokens ?? 0),
			softCapByModel: normalizeSoftCapByModel(settings.softCapByModel ?? cur.softCapByModel ?? {}),
			autoCompactionInstructions: normalizeAutoCompactionInstructions(
				settings.autoCompactionInstructions ?? cur.autoCompactionInstructions ?? "",
			),
			visionBridgePromptMode: settings.visionBridgePromptMode ?? cur.visionBridgePromptMode ?? "append",
			visionBridgePrompt: settings.visionBridgePrompt ?? cur.visionBridgePrompt ?? "",
			scmCommitMsgPromptMode: settings.scmCommitMsgPromptMode ?? cur.scmCommitMsgPromptMode ?? "append",
			scmCommitMsgPrompt: settings.scmCommitMsgPrompt ?? cur.scmCommitMsgPrompt ?? "",
			...mergeQuickAskSettings(cur, settings),
			...mergeBotDraftSettings(cur, settings),
			planModePromptMode: settings.planModePromptMode ?? cur.planModePromptMode ?? "append",
			planModePrompt: settings.planModePrompt ?? cur.planModePrompt ?? "",
			reviewPrompt: settings.reviewPrompt ?? cur.reviewPrompt ?? "",
			reviewDisabledSkills: settings.reviewDisabledSkills ?? cur.reviewDisabledSkills ?? [],
			disabledPlugins: settings.disabledPlugins ?? cur.disabledPlugins ?? [],
			uiLayout: normalizeUiLayout(settings.uiLayout ?? cur.uiLayout ?? DEFAULT_UI_LAYOUT),
			quickPhrases: settings.quickPhrases ?? cur.quickPhrases ?? [],
			quickPhrasesEnabled: settings.quickPhrasesEnabled ?? cur.quickPhrasesEnabled ?? true,
			minimalNewChat: settings.minimalNewChat ?? cur.minimalNewChat ?? false,
			preserveDraftAcrossConversations:
				settings.preserveDraftAcrossConversations ?? cur.preserveDraftAcrossConversations ?? true,
			defaultAgentPreset: settings.defaultAgentPreset ?? cur.defaultAgentPreset ?? "standard",
			defaultPermissionPreset:
				settings.defaultPermissionPreset ?? cur.defaultPermissionPreset ?? "workspace-write-never",
			claudePermissionMode: settings.claudePermissionMode ?? cur.claudePermissionMode,
		};
		state.settings = structuredClone(state.settings);
		this.save();
		this.settingsSnapshot = undefined;
		const committed = this.getSettingsSnapshot(_clientId);
		const change: SharedSettingsChange = Object.freeze({
			version: ++this.settingsVersion,
			clientId: _clientId,
			before,
			settings: committed,
		});
		// eslint-disable-next-line unicorn/no-useless-spread
		for (const listener of [...this.settingsListeners]) {
			try {
				const result = listener(change);
				if (result)
					void Promise.resolve(result).catch((error) => {
						console.error("[settings] subscriber failed:", error);
						stateLog.warn("settings_subscriber_failed", {
							error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
						});
					});
			} catch (error) {
				console.error("[settings] subscriber failed:", error);
				stateLog.warn("settings_subscriber_failed", {
					error: error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500),
				});
			}
		}
		return structuredClone(committed);
	}

	/** Named settings presets for a client (empty if never saved) — global shared. */
	getPresets(_clientId: string): SettingsPreset[] {
		return (this.load()[ClientStateStore.GLOBAL_SETTINGS_KEY]?.presets ?? []).map((p) => {
			const preset = { ...p };
			if (Object.hasOwn(p, "reviewPrompt")) preset.reviewPrompt = p.reviewPrompt ?? "";
			if (Object.hasOwn(p, "reviewDisabledSkills")) preset.reviewDisabledSkills = p.reviewDisabledSkills ?? [];
			if (Object.hasOwn(p, "steeringMode")) preset.steeringMode = normalizeQueueMode(p.steeringMode);
			if (Object.hasOwn(p, "followUpMode")) preset.followUpMode = normalizeQueueMode(p.followUpMode);
			if (Object.hasOwn(p, "retryMaxAttempts")) preset.retryMaxAttempts = normalizeRetryMaxAttempts(p.retryMaxAttempts);
			if (Object.hasOwn(p, "softCapTokens")) preset.softCapTokens = normalizeSoftCapTokens(p.softCapTokens);
			if (Object.hasOwn(p, "subagentAutoWakeMaxTurns")) {
				preset.subagentAutoWakeMaxTurns = normalizeSubagentAutoWakeMaxTurns(p.subagentAutoWakeMaxTurns);
			}
			if (Object.hasOwn(p, "softCapByModel")) preset.softCapByModel = normalizeSoftCapByModel(p.softCapByModel);
			if (Object.hasOwn(p, "autoCompactionInstructions"))
				preset.autoCompactionInstructions = normalizeAutoCompactionInstructions(p.autoCompactionInstructions);
			return preset;
		});
	}

	/** Persist the named settings presets — global shared config. */
	savePresets(_clientId: string, presets: SettingsPreset[]): void {
		const all = this.load();
		const state = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		state.presets = presets;
		this.save();
	}

	getProjectProviderKeys(clientId: string, cwd: string): Record<string, string> | undefined {
		return this.load()[clientId]?.projectProviderKeys?.[cwd];
	}

	getProjectProviderKey(clientId: string, cwd: string, provider: string): string | undefined {
		const all = this.load();
		const globalHit = all[ClientStateStore.GLOBAL_SETTINGS_KEY]?.projectProviderKeys?.[cwd]?.[provider];
		if (globalHit) return globalHit;
		const direct = all[clientId]?.projectProviderKeys?.[cwd]?.[provider];
		if (direct) return direct;
		for (const [id, state] of Object.entries(all)) {
			if (id === clientId || id === ClientStateStore.GLOBAL_SETTINGS_KEY) continue;
			const hit = state.projectProviderKeys?.[cwd]?.[provider];
			if (hit) return hit;
		}
		return undefined;
	}

	saveProjectProviderKey(clientId: string, cwd: string, provider: string, keyName: string): void {
		const all = this.load();
		const globalState = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		const gMap = (globalState.projectProviderKeys ??= {});
		(gMap[cwd] ??= {})[provider] = keyName;

		const state = (all[clientId] ??= { projects: [] });
		this.touchClient(all, clientId);
		const map = (state.projectProviderKeys ??= {});
		const inner = (map[cwd] ??= {});
		inner[provider] = keyName;
		this.save();
	}

	deleteProjectProviderKey(clientId: string, cwd: string, provider: string): void {
		const all = this.load();
		const gInner = all[ClientStateStore.GLOBAL_SETTINGS_KEY]?.projectProviderKeys?.[cwd];
		if (gInner && provider in gInner) {
			delete gInner[provider];
			if (Object.keys(gInner).length === 0) {
				delete all[ClientStateStore.GLOBAL_SETTINGS_KEY]!.projectProviderKeys![cwd];
			}
		}
		const inner = all[clientId]?.projectProviderKeys?.[cwd];
		if (!inner || !(provider in inner)) return;
		delete inner[provider];
		if (Object.keys(inner).length === 0) {
			delete all[clientId]!.projectProviderKeys![cwd];
		}
		this.save();
	}

	deleteProviderEverywhere(provider: string): number {
		const all = this.load();
		let removed = 0;
		for (const state of Object.values(all)) {
			const map = state.projectProviderKeys;
			if (!map) continue;
			for (const [cwd, inner] of Object.entries(map)) {
				if (inner && provider in inner) {
					delete inner[provider];
					removed++;
					if (Object.keys(inner).length === 0) delete map[cwd];
				}
			}
			if (map && Object.keys(map).length === 0) delete state.projectProviderKeys;
		}
		if (removed > 0) this.save();
		return removed;
	}

	repointDeletedKeyEverywhere(provider: string, deletedKeyName: string, newActive: string | null): number {
		const all = this.load();
		let touched = 0;
		for (const state of Object.values(all)) {
			const map = state.projectProviderKeys;
			if (!map) continue;
			for (const [cwd, inner] of Object.entries(map)) {
				if (inner?.[provider] !== deletedKeyName) continue;
				if (newActive) inner[provider] = newActive;
				else {
					delete inner[provider];
					if (Object.keys(inner).length === 0) delete map[cwd];
				}
				touched++;
			}
			if (map && Object.keys(map).length === 0) delete state.projectProviderKeys;
		}
		if (touched > 0) this.save();
		return touched;
	}

	getProjectModel(clientId: string, cwd: string, engine?: string): string | undefined {
		const all = this.load();
		const eng = engine?.trim();
		if (eng) {
			const globalEngHit = all[ClientStateStore.GLOBAL_SETTINGS_KEY]?.engineProjectModels?.[eng]?.[cwd];
			if (globalEngHit) return globalEngHit;
			const directEng = all[clientId]?.engineProjectModels?.[eng]?.[cwd];
			if (directEng) return directEng;

			const engCandidates: { model: string; lastUsed: number }[] = [];
			for (const [id, state] of Object.entries(all)) {
				if (id === clientId || id === ClientStateStore.GLOBAL_SETTINGS_KEY) continue;
				const m = state.engineProjectModels?.[eng]?.[cwd];
				if (m) {
					const p = state.projects?.find((proj) => proj.path === cwd);
					engCandidates.push({ model: m, lastUsed: p?.lastUsed ?? 0 });
				}
			}
			if (engCandidates.length > 0) {
				engCandidates.sort((a, b) => b.lastUsed - a.lastUsed);
				return engCandidates[0].model;
			}

			if (eng !== "pi") {
				return undefined;
			}
		}

		const globalHit = all[ClientStateStore.GLOBAL_SETTINGS_KEY]?.projectModels?.[cwd];
		if (globalHit) return globalHit;
		const direct = all[clientId]?.projectModels?.[cwd];
		if (direct) return direct;
		const candidates: { model: string; lastUsed: number }[] = [];
		for (const [id, state] of Object.entries(all)) {
			if (id === clientId || id === ClientStateStore.GLOBAL_SETTINGS_KEY) continue;
			const m = state.projectModels?.[cwd];
			if (m) {
				const p = state.projects?.find((proj) => proj.path === cwd);
				candidates.push({ model: m, lastUsed: p?.lastUsed ?? 0 });
			}
		}
		if (candidates.length > 0) {
			candidates.sort((a, b) => b.lastUsed - a.lastUsed);
			return candidates[0].model;
		}
		return undefined;
	}

	saveProjectModel(clientId: string, cwd: string, modelId: string, engine?: string): void {
		const all = this.load();
		const eng = engine?.trim();
		if (eng) {
			const globalState = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
			((globalState.engineProjectModels ??= {})[eng] ??= {})[cwd] = modelId;
			const state = (all[clientId] ??= { projects: [] });
			this.touchClient(all, clientId);
			((state.engineProjectModels ??= {})[eng] ??= {})[cwd] = modelId;
		}
		if (!eng || eng === "pi") {
			const globalState = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
			(globalState.projectModels ??= {})[cwd] = modelId;
			const state = (all[clientId] ??= { projects: [] });
			this.touchClient(all, clientId);
			(state.projectModels ??= {})[cwd] = modelId;
		}
		this.save();
	}

	deleteProjectModel(clientId: string, cwd: string, engine?: string): void {
		const all = this.load();
		const eng = engine?.trim();
		if (eng) {
			const gEng = all[ClientStateStore.GLOBAL_SETTINGS_KEY]?.engineProjectModels?.[eng];
			if (gEng && cwd in gEng) {
				delete gEng[cwd];
			}
			const cEng = all[clientId]?.engineProjectModels?.[eng];
			if (cEng && cwd in cEng) {
				delete cEng[cwd];
			}
		}
		if (!eng || eng === "pi") {
			const gMap = all[ClientStateStore.GLOBAL_SETTINGS_KEY]?.projectModels;
			if (gMap && cwd in gMap) {
				delete gMap[cwd];
				if (Object.keys(gMap).length === 0) delete all[ClientStateStore.GLOBAL_SETTINGS_KEY]!.projectModels;
			}
			const map = all[clientId]?.projectModels;
			if (map && cwd in map) {
				delete map[cwd];
				if (Object.keys(map).length === 0) delete all[clientId]!.projectModels;
			}
		}
		this.save();
	}

	getDefaultModel(engine?: string): string | undefined {
		const eng = engine?.trim();
		const globalSettings = this.load()[ClientStateStore.GLOBAL_SETTINGS_KEY];
		if (eng) {
			const engDef = globalSettings?.defaultModels?.[eng];
			if (engDef) return engDef;
			if (eng !== "pi") return undefined;
		}
		return globalSettings?.defaultModel;
	}

	saveDefaultModel(modelId: string, engine?: string): void {
		const all = this.load();
		const state = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		const eng = engine?.trim();
		if (eng) {
			(state.defaultModels ??= {})[eng] = modelId;
		}
		if (!eng || eng === "pi") {
			state.defaultModel = modelId;
		}
		this.save();
	}

	clearDefaultModel(): void {
		const all = this.load();
		const state = all[ClientStateStore.GLOBAL_SETTINGS_KEY];
		if (!state) return;
		delete state.defaultModel;
		delete state.defaultProviderKeys;
		this.save();
	}

	/** 读取全局按引擎记忆的「上次新建会话模型」（与历史会话/项目模型隔离） */
	getNewChatModel(engine?: string): string | undefined {
		const eng = engine?.trim() || "pi";
		const globalSettings = this.load()[ClientStateStore.GLOBAL_SETTINGS_KEY];
		return globalSettings?.newChatModels?.[eng];
	}

	/** 保存全局按引擎记忆的「上次新建会话模型」 */
	saveNewChatModel(modelId: string, engine?: string): void {
		const eng = engine?.trim() || "pi";
		const trimmed = modelId.trim();
		if (!trimmed) return;
		const all = this.load();
		const state = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		(state.newChatModels ??= {})[eng] = trimmed;
		this.save();
	}

	/** 读取全局按引擎记忆的「上次新建会话权限模式」（与历史会话隔离） */
	getNewChatPermissionMode(engine?: string): string | undefined {
		const eng = engine?.trim() || "pi";
		const globalSettings = this.load()[ClientStateStore.GLOBAL_SETTINGS_KEY];
		return globalSettings?.newChatPermissionModes?.[eng];
	}

	/** 保存全局按引擎记忆的「上次新建会话权限模式」 */
	saveNewChatPermissionMode(mode: string, engine?: string): void {
		const eng = engine?.trim() || "pi";
		const trimmed = mode.trim();
		if (!trimmed) return;
		const all = this.load();
		const state = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		(state.newChatPermissionModes ??= {})[eng] = trimmed;
		this.save();
	}

	getDefaultProviderKey(provider: string): string | undefined {
		return this.load()[ClientStateStore.GLOBAL_SETTINGS_KEY]?.defaultProviderKeys?.[provider];
	}

	saveDefaultProviderKey(provider: string, keyName: string): void {
		const all = this.load();
		const state = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		(state.defaultProviderKeys ??= {})[provider] = keyName;
		this.save();
	}

	getPinnedSessions(cwd: string): string[] {
		const normCwd = normalizePathKey(cwd);
		const map = this.load()[ClientStateStore.GLOBAL_SETTINGS_KEY]?.pinnedSessions;
		return map?.[normCwd] ?? [];
	}

	setSessionPinned(cwd: string, sessionPath: string, pinned: boolean): void {
		const normCwd = normalizePathKey(cwd);
		const normPath = normalizePathKey(sessionPath);
		const absPath = resolve(sessionPath);
		const all = this.load();
		const state = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		const map = (state.pinnedSessions ??= {});
		const list = map[normCwd] ?? [];
		const filtered = list.filter((p) => normalizePathKey(p) !== normPath);
		if (pinned) {
			filtered.push(absPath);
			map[normCwd] = filtered;
		} else {
			if (filtered.length > 0) {
				map[normCwd] = filtered;
			} else {
				delete map[normCwd];
			}
		}
		if (Object.keys(map).length === 0) {
			delete state.pinnedSessions;
		}
		this.save();
	}

	isSessionPinned(cwd: string, sessionPath: string): boolean {
		const list = this.getPinnedSessions(cwd);
		const norm = normalizePathKey(sessionPath);
		return list.some((p) => normalizePathKey(p) === norm);
	}

	cleanPinnedSession(sessionPath: string): void {
		const norm = normalizePathKey(sessionPath);
		const all = this.load();
		const map = all[ClientStateStore.GLOBAL_SETTINGS_KEY]?.pinnedSessions;
		if (!map) return;
		let changed = false;
		for (const [cwdKey, list] of Object.entries(map)) {
			const next = list.filter((p) => normalizePathKey(p) !== norm);
			if (next.length !== list.length) {
				changed = true;
				if (next.length > 0) {
					map[cwdKey] = next;
				} else {
					delete map[cwdKey];
				}
			}
		}
		if (changed) {
			if (Object.keys(map).length === 0) {
				delete all[ClientStateStore.GLOBAL_SETTINGS_KEY]!.pinnedSessions;
			}
			this.save();
		}
	}

	repointDeletedKeyInDefault(provider: string, deletedKeyName: string, newActive: string | null): void {
		const all = this.load();
		const map = all[ClientStateStore.GLOBAL_SETTINGS_KEY]?.defaultProviderKeys;
		if (!map || map[provider] !== deletedKeyName) return;
		if (newActive) map[provider] = newActive;
		else {
			delete map[provider];
			if (Object.keys(map).length === 0) delete all[ClientStateStore.GLOBAL_SETTINGS_KEY]!.defaultProviderKeys;
		}
		this.save();
	}

	getQuickPhrasesSeeded(): boolean {
		const meta = this.load()[ClientStateStore.GLOBAL_SETTINGS_KEY] as { quickPhrasesSeeded?: boolean } | undefined;
		return !!meta?.quickPhrasesSeeded;
	}

	markQuickPhrasesSeeded(): void {
		const all = this.load();
		const meta = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] }) as {
			projects: unknown[];
			quickPhrasesSeeded?: boolean;
		};
		if (meta.quickPhrasesSeeded) return;
		meta.quickPhrasesSeeded = true;
		this.save();
	}

	getMarkerSettings(_clientId: string): MarkerSettings {
		const s = this.load()[ClientStateStore.GLOBAL_SETTINGS_KEY]?.markers;
		return {
			disabledMarkers: s?.disabledMarkers ?? [...DEFAULT_DISABLED_MARKERS],
		};
	}

	/**
	 * 【一次性迁移】旧版独立的「启用标记工具（全局）」开关是否被关掉。
	 * `undefined` = 旧数据里没有这个字段。新语义「全关即全局关闭」由 MarkerService 从 disabledMarkers 派生。
	 *  sunset 计划：v0.123 移除该兼容分支（旧数据普及后，与「全关即全局关闭」长期并存会造成语义模糊）。
	 */
	getLegacyMarkersGlobalOff(): boolean | undefined {
		const markers = this.load()[ClientStateStore.GLOBAL_SETTINGS_KEY]?.markers as unknown as
			{ markersEnabled?: unknown } | undefined;
		return typeof markers?.markersEnabled === "boolean" ? !markers.markersEnabled : undefined;
	}

	saveMarkerSettings(_clientId: string, settings: Partial<MarkerSettings>): void {
		const all = this.load();
		const state = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		const cur = state.markers ?? { disabledMarkers: [...DEFAULT_DISABLED_MARKERS] };
		// 只落盘 per-marker 黑名单：整块覆盖会顺带清掉旧数据里已下线的 markersEnabled 字段
		state.markers = {
			disabledMarkers: settings.disabledMarkers ?? cur.disabledMarkers ?? [...DEFAULT_DISABLED_MARKERS],
		};
		this.save();
	}

	getClientEngine(clientId: string): EngineId | undefined {
		const eng = this.load()[clientId]?.engine;
		return isEngineId(eng) ? eng : undefined;
	}

	saveClientEngine(clientId: string, engine: EngineId): void {
		const all = this.load();
		const state = (all[clientId] ??= { projects: [] });
		state.engine = engine;
		this.touchClient(all, clientId);
		this.save();
	}

	getDefaultEngine(): EngineId | undefined {
		const eng = this.load()[ClientStateStore.GLOBAL_SETTINGS_KEY]?.defaultEngine;
		return isEngineId(eng) ? eng : undefined;
	}

	saveDefaultEngine(engine: EngineId): void {
		const all = this.load();
		const state = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		state.defaultEngine = engine;
		this.save();
	}

	saveSessionTitle(cwd: string, sessionKey: string, title: string): void {
		const all = this.load();
		const state = (all[ClientStateStore.GLOBAL_SETTINGS_KEY] ??= { projects: [] });
		const map = (state.sessionTitles ??= {});
		const normCwd = normalizePathKey(cwd);
		const normKey = normalizePathKey(sessionKey);
		const cwdMap = (map[normCwd] ??= {});
		cwdMap[normKey] = title.trim();
		this.save();
	}

	getSessionTitle(cwd: string, sessionKey: string): string | undefined {
		const all = this.load();
		const map = all[ClientStateStore.GLOBAL_SETTINGS_KEY]?.sessionTitles;
		if (!map) return undefined;
		const normCwd = normalizePathKey(cwd);
		const normKey = normalizePathKey(sessionKey);
		return map[normCwd]?.[normKey] || map[normCwd]?.[sessionKey];
	}

	deleteSessionTitle(cwd: string, sessionKey: string): void {
		const all = this.load();
		const map = all[ClientStateStore.GLOBAL_SETTINGS_KEY]?.sessionTitles;
		if (!map) return;
		const normCwd = normalizePathKey(cwd);
		const normKey = normalizePathKey(sessionKey);
		if (map[normCwd]) {
			delete map[normCwd][normKey];
			delete map[normCwd][sessionKey];
			if (Object.keys(map[normCwd]).length === 0) delete map[normCwd];
			if (Object.keys(map).length === 0) delete all[ClientStateStore.GLOBAL_SETTINGS_KEY]!.sessionTitles;
			this.save();
		}
	}

	/**
	 * 获取指定客户端在指定引擎下上次停留的工作目录与会话标识
	 */
	getEngineSession(clientId: string, engine: string): EngineSessionBookmark | undefined {
		const eng = engine?.trim();
		if (!clientId || !eng) return undefined;
		const entry = this.load()[clientId]?.engineSessions?.[eng];
		if (!entry) return undefined;
		return {
			...(entry.cwd ? { cwd: entry.cwd } : {}),
			...(entry.sessionRef ? { sessionRef: entry.sessionRef } : {}),
			...(typeof entry.updatedAt === "number" ? { updatedAt: entry.updatedAt } : {}),
		};
	}

	/**
	 * 保存指定客户端在指定引擎下当前的工作目录与会话标识（按引擎隔离，互不覆盖）。
	 * - 仅传 `cwd` 时只更新目录，保留已有 `sessionRef`；
	 * - 传 `sessionRef: null` 时显式清空该引擎的会话标识。
	 */
	saveEngineSession(clientId: string, engine: string, bookmark: { cwd?: string; sessionRef?: string | null }): void {
		const eng = engine?.trim();
		if (!clientId || !eng) return;
		const all = this.load();
		const state = (all[clientId] ??= { projects: [] });
		const map = (state.engineSessions ??= {});
		const prev = map[eng] ?? {};
		const next: EngineSessionBookmark = { ...prev, updatedAt: Date.now() };
		if (bookmark.cwd !== undefined) {
			const trimmedCwd = bookmark.cwd.trim();
			if (trimmedCwd) next.cwd = trimmedCwd;
		}
		if (bookmark.sessionRef === null) {
			delete next.sessionRef;
		} else if (bookmark.sessionRef !== undefined) {
			const trimmedRef = bookmark.sessionRef.trim();
			if (trimmedRef) next.sessionRef = trimmedRef;
		}
		map[eng] = next;
		this.touchClient(all, clientId);
		this.save();
	}
}
