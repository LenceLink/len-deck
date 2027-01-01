/**
 * 工具名与目录纯常量/纯函数（前后端共用单源）。
 * 仅允许放无副作用、无 Node 依赖的声明：前端静态首屏可直接打包，后端 server/tool-manager.ts 重导出保持既有入口不变。
 */
export const CANVAS_TOOL_NAME = "canvas";
export const TERMINAL_TOOL_NAME = "terminal";
export const TERMINAL_TOOL_NAMES = [TERMINAL_TOOL_NAME] as const;
export const LEGACY_TERMINAL_TOOL_NAMES = [
	"terminal_create",
	"terminal_list",
	"terminal_close",
	"terminal_input",
	"terminal_key",
	"terminal_read",
	"terminal_wait",
] as const;

export const CONVERSATION_TOOL_NAME = "conversation";
export const COMMUNICATE_TOOL_NAME = "communicate";

/** Tool names that fold into `conversation`: the pre-rename subagent_* family plus the retired `subagent` alias. */
export const LEGACY_SUBAGENT_TOOL_NAMES = [
	"subagent",
	"subagent_spawn",
	"subagent_get_result",
	"subagent_steer",
	"subagent_list",
	"subagent_stop",
	"subagent_wait_all",
	"subagent_templates",
	"subagent_handoff",
] as const;

export const DELEGATE_TASK_TOOL_NAME = "delegate_task";
export const ASK_USER_QUESTION_TOOL_NAME = "ask_user_question";

export const BROWSER_PAGE_TOOL_NAME = "browser_page";
export const BROWSER_SCRIPT_TOOL_NAME = "browser_script";
export const BROWSER_DESIGN_TOOL_NAME = "browser_design";
export const PHONE_TOOL_NAME = "phone";
export const PHONE_FILES_TOOL_NAME = "phone_files";
export const CONVERSATION_READ_TOOL_NAME = CONVERSATION_TOOL_NAME;
export const SKILL_TOOL_NAME = "skill";
export const SCHEDULE_TOOL_NAME = "schedule";
export const LEGACY_SCHEDULE_TOOL_NAMES = ["schedule_task", "schedule_list", "schedule_cancel"] as const;
export const EVAL_TOOL_NAME = "eval";
export const PRESENT_FILES_TOOL_NAME = "present_files";
export const CLAIM_FILES_TOOL_NAME = "claim_files";
export const PLAN_UPDATE_TOOL_NAME = "plan_update";
export const COMPACT_CONTEXT_TOOL_NAME = "compact_context";
export const PATCH_TOOL_NAME = "patch";
export const LSP_TOOL_NAME = "lsp";
export const MCP_MANAGE_TOOL_NAME = "mcp_manage";
export const SANDBOX_TOOL_NAME = "sandbox";
export const WORKTREE_TOOL_NAME = "worktree";
export const DEVICE_COLLAB_TOOL_NAME = "device_collab";
/** Bot 个人记忆（独立 memory 目录）。只对"有记忆目录的 Bot 执行"注册，不进普通设置目录。 */
export const BOT_MEMORY_TOOL_NAME = "memory";
/** 一句话创建 Bot：只写待确认草案，不直接建 Bot。 */
export const AGENT_BOT_TOOL_NAME = "agent_bot";
export const CODEMODE_TOOL_NAME = "codemode";
export const TOOL_SEARCH_TOOL_NAME = "tool_search";
export const LOAD_TOOLS_TOOL_NAME = "load_tools";
export const LAZY_CORE_TOOL_NAMES = ["bash", "read", "edit", "write"] as const;

/**
 * 工具名统一规则（架构单源）：内置 + 插件 + MCP + 未来工具共用。
 * 内置在 `ALL_KNOWN_SET` 里；插件/MCP/未来工具按此正则收，不写死名单，自动包含插件。
 * 与 `normalizeDisabledPluginTools`（client-state.ts）的 128/256 上限对齐。
 */
export const TOOL_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
export const TOOL_NAME_MAX_LENGTH = 128;
export const TOOL_LIST_MAX_ENTRIES = 256;

