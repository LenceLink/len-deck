/**
 * 懒加载工具宿主域（S1）：把 `ClientSession` 的按需工具加载、目录生成、门控名单与
 * 画布工具预热逻辑抽成与引擎无关的 Host 函数。
 *
 * 约束：
 * - 不 import 任何引擎实现（`tests/unit/arch-boundaries.test.ts` 的域间约束）；
 * - 引擎侧保留同名薄委托方法，假体（`tests/helpers/fake-session.ts`）与调用方零改动；
 * - 所有跨方法调用都走 `host.xxx()`，保留原型覆盖/测试替身语义。
 */
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { firstSentence } from "../agent-formatters.js";
import type { ClientSettings } from "../client-state.js";
import type { Conversation } from "../contracts/agent-contracts.js";
import { DELEGATE_MODE_BLOCKED_TOOL_NAMES } from "../delegate-mode.js";
import { pick, type ServerLang } from "../i18n.js";
import type { LoadableToolInfo, LoadToolsHost } from "../load-tools-tool.js";
import { PLAN_MODE_BLOCKED_TOOL_NAMES } from "../plan-mode.js";
import type { ServerMessage } from "../protocol.js";
import { SUBAGENT_WRITE_TOOL_NAMES, subagentAllowedToolVisible } from "../subagent-security-gate.js";
import {
	CANVAS_TOOL_NAME,
	LAZY_CORE_TOOL_NAMES,
	LOAD_TOOLS_TOOL_NAME,
	effectiveDisabledAgentTools,
	filterToolsByPreset,
	isNeverLazyTool,
	normalizeLazyOnDemandList,
	partitionLazyTools,
} from "../tool-manager.js";
import { effectiveToolPrompt, toolPromptOverrideOf } from "../tool-prompt-overrides.js";
import { formatCompactSignature } from "../tool-signature.js";

export interface LazyToolCatalog {
	names: string[];
	snippets: Record<string, string>;
	infos: LoadableToolInfo[];
}

export interface PromptToolCatalog {
	names: string[];
	snippets: Record<string, string>;
	signatures: Record<string, string>;
}

export interface LazyPartitionResult {
	all: string[];
	allowed: string[];
	onDemand: Set<string>;
	loaded: Set<string>;
	resident: string[];
	pending: string[];
	loadedLazy: string[];
}

export interface LoadLazyToolsResult {
	loaded: LoadableToolInfo[];
	rejected: { name: string; reason: string }[];
}

/** 懒加载工具宿主的最小依赖面（由引擎侧 `ClientSession` 注入）。 */
export interface LazyToolsHost {
	settingsSvc: { readonly current: ClientSettings };
	readonly lazyLoadedBySession: WeakMap<object, Set<string>>;
	readonly convs: Map<string, Conversation>;
	sessionStatsCache: unknown;
	cachedBaseTokens: unknown;
	peekActive(): Conversation | undefined;
	getLang(): ServerLang;
	emit(msg: ServerMessage): void;
	flushSnapshot(): void;
	applyToolGating(session: AgentSession, preset?: string): void;
	lazyLoadingOn(): boolean;
	lazyEffectiveOn(): boolean;
	sessionHasTranscript(session: AgentSession): boolean;
	lazyOnDemandSet(): Set<string>;
	lazyLoadedFor(session: AgentSession, seedFromActive: boolean): Set<string>;
	lazyToolCatalog(session: AgentSession | undefined, conv: Conversation | undefined): LazyToolCatalog;
	promptToolCatalog(session: AgentSession | undefined, conv: Conversation | undefined): PromptToolCatalog;
	disabledToolSet(session: AgentSession, conv: Conversation | undefined, all: readonly string[]): Set<string>;
	allowedToolNames(session: AgentSession, conv: Conversation | undefined): string[];
	lazyPartition(session: AgentSession, conv: Conversation | undefined): LazyPartitionResult;
	toolSnippetOf(def: ToolDefinition | undefined): string;
	lazyBaselineNames(session: AgentSession): string[];
	lazyResidentNames(session: AgentSession, conv: Conversation | undefined): string[];
	loadToolsHost(ownerId: string | undefined): LoadToolsHost;
	sessionOfOwner(ownerId: string | undefined): AgentSession | undefined;
	convOfOwner(ownerId: string | undefined): Conversation | undefined;
	loadLazyTools(
		session: AgentSession | undefined,
		conv: Conversation | undefined,
		names: string[],
	): LoadLazyToolsResult;
	prepareCanvasReference(session: AgentSession, conv: Conversation): void;
	autoActivateToolIfLoadable(session: AgentSession, conv: Conversation, name: string): void;
}

export function lazyLoadingOnHost(host: LazyToolsHost): boolean {
	return host.settingsSvc?.current.toolLazyLoading === true;
}

