import type { ReactNode } from "react";
import {
	FiAnchor,
	FiArchive,
	FiBookOpen,
	FiBox,
	FiCheckSquare,
	FiClock,
	FiCode,
	FiCompass,
	FiDatabase,
	FiEdit2,
	FiEdit3,
	FiFilePlus,
	FiFileText,
	FiFolder,
	FiGitBranch,
	FiGlobe,
	FiHelpCircle,
	FiImage,
	FiLayers,
	FiLock,
	FiMail,
	FiMessageSquare,
	FiPackage,
	FiSearch,
	FiServer,
	FiTerminal,
	FiTool,
	FiUsers,
	FiZap,
} from "react-icons/fi";
import { resolveToolSemanticKind } from "./tool-args";

/** 工具卡片的色调类别，对应 styles.css 的 `.tc-tone-*`。 */
export type ToolVisualTone = "exec" | "read" | "edit" | "search" | "code" | "agent" | "ui" | "default";

export interface ToolVisual {
	icon: ReactNode;
	tone: ToolVisualTone;
}

/**
 * 名称归一化：小写并去掉下划线/连字符。
 * 各引擎对同一工具的上报格式不统一（Bash/bash、run_command/runCommand），
 * 统一到同一键后再查表，避免大小写或分隔符差异落到默认图标。
 */
function normalizeToolName(name: string): string {
	return name.toLowerCase().replace(/[_-]/g, "");
}

/** 规范名 → 图标/色调。规范名只用于内部查表，不直接暴露给业务代码。 */
const CANONICAL_VISUALS: Record<string, ToolVisual> = {
	bash: { icon: <FiTerminal />, tone: "exec" },
	sftp: { icon: <FiServer />, tone: "exec" },
	read: { icon: <FiFileText />, tone: "read" },
	ls: { icon: <FiFolder />, tone: "read" },
	conversation_read: { icon: <FiMessageSquare />, tone: "read" },
	obs_recall: { icon: <FiDatabase />, tone: "read" },
	write: { icon: <FiEdit3 />, tone: "edit" },
	edit: { icon: <FiEdit2 />, tone: "edit" },
	patch: { icon: <FiFilePlus />, tone: "edit" },
	claim_files: { icon: <FiLock />, tone: "edit" },
	grep: { icon: <FiSearch />, tone: "search" },
	find: { icon: <FiCompass />, tone: "search" },
	tool_search: { icon: <FiSearch />, tone: "search" },
	load_tools: { icon: <FiPackage />, tone: "search" },
	search_web: { icon: <FiGlobe />, tone: "search" },
	codemode: { icon: <FiZap />, tone: "code" },
	eval: { icon: <FiCode />, tone: "code" },
	lsp: { icon: <FiCode />, tone: "code" },
	skill: { icon: <FiBookOpen />, tone: "code" },
	compact_context: { icon: <FiArchive />, tone: "code" },
	hook: { icon: <FiAnchor />, tone: "code" },
	delegate_task: { icon: <FiLayers />, tone: "agent" },
	conversation: { icon: <FiUsers />, tone: "agent" },
	worktree: { icon: <FiGitBranch />, tone: "agent" },
	plan_update: { icon: <FiCheckSquare />, tone: "agent" },
	schedule: { icon: <FiClock />, tone: "agent" },
	manage_task: { icon: <FiClock />, tone: "agent" },
	ask_user_question: { icon: <FiHelpCircle />, tone: "ui" },
	present_files: { icon: <FiImage />, tone: "ui" },
	browser_page: { icon: <FiGlobe />, tone: "ui" },
	browser_use: { icon: <FiGlobe />, tone: "ui" },
	browser_search: { icon: <FiSearch />, tone: "search" },
	mail: { icon: <FiMail />, tone: "ui" },
	mcp_manage: { icon: <FiBox />, tone: "ui" },
	mcp_tool_call: { icon: <FiBox />, tone: "ui" },
	sandbox: { icon: <FiBox />, tone: "ui" },
};

/**
 * 各引擎工具名 → 规范名。
 * 覆盖 pi / agy / agy-acp / claude / codex / codebuddy-acp / dsh 的常见命名，
 * 新增引擎别名时只改这一张表。
 */