export function isValidToolName(name: string): boolean {
	if (!name || name.length > TOOL_NAME_MAX_LENGTH) return false;
	return TOOL_NAME_PATTERN.test(name);
}

/** 旧别名统一折叠（禁用列表与按需名单共用，免得旧存档丢项）。 */
export function foldLegacyToolName(name: string): string {
	if ((LEGACY_TERMINAL_TOOL_NAMES as readonly string[]).includes(name)) return TERMINAL_TOOL_NAME;
	if ((LEGACY_SUBAGENT_TOOL_NAMES as readonly string[]).includes(name)) return CONVERSATION_TOOL_NAME;
	if (name === "conversation_read") return CONVERSATION_TOOL_NAME;
	if ((LEGACY_SCHEDULE_TOOL_NAMES as readonly string[]).includes(name)) return SCHEDULE_TOOL_NAME;
	return name;
}

/** 永不延迟：核心 4 件套 + load_tools 本体。前端置灰与后端过滤共用此语义（前端见 LAZY_CORE 注）。 */
export function isNeverLazyTool(name: string): boolean {
	return name === LOAD_TOOLS_TOOL_NAME || (LAZY_CORE_TOOL_NAMES as readonly string[]).includes(name);
}

export type AgentToolGroup = "core" | "terminal" | "subagent" | "other";

export interface AgentToolEntry {
	name: string;
	group: AgentToolGroup;
	defaultOn: boolean;
	platform?: "win32" | "posix";
	allowAgentToggle?: boolean;
	dshVisible: boolean;
	descKey?: string;
	offHintKey?: string;
}

export const AGENT_TOOL_CATALOG: AgentToolEntry[] = [
	...TERMINAL_TOOL_NAMES.map((name): AgentToolEntry => ({
		name,
		group: "terminal",
		defaultOn: false,
		dshVisible: true,
	})),
	{
		name: CONVERSATION_TOOL_NAME,
		group: "subagent",
		defaultOn: true,
		dshVisible: false,
	},
	{
		name: COMMUNICATE_TOOL_NAME,
		group: "subagent",
		defaultOn: true,
		dshVisible: false,
		descKey: "communicateEnabledDesc",
		offHintKey: "communicateOffHint",
	},
	{
		name: DELEGATE_TASK_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "delegateTaskEnabledDesc",
		offHintKey: "delegateTaskOffHint",
	},
	{
		name: ASK_USER_QUESTION_TOOL_NAME,
		group: "other",
		defaultOn: true,
		dshVisible: true,
		descKey: "questionnaireEnabledDesc",
		offHintKey: "questionnaireOffHint",
	},
	{
		name: BROWSER_PAGE_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "browserPageEnabledDesc",
		offHintKey: "browserPageOffHint",
	},
	{
		name: BROWSER_SCRIPT_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "browserScriptEnabledDesc",
		offHintKey: "browserScriptOffHint",
	},
	{
		// 改浏览器自己的新标签页 / 主题。默认关：等于允许模型重写一个和内部页同权的本地页面。
		name: BROWSER_DESIGN_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "browserDesignEnabledDesc",
		offHintKey: "browserDesignOffHint",
	},
	{
		// 让智能体操作手机（无障碍服务）。默认关：等于把整台手机交给模型，必须用户显式打开。
		name: PHONE_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "phoneEnabledDesc",
		offHintKey: "phoneOffHint",
	},
	{
		// 让智能体读写用户通过 SAF 授权的手机目录。默认关：手机文件属于用户隐私。
		name: PHONE_FILES_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "phoneFilesEnabledDesc",
		offHintKey: "phoneFilesOffHint",
	},
	{
		name: CLAIM_FILES_TOOL_NAME,
		group: "other",
		defaultOn: true,
		dshVisible: false,
		descKey: "claimFilesEnabledDesc",
		offHintKey: "claimFilesOffHint",
	},
	{
		name: PLAN_UPDATE_TOOL_NAME,
		group: "other",
		defaultOn: true,
		dshVisible: true,
		descKey: "planUpdateEnabledDesc",
		offHintKey: "planUpdateOffHint",
	},
	{
		// 一句话创建智能体：默认常驻（轻量），但只会产出"待确认草案"，不能自建自授权。
		name: AGENT_BOT_TOOL_NAME,
		group: "other",
		defaultOn: true,
		dshVisible: false,
		descKey: "agentBotToolEnabledDesc",
		offHintKey: "agentBotToolOffHint",
	},
	{
		name: PATCH_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "patchToolEnabledDesc",
		offHintKey: "patchToolOffHint",
	},
	{
		name: LSP_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "lspToolEnabledDesc",
		offHintKey: "lspToolOffHint",
	},
	{
		name: PRESENT_FILES_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "presentFilesEnabledDesc",
		offHintKey: "presentFilesOffHint",
	},
	{
		name: SKILL_TOOL_NAME,
		group: "other",
		defaultOn: true,
		dshVisible: false,
		descKey: "skillEnabledDesc",
		offHintKey: "skillOffHint",
	},
	{
		name: EVAL_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "evalEnabledDesc",
		offHintKey: "evalOffHint",
	},
	{
		name: CODEMODE_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "codemodeEnabledDesc",
		offHintKey: "codemodeOffHint",
	},
	{
		name: TOOL_SEARCH_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "toolSearchEnabledDesc",
		offHintKey: "toolSearchOffHint",
	},
	{
		name: SCHEDULE_TOOL_NAME,
		group: "other",
		defaultOn: true,
		dshVisible: false,
		descKey: "scheduleTaskEnabledDesc",
		offHintKey: "scheduleTaskOffHint",
	},
	{
		name: COMPACT_CONTEXT_TOOL_NAME,
		group: "other",
		defaultOn: true,
		dshVisible: false,
		descKey: "compactContextEnabledDesc",
		offHintKey: "compactContextOffHint",
	},
	{
		name: MCP_MANAGE_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "mcpManageEnabledDesc",
		offHintKey: "mcpManageOffHint",
	},
	{
		name: SANDBOX_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "sandboxEnabledDesc",
		offHintKey: "sandboxOffHint",
	},
	{
		name: WORKTREE_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "toolsWorktreeDesc",
		offHintKey: "toolsWorktreeOffHint",
	},
	{
		name: CANVAS_TOOL_NAME,
		group: "other",
		defaultOn: false,
		dshVisible: false,
		descKey: "canvasToolEnabledDesc",
		offHintKey: "canvasToolOffHint",
	},
];