/** 按需加载实际生效？开关开 + 名单非空。名单为空 = 无工具可加载，等同关闭（不挂 load_tools、不出目录段）。 */
export function lazyEffectiveOnHost(host: LazyToolsHost): boolean {
	return host.lazyLoadingOn() && host.lazyOnDemandSet().size > 0;
}

export function sessionHasTranscriptHost(host: LazyToolsHost, session: AgentSession): boolean {
	try {
		return (session.state?.messages?.length ?? 0) > 0;
	} catch {
		return false;
	}
}

export function lazyOnDemandSetHost(host: LazyToolsHost): Set<string> {
	try {
		return new Set(normalizeLazyOnDemandList(host.settingsSvc.current.toolOnDemandTools));
	} catch {
		return new Set();
	}
}

export function lazyLoadedForHost(host: LazyToolsHost, session: AgentSession, seedFromActive: boolean): Set<string> {
	const existing = host.lazyLoadedBySession.get(session);
	if (existing) return existing;
	const seed: string[] = [];
	if (seedFromActive) {
		const onDemand = host.lazyOnDemandSet();
		try {
			for (const n of session.getActiveToolNames()) {
				if (isNeverLazyTool(n)) continue;
				// 名单制：只记住名单里的已加载，名单外常驻无需记忆。
				if (onDemand.size > 0 && !onDemand.has(n)) continue;
				seed.push(n);
			}
		} catch {}
	}
	const set = new Set(seed);
	host.lazyLoadedBySession.set(session, set);
	return set;
}

export function lazyToolCatalogHost(
	host: LazyToolsHost,
	session: AgentSession | undefined,
	conv: Conversation | undefined,
): LazyToolCatalog {
	const empty = { names: [] as string[], snippets: {} as Record<string, string>, infos: [] as LoadableToolInfo[] };
	if (!session || !host.lazyLoadingOn()) return empty;
	try {
		const { pending } = host.lazyPartition(session, conv);
		if (pending.length === 0) return empty;
		const active = new Set(session.getActiveToolNames());
		const names: string[] = [];
		const snippets: Record<string, string> = {};
		const infos: LoadableToolInfo[] = [];
		for (const name of pending) {
			if (active.has(name) || isNeverLazyTool(name)) continue;
			const def = session.getToolDefinition(name);
			const snippet = host.toolSnippetOf(def);
			if (snippet) snippets[name] = snippet;
			names.push(name);
			infos.push({ name, summary: snippet, description: def?.description, guidelines: def?.promptGuidelines });
		}
		return { names, snippets, infos };
	} catch {
		return empty;
	}
}

export function promptToolCatalogHost(
	host: LazyToolsHost,
	session: AgentSession | undefined,
	conv: Conversation | undefined,
): PromptToolCatalog {
	const empty = {
		names: [] as string[],
		snippets: {} as Record<string, string>,
		signatures: {} as Record<string, string>,
	};
	if (!session || !host.lazyLoadingOn()) return empty;
	try {
		const mcpDeferred = new Set(
			(session.getAllTools?.() ?? [])
				.filter(
					(t) =>
						typeof t?.namespace?.name === "string" &&
						t.namespace.name.startsWith("mcp__") &&
						(t.exposure ?? "codemode") === "deferred",
				)
				.map((t) => t.name),
		);
		const { pending, loadedLazy } = host.lazyPartition(session, conv);
		if (pending.length === 0 && loadedLazy.length === 0) {
			// 名单为空：没有可加载的工具，目录段整段不输出（常驻工具的 schema 已全量下发）。
			return empty;
		}
		// 目录 = 按需名单（不过滤已加载，保证加载前后 system 逐字节相同）；核心/常驻不重复列。
		const stableSet = new Set([...pending, ...loadedLazy]);
		const names = host
			.allowedToolNames(session, conv)
			.filter((n) => n !== LOAD_TOOLS_TOOL_NAME && !mcpDeferred.has(n) && stableSet.has(n));
		const snippets: Record<string, string> = {};
		const signatures: Record<string, string> = {};
		for (const name of names) {
			const def = session.getToolDefinition(name);
			const snippet = host.toolSnippetOf(def);
			if (snippet) snippets[name] = snippet;
			if (def?.parameters) {
				const sig = formatCompactSignature(def.parameters);
				if (sig) signatures[name] = sig;
			}
		}
		return { names, snippets, signatures };
	} catch {
		return empty;
	}
}

