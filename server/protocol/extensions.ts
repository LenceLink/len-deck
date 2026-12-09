/** 扩展协议域：技能/扩展清单、子代理模板、MCP、标记与随手问。 */

export type SubagentSecurityMode = "normal" | "readonly" | "verify";

export type SkillEngineId = "pi" | "agy";

export type UiSkillScope = "project" | "global" | "builtin" | "package";

export interface UiSkillInfo {
	name: string;
	description: string;
	enabled: boolean;
	engine?: SkillEngineId;
	scope?: UiSkillScope;
	source?: string;
	filePath?: string;
	removable?: boolean;
}

export type AgyRuleTrigger = "always_on" | "model_decision" | "glob" | "manual";

export type RuleEngineId = "pi" | "agy";

export type EngineRuleScope = "global" | "project" | "primary";

export interface UiEngineRuleInfo {
	name: string;
	fileName: string;
	scope: "global" | "project";
	filePath: string;
	resolvedPath?: string;
	trigger: AgyRuleTrigger;
	description: string;
	globs?: string;
	size: number;
	pinned?: boolean;
}

export interface UiEngineRulesState {
	engine: RuleEngineId;
	globalDir: string;
	projectDir: string;
	primaryFile: {
		name: string;
		path: string;
		resolvedPath?: string;
		exists: boolean;
		size: number;
	};
	rules: UiEngineRuleInfo[];
}

export interface UiExtensionInfo {
	id: string;
	name: string;
	path: string;
	enabled: boolean;
}

/** #885 T1：扩展统一清单条目（三类来源统一 shape，只读）。 */

export type UiExtensionInventorySource = "cli" | "webui" | "external";

/** #885 健康探测：仅读聚合，不建新连接。online=运行中，offline=离线，error=异常，stopped=已停用，unknown=未知。 */

export type UiExtensionInventoryHealth = "online" | "offline" | "error" | "stopped" | "unknown";

export interface UiExtensionInventoryEntry {
	name: string;
	source: UiExtensionInventorySource;
	enabled: boolean;
	version?: string;
	description?: string;
	error?: string;
	/** cli 内置隐藏扩展不可单独启停时为 false，前端置灰（T3，绝不静默跳过）。 */
	switchable?: boolean;
	/** #885 健康状态：external 由 listMcpServers status/error/enabled 只读映射；cli/webui 缺席为 undefined。 */
	health?: UiExtensionInventoryHealth;
	/** #885 MCP 工具数（listMcpServers tools.length 只读透出）。 */
	toolCount?: number;
}

export interface UiSubagentTemplate {
	name: string;
	description: string;
	descriptionEn?: string;
	promptMode: "append" | "replace";
	systemPrompt: string;
	systemPromptEn?: string;
	enabledSkills: string[];
	enabledExtensions: string[];
	model: string;
	thinkingLevel: string;
	enabled: boolean;
	/**
	 * 权限模式。设置快照下发的**永远是生效值**（服务端已按模板名算过启发式），
	 * 页面保存时原样回传 → 从此该模板显式固定，不再受名称关键字推断影响。
	 */
	securityMode?: SubagentSecurityMode;
}

export interface UiVisionBridgeModel {
	provider: string;
	id: string;
	label: string;
}

export type McpScope = "global" | "project";

export type McpEngineId = "pi" | "agy";

/**
 * MCP 工具暴露方式，与 pi 的 `McpExposure` 同口径：
 * `direct` 内联声明进上下文，`codemode` / `deferred` 不内联（分别走 codemode / tool_search），`hidden` 不可达。
 * 定义在这里保持 `server/protocol.ts` 不依赖 node 类型（前端也直接消费它）。
 */

export type McpExposure = "codemode" | "deferred" | "direct" | "hidden";

export interface UiMcpToolInfo {
	name: string;
	description?: string;
}

export interface UiMcpServer {
	name: string;
	scope: McpScope;
	/** 所属引擎；缺省视为 `"pi"`，用于多引擎统一管理 */
	engine?: McpEngineId;
	command?: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	url?: string;
	headers?: Record<string, string>;
	type?: "stdio" | "http" | "streamable-http";
	timeout?: number;
	protocolVersion?: string;
	enabled?: boolean;
	description?: string;
	/**
	 * 服务器默认的工具暴露方式。`undefined` = 请求里没带（保存时保留文件里的原值），
	 * `null` = 明确回到缺省（保存时删掉该字段，即 pi 的 `codemode`）。
	 */
	exposure?: McpExposure | null;
	/** 单个工具的暴露方式；`null` 同上表示删掉该字段。 */
	toolExposure?: Record<string, McpExposure> | null;
	status?: "running" | "stopped" | "error";
	overriddenBy?: McpScope;
	usingPreviousConfig?: boolean;
	error?: string;
	tools?: UiMcpToolInfo[];
}

export interface RemoteMcpServer {
	id: string;
	name: string;
	displayName?: string;
	description: string;
	homepage?: string;
	package?: string;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	transport: "stdio" | "http";
	source: string;
	downloads?: number;
	verified?: boolean;
	iconUrl?: string;
}

export interface RemoteSkillSummary {
	id: string;
	name: string;
	description: string;
	repo: string;
	url?: string;
}

export interface UiMarkerInfo {
	name: string;
	enabled: boolean;
	guidance: string[];
	label?: string;
	pluginId?: string;
}

export interface UiToolPromptOverride {
	description?: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
}

export interface QuickAskAttachment {
	id: string;
	kind: "file" | "directory" | "conversation";
	name: string;
	content: string;
	path?: string;
	image?: { data: string; mimeType: string };
}

export interface QuickAskMessage {
	role: "user" | "assistant";
	content: string;
	attachments?: QuickAskAttachment[];
}

export type QuickAskTranslateTarget =
	"auto" | "zh-CN" | "zh-TW" | "en" | "ja" | "ko" | "de" | "fr" | "es" | "ru" | "pt" | "it" | "tr";

export type QuickAskTranslateStyle = "natural" | "literal" | "technical";

export type QuickAskContextSource =
	| { kind: "file" | "directory"; path: string; cwd?: string }
	| { kind: "conversation"; conversationId?: string; sessionFile?: string; owner?: string }
	| { kind: "upload"; name: string; data: string; mimeType?: string };

export interface QuickAskContextRequest {
	source: QuickAskContextSource;
	scope?: "recent" | "full" | "listing" | "content";
	clientId?: string;
}

export type QuickAskStreamEvent =
	| { type: "start"; model: string }
	| { type: "delta"; text: string }
	| { type: "done"; text: string; model: string }
	| { type: "error"; error: string };