export const CORE_BUILTIN_TOOL_NAMES = ["bash", "read", "edit", "write", "powershell", "ls", "grep", "find"] as const;

export type CoreBuiltinToolName = (typeof CORE_BUILTIN_TOOL_NAMES)[number];

export interface CoreToolEntry {
	name: CoreBuiltinToolName;
	group: "core";
	defaultOn: boolean;
	platform?: "win32" | "posix";
	allowAgentToggle?: boolean;
	descKey: string;
}

export const CORE_TOOL_CATALOG: readonly CoreToolEntry[] = [
	{ name: "bash", group: "core", defaultOn: true, allowAgentToggle: false, descKey: "toolCoreBashDesc" },
	{ name: "read", group: "core", defaultOn: true, allowAgentToggle: false, descKey: "toolCoreReadDesc" },
	{ name: "edit", group: "core", defaultOn: true, allowAgentToggle: false, descKey: "toolCoreEditDesc" },
	{ name: "write", group: "core", defaultOn: true, allowAgentToggle: false, descKey: "toolCoreWriteDesc" },
	{
		name: "powershell",
		group: "core",
		defaultOn: false,
		allowAgentToggle: false,
		descKey: "toolCorePowershellDesc",
	},
	{ name: "ls", group: "core", defaultOn: false, allowAgentToggle: false, descKey: "toolCoreLsDesc" },
	{ name: "grep", group: "core", defaultOn: true, allowAgentToggle: false, descKey: "toolCoreGrepDesc" },
	{ name: "find", group: "core", defaultOn: true, allowAgentToggle: false, descKey: "toolCoreFindDesc" },
] as const;