/** 禁用集单源：内置禁用 + 计划/委派/子代理闸门。插件硬禁用在注册层过滤，不在此处。 */
export function disabledToolSetHost(
	host: LazyToolsHost,
	session: AgentSession,
	conv: Conversation | undefined,
	all: readonly string[],
): Set<string> {
	const disabled = new Set(effectiveDisabledAgentTools(host.settingsSvc.current));
	if (conv?.planMode === true) for (const n of PLAN_MODE_BLOCKED_TOOL_NAMES) disabled.add(n);
	if (conv?.delegateMode === true) for (const n of DELEGATE_MODE_BLOCKED_TOOL_NAMES) disabled.add(n);
	if (conv?.subagentAllowedTools && conv.subagentAllowedTools.size > 0) {
		for (const t of all) {
			if (!subagentAllowedToolVisible(conv.subagentAllowedTools, t)) disabled.add(t);
		}
	}
	if (conv?.subagentSecurityMode === "readonly" || conv?.subagentSecurityMode === "verify") {
		for (const toolName of SUBAGENT_WRITE_TOOL_NAMES) {
			disabled.add(toolName);
		}
	}
	return disabled;
}

export function allowedToolNamesHost(
	host: LazyToolsHost,
	session: AgentSession,
	conv: Conversation | undefined,
): string[] {
	const all = session.getAllTools().map((t) => t.name);
	const preset = conv?.agentPreset ?? host.settingsSvc.current.defaultAgentPreset ?? "standard";
	const allowed = new Set(filterToolsByPreset(all, preset));
	const disabled = host.disabledToolSet(session, conv, all);
	return all.filter((n) => allowed.has(n) && !disabled.has(n));
}

/** 延迟上下文单源：allowed + onDemand + loaded 一次算出 resident/pending，供目录/门控/加载共用。 */
export function lazyPartitionHost(
	host: LazyToolsHost,
	session: AgentSession,
	conv: Conversation | undefined,
): LazyPartitionResult {
	const all = session.getAllTools().map((t) => t.name);
	const allowed = host.allowedToolNames(session, conv);
	const onDemand = host.lazyOnDemandSet();
	const loaded = host.lazyLoadedFor(session, host.sessionHasTranscript(session));
	const part = partitionLazyTools({ all, allowed, onDemand, loaded });
	return { all, allowed, onDemand, loaded, ...part };
}

export function toolSnippetOfHost(host: LazyToolsHost, def: ToolDefinition | undefined): string {
	if (!def) return "";
	const eff = effectiveToolPrompt(
		def,
		toolPromptOverrideOf(host.settingsSvc.current.toolPromptOverrides, def.name as string),
	);
	return (eff.promptSnippet ?? "").trim() || firstSentence(eff.description);
}

export function lazyBaselineNamesHost(host: LazyToolsHost, session: AgentSession): string[] {
	let all: string[] = [];
	try {
		all = session.getAllTools().map((t) => t.name);
	} catch {
		return [];
	}
	const base = new Set<string>([...LAZY_CORE_TOOL_NAMES, LOAD_TOOLS_TOOL_NAME]);
	return all.filter((n) => base.has(n));
}

export function lazyResidentNamesHost(
	host: LazyToolsHost,
	session: AgentSession,
	conv: Conversation | undefined,
): string[] {
	try {
		// 单源划分：常驻 = 允许 - 可延迟名单（含插件），与门控/目录同一口径。
		return host.lazyPartition(session, conv).resident;
	} catch {
		return host.lazyBaselineNames(session);
	}
}

export function createLoadToolsHost(host: LazyToolsHost, ownerId: string | undefined): LoadToolsHost {
	return {
		listLoadable: () => host.lazyToolCatalog(host.sessionOfOwner(ownerId), host.convOfOwner(ownerId)).infos,
		listLoaded: () => {
			const session = host.sessionOfOwner(ownerId);
			if (!session) return [];
			try {
				return session.getActiveToolNames();
			} catch {
				return [];
			}
		},
		load: (names) => host.loadLazyTools(host.sessionOfOwner(ownerId), host.convOfOwner(ownerId), names),
	};
}

export function sessionOfOwnerHost(host: LazyToolsHost, ownerId: string | undefined): AgentSession | undefined {
	try {
		return (ownerId ? host.convs.get(ownerId)?.session : undefined) ?? host.peekActive()?.session;
	} catch {
		return undefined;
	}
}

export function convOfOwnerHost(host: LazyToolsHost, ownerId: string | undefined): Conversation | undefined {
	try {
		return (ownerId ? host.convs.get(ownerId) : undefined) ?? host.peekActive();
	} catch {
		return undefined;
	}
}