const TOOL_NAME_ALIASES: Record<string, string> = {
	// 命令执行：pi=bash，agy=run_command，codex=command_execution，dsh=tool-bash
	bash: "bash",
	runcommand: "bash",
	commandexecution: "bash",
	terminalexec: "bash",
	terminal: "bash",
	shell: "bash",
	pwsh: "bash",
	powershell: "bash",
	toolbash: "bash",
	toolpwsh: "bash",
	// 读取
	read: "read",
	readfile: "read",
	viewfile: "read",
	// 写入/编辑
	write: "write",
	writefile: "write",
	writetofile: "write",
	createfile: "write",
	edit: "edit",
	editfile: "edit",
	multiedit: "edit",
	patch: "patch",
	applypatch: "patch",
	replacefilecontent: "edit",
	multireplacefilecontent: "edit",
	strreplaceeditor: "edit",
	toolstrreplaceeditor: "edit",
	filechange: "edit",
	deletefile: "edit",
	copyfile: "edit",
	movefile: "edit",
	// 搜索/列目录
	grep: "grep",
	grepsearch: "grep",
	find: "find",
	findbyname: "find",
	glob: "find",
	searchfiles: "grep",
	listdir: "ls",
	listfiles: "ls",
	ls: "ls",
	searchweb: "search_web",
	websearch: "search_web",
	webfetch: "search_web",
	toolweb: "search_web",
	toolfssearch: "grep",
	// 代理/子代理
	delegatetask: "delegate_task",
	subagent: "delegate_task",
	subagentspawn: "delegate_task",
	invokesubagent: "delegate_task",
	definesubagent: "delegate_task",
	managesubagents: "delegate_task",
	task: "delegate_task",
	toolsubagent: "delegate_task",
	toolsubagentfork: "delegate_task",
	toolsubagentcontrol: "delegate_task",
	toolsubagentlistagents: "delegate_task",
	// 问卷
	askuserquestion: "ask_user_question",
	askquestion: "ask_user_question",
	requestuserinput: "ask_user_question",
	requestuserinputasync: "ask_user_question",
	// 计划/待办
	planupdate: "plan_update",
	updatesteps: "plan_update",
	updateplan: "plan_update",
	todowrite: "plan_update",
	todolist: "plan_update",
	tooltodo: "plan_update",
	managetask: "manage_task",
	// 代码执行
	codemode: "codemode",
	eval: "eval",
	// 展示
	present: "present_files",
	presentfiles: "present_files",
	presentedfiles: "present_files",
	// 技能/压缩
	skill: "skill",
	toolskill: "skill",
	compactcontext: "compact_context",
	compact: "compact_context",
	compress: "compact_context",
	// UI 类工具
	browserpage: "browser_page",
	browsersearch: "browser_search",
	browseruse: "browser_use",
	mcpmanage: "mcp_manage",
	mcptoolcall: "mcp_tool_call",
	callmcptool: "mcp_tool_call",
	listresources: "mcp_tool_call",
	readresource: "mcp_tool_call",
	sandbox: "sandbox",
	worktree: "worktree",
	sftp: "sftp",
	mail: "mail",
	obsrecall: "obs_recall",
	conversationread: "conversation_read",
	sendmessage: "conversation_read",
	claimfiles: "claim_files",
	conversation: "conversation",
	hook: "hook",
};

// 规范名本身也作为别名，保证 pi 现有工具名零改动命中。
for (const canonical of Object.keys(CANONICAL_VISUALS)) {
	const key = normalizeToolName(canonical);
	if (!TOOL_NAME_ALIASES[key]) TOOL_NAME_ALIASES[key] = canonical;
}

const DEFAULT_VISUAL: ToolVisual = { icon: <FiTool />, tone: "default" };

const TONE_CLASSES: Record<ToolVisualTone, string> = {
	exec: "toolcall-icon tc-tone-exec",
	read: "toolcall-icon tc-tone-read",
	edit: "toolcall-icon tc-tone-edit",
	search: "toolcall-icon tc-tone-search",
	code: "toolcall-icon tc-tone-code",
	agent: "toolcall-icon tc-tone-agent",
	ui: "toolcall-icon tc-tone-ui",
	default: "toolcall-icon tc-tone-default",
};

/** 语义类别兜底：别名表未覆盖的新工具，按统一的工具语义给图标和色调。 */
function semanticFallback(name: string): ToolVisual {
	switch (resolveToolSemanticKind(name)) {
		case "shell":
			return CANONICAL_VISUALS.bash;
		case "read":
			return CANONICAL_VISUALS.read;
		case "write":
			return CANONICAL_VISUALS.edit;
		case "search":
			return CANONICAL_VISUALS.grep;
		case "delegate":
			return CANONICAL_VISUALS.delegate_task;
		case "plan":
			return CANONICAL_VISUALS.plan_update;
		case "present":
			return CANONICAL_VISUALS.present_files;
		case "question":
			return CANONICAL_VISUALS.ask_user_question;
		case "codemode":
			return CANONICAL_VISUALS.codemode;
		case "hook":
			return CANONICAL_VISUALS.hook;
		default:
			return DEFAULT_VISUAL;
	}
}

/** 跨引擎工具视觉单源：返回图标与色调，供工具卡和检查器共用。 */
export function resolveToolVisual(name: string): ToolVisual {
	const key = normalizeToolName(name || "");
	const canonical = TOOL_NAME_ALIASES[key];
	if (canonical) return CANONICAL_VISUALS[canonical];
	return semanticFallback(name);
}

/** 工具卡图标。 */
export function toolIcon(name: string): ReactNode {
	return resolveToolVisual(name).icon;
}

/** 工具卡图标色调 class。 */
export function toolIconClass(name: string): string {
	return TONE_CLASSES[resolveToolVisual(name).tone];
}