export function filterToolsByPreset(tools: Iterable<string>, preset?: string): string[] {
	const all = Array.from(tools);
	if (!preset || preset === "standard") return all;
	if (preset === "ask") return [];
	if (preset === "minimal") {
		return all.filter((n) => n === "bash" || n === "read");
	}
	if (preset === "code") {
		const codeSet = new Set(["bash", "read", "edit", "write"]);
		return all.filter((n) => codeSet.has(n));
	}
	if (preset === "reader") {
		const writeTools = new Set([
			"write",
			"edit",
			"bash",
			"powershell",
			"terminal_create",
			"terminal_input",
			"terminal_close",
			"terminal_key",
			"codemode",
		]);
		return all.filter((n) => !writeTools.has(n));
	}
	return all;
}

export function presetShowsSkillCatalog(preset?: string): boolean {
	return filterToolsByPreset([SKILL_TOOL_NAME], preset).includes(SKILL_TOOL_NAME);
}

export const GROUP_BOT_TOOL_CATALOG: readonly AgentToolEntry[] = [
	{
		name: DEVICE_COLLAB_TOOL_NAME,
		group: "other",
		defaultOn: false,
		allowAgentToggle: false,
		dshVisible: false,
		descKey: "toolsDeviceCollabDesc",
		offHintKey: "toolsDeviceCollabOffHint",
	},
	{
		// 记忆是 Bot 私产：开关由 Bot 的工具白名单决定，不在用户 Web 设置里出现。
		name: BOT_MEMORY_TOOL_NAME,
		group: "other",
		defaultOn: false,
		allowAgentToggle: false,
		dshVisible: false,
	},
] as const;

export const ALL_AGENT_TOOL_ENTRIES: readonly AgentToolEntry[] = [
	...CORE_TOOL_CATALOG.map((c): AgentToolEntry => ({
		name: c.name,
		group: "core",
		defaultOn: c.defaultOn,
		platform: c.platform,
		allowAgentToggle: c.allowAgentToggle,
		dshVisible: false,
		descKey: c.descKey,
	})),
	...AGENT_TOOL_CATALOG,
	...GROUP_BOT_TOOL_CATALOG,
];

const ALL_KNOWN_TOOL_SET = new Set(ALL_AGENT_TOOL_ENTRIES.map((t) => t.name));

export const ALL_KNOWN_AGENT_TOOL_NAMES: readonly string[] = ALL_AGENT_TOOL_ENTRIES.map((t) => t.name);

export function defaultDisabledAgentTools(): string[] {
	return ALL_AGENT_TOOL_ENTRIES.filter((t) => !t.defaultOn).map((t) => t.name);
}

export function normalizeDisabledAgentTools(v: unknown): string[] {
	if (!Array.isArray(v)) return defaultDisabledAgentTools();
	const out: string[] = [];
	for (const x of v) {
		let name = x;
		if (typeof name === "string" && (LEGACY_TERMINAL_TOOL_NAMES as readonly string[]).includes(name)) {
			name = TERMINAL_TOOL_NAME;
		}
		if (typeof name === "string" && (LEGACY_SUBAGENT_TOOL_NAMES as readonly string[]).includes(name)) {
			name = CONVERSATION_TOOL_NAME;
		}
		if (name === "conversation_read") name = CONVERSATION_TOOL_NAME;
		if (typeof name === "string" && (LEGACY_SCHEDULE_TOOL_NAMES as readonly string[]).includes(name)) {
			name = SCHEDULE_TOOL_NAME;
		}
		if (typeof name === "string" && ALL_KNOWN_TOOL_SET.has(name) && !out.includes(name)) {
			out.push(name);
		}
	}
	return out;
}

export function resolveEnabledAgentTools(disabled: readonly string[]): string[] {
	const disabledSet = new Set(normalizeDisabledAgentTools(disabled));
	return ALL_KNOWN_AGENT_TOOL_NAMES.filter((name) => !disabledSet.has(name));
}

export function resolveDisabledAgentToolsFromEnabled(enabled: readonly string[]): string[] {
	const enabledSet = new Set(enabled);
	if (LEGACY_TERMINAL_TOOL_NAMES.every((name) => enabledSet.has(name))) enabledSet.add(TERMINAL_TOOL_NAME);
	return ALL_KNOWN_AGENT_TOOL_NAMES.filter((name) => !enabledSet.has(name));
}