export function loadLazyToolsHost(
	host: LazyToolsHost,
	session: AgentSession | undefined,
	conv: Conversation | undefined,
	names: string[],
): LoadLazyToolsResult {
	const lang = host.getLang();
	const loaded: LoadableToolInfo[] = [];
	const rejected: { name: string; reason: string }[] = [];
	if (!session) {
		return {
			loaded,
			rejected: names.map((name) => ({
				name,
				reason: pick(lang, "会话未就绪", "session not ready", "loadtools.notready"),
			})),
		};
	}
	let all: string[] = [];
	try {
		all = session.getAllTools().map((t) => t.name);
	} catch {
		return {
			loaded,
			rejected: names.map((name) => ({
				name,
				reason: pick(lang, "会话未就绪", "session not ready", "loadtools.notready"),
			})),
		};
	}
	const known = new Set(all);
	// 与 allowedToolNames 同一口径：预设 + 禁用集单源，避免两处手写分歧。
	// 插件硬禁用在注册层已过滤（不在 known 里），此处按未知处理，提示模型看目录。
	const preset = conv?.agentPreset ?? host.settingsSvc.current.defaultAgentPreset ?? "standard";
	const presetAllowed = new Set(filterToolsByPreset(all, preset));
	const disabled = host.disabledToolSet(session, conv, all);
	const allowed = new Set(all.filter((n) => presetAllowed.has(n) && !disabled.has(n)));
	const set = host.lazyLoadedFor(session, host.sessionHasTranscript(session));
	let activeNow = new Set<string>();
	try {
		activeNow = new Set(session.getActiveToolNames());
	} catch {}
	let changed = false;
	for (const name of names) {
		if (!known.has(name)) {
			rejected.push({
				name,
				reason: pick(
					lang,
					"未知工具名（看目录里的名字）",
					"unknown tool name (use a catalog name)",
					"loadtools.unknown",
				),
			});
			continue;
		}
		if (isNeverLazyTool(name)) {
			rejected.push({
				name,
				reason: pick(lang, "常驻核心工具，无需加载", "always available without loading", "loadtools.always"),
			});
			continue;
		}
		if (set.has(name) && activeNow.has(name)) {
			rejected.push({ name, reason: pick(lang, "已经加载过了", "already loaded", "loadtools.already") });
			continue;
		}
		// 名单制：不在名单里的常驻可用，无需加载。
		if (!host.lazyOnDemandSet().has(name)) {
			rejected.push({
				name,
				reason: pick(
					lang,
					"常驻工具，无需加载（不在按需名单里，直接调用即可）",
					"always available without loading (not in the on-demand list, call it directly)",
					"loadtools.always",
				),
			});
			continue;
		}
		if (disabled.has(name)) {
			rejected.push({
				name,
				reason: pick(
					lang,
					"已被关闭，或在当前模式下被拦截",
					"disabled, or blocked in the current mode",
					"loadtools.disabled",
				),
			});
			continue;
		}
		if (!allowed.has(name)) {
			rejected.push({
				name,
				reason: pick(lang, "当前预设不允许使用它", "not allowed by the current preset", "loadtools.preset"),
			});
			continue;
		}
		set.add(name);
		changed = true;
		const def = session.getToolDefinition(name);
		loaded.push({
			name,
			summary: def?.promptSnippet,
			description: def?.description,
			guidelines: Array.isArray(def?.promptGuidelines) ? def.promptGuidelines : undefined,
		});
	}
	if (changed) {
		host.applyToolGating(session, conv?.agentPreset);
		host.sessionStatsCache = null;
		host.cachedBaseTokens = null;
		host.flushSnapshot();
	}
	return { loaded, rejected };
}

export function prepareCanvasReferenceHost(host: LazyToolsHost, session: AgentSession, conv: Conversation): void {
	if (host.lazyLoadingOn()) host.loadLazyTools(session, conv, [CANVAS_TOOL_NAME]);
	if (!session.getActiveToolNames().includes(CANVAS_TOOL_NAME)) {
		host.emit({
			type: "notice",
			level: "warning",
			text: "当前会话无法调用画布工具，请检查工具开关、预设与执行权限。",
			textEn: "Canvas is unavailable in this conversation. Check tool settings, preset, and execution permissions.",
		});
	}
}

export function autoActivateToolIfLoadableHost(
	host: LazyToolsHost,
	session: AgentSession,
	conv: Conversation,
	name: string,
): void {
	if (!host.lazyLoadingOn() || !name || isNeverLazyTool(name)) {
		return;
	}
	// 名单制：只有名单里的才会被 JIT 激活，名单外常驻本就可用。
	if (!host.lazyOnDemandSet().has(name)) return;
	const loaded = host.lazyLoadedFor(session, host.sessionHasTranscript(session));
	if (loaded.has(name)) return;
	const allowed = new Set(host.allowedToolNames(session, conv));
	if (!allowed.has(name)) return;
	loaded.add(name);
	host.applyToolGating(session, conv.agentPreset);
	host.sessionStatsCache = null;
	host.cachedBaseTokens = null;
	host.flushSnapshot();
}
