import type { UiQuestion } from "./types";

const SCAN_LIMIT = 256 * 1024;

const VALUE_LIMIT = 300;

const PATH_RE =
	/"(path|file_path|filePath|filename|file|Path|TargetFile|AbsolutePath)"\s*:\s*"((?:[^"\\\n]|\\.){0,4000})"/;
const START_LINE_RE = /"(?:StartLine|start_line|startLine|offset)"\s*:\s*(\d+)/;
const END_LINE_RE = /"(?:EndLine|end_line|endLine)"\s*:\s*(\d+)/;
const LIMIT_LINE_RE = /"limit"\s*:\s*(\d+)/;

const AGENT_RE = /"agent"\s*:\s*"((?:[^"\\\n]|\\.){0,200})"/;
const SKILL_RE = /"(?:name|skill)"\s*:\s*"((?:[^"\\\n]|\\.){0,4000})"/;
const TIMEOUT_RE =
	/"(timeout|timeoutSeconds|timeout_seconds|timeoutSec|timeoutMs|timeout_ms|timeoutMilliseconds)"\s*:\s*(-?\d+(?:\.\d+)?)(?![0-9eE.])/;
const QUERY_RE = /"(query|q|search|pattern)"\s*:\s*"((?:[^"\\\n]|\\.){0,400})"/;

const TIMEOUT_MAX = 1e9;

export interface ToolArgHints {
	path?: string;
	startLine?: number;
	endLine?: number;
	timeout?: string;
	command?: string;
	agent?: string;
	skillName?: string;
	codeLines?: number;
	query?: string;
	questionTitle?: string;
}

export type ToolSemanticKind =
	"shell" | "read" | "write" | "search" | "delegate" | "plan" | "present" | "question" | "codemode" | "hook" | "other";

/** 统一归一化各引擎（pi / agy-acp / claude / codex / codebuddy / dsh）的工具语义类别 */
export function resolveToolSemanticKind(name: string): ToolSemanticKind {
	switch (name.toLowerCase()) {
		case "bash":
		case "run_command":
		case "command_execution":
		case "terminal_exec":
		case "shell":
		case "pwsh":
		case "powershell":
		case "tool-bash":
		case "tool-pwsh":
			return "shell";
		case "read":
		case "read_file":
		case "view_file":
			return "read";
		case "write":
		case "write_file":
		case "write_to_file":
		case "create_file":
		case "edit":
		case "edit_file":
		case "multiedit":
		case "patch":
		case "apply_patch":
		case "replace_file_content":
		case "multi_replace_file_content":
		case "str_replace_editor":
		case "tool-str-replace-editor":
		case "file_change":
		case "delete_file":
		case "copy_file":
		case "move_file":
			return "write";
		case "tool_search":
		case "toolsearch":
		case "glob":
		case "grep":
		case "grep_search":
		case "find":
		case "find_by_name":
		case "search_files":
		case "ls":
		case "list_dir":
		case "list_files":
		case "search_web":
		case "web_search":
		case "web_fetch":
		case "browser_search":
		case "tool-web":
		case "tool-fs-search":
			return "search";
		case "delegate_task":
		case "subagent":
		case "subagent_spawn":
		case "invoke_subagent":
		case "task":
		case "tool-subagent":
		case "tool-subagent-fork":
		case "tool-subagent-control":
		case "tool-subagent-list-agents":
			return "delegate";
		case "plan_update":
		case "update_plan":
		case "update_steps":
		case "todowrite":
		case "todo_list":
		case "tool-todo":
			return "plan";
		case "present":
		case "present_files":
		case "presented_files":
			return "present";
		case "ask_user_question":
		case "askuserquestion":
		case "ask_question":
		case "askquestion":
		case "request_user_input":
		case "request_user_input_async":
			return "question";
		case "codemode":
		case "eval":
			return "codemode";
		case "hook":
			return "hook";
		default:
			return "other";
	}
}

export interface ToolHeadline {
	text: string;
	title?: string;
	prefix?: string;
	className: string;
}

/** 折叠态命令预览的单行上限：与思考块预览上限（300）保持一致，超出容器宽度由 CSS 单行省略。 */
const COLLAPSED_COMMAND_PREVIEW_MAX = 300;

export function formatCollapsedBashCommand(command: string): string | undefined {
	const lines = command.split("\n");
	const first = lines[0].replace(/\s+/g, " ").trim();
	if (!first) return undefined;
	const rest = lines.length - 1;
	const short =
		first.length > COLLAPSED_COMMAND_PREVIEW_MAX ? `${first.slice(0, COLLAPSED_COMMAND_PREVIEW_MAX)}…` : first;
	return rest > 0 ? `${short} +${rest}` : short;
}

export function resolveToolHeadline(args: {
	name: string;
	argumentsText?: string;
	hints?: ToolArgHints;
	isCollapsed?: boolean;
}): ToolHeadline | null {
	const { name, argumentsText, isCollapsed = false } = args;
	const hints = args.hints ?? toolArgHints(argumentsText);

	// 工具名大小写不敏感：codebuddy-acp 等引擎上报 "Read"/"Write"，需与小写名走同一分支（仅显示文件名）
	switch (name.toLowerCase()) {
		// agy 的命令工具名为 run_command（参数 CommandLine），与 bash 同样展示命令预览
		case "bash":
		case "run_command":
		case "command_execution":
		case "terminal_exec":
		case "shell":
		case "pwsh":
		case "powershell":
		case "tool-bash":
		case "tool-pwsh": {
			if (!isCollapsed || !hints.command) return null;
			const preview = formatCollapsedBashCommand(hints.command);
			if (!preview) return null;
			return {
				text: preview,
				title: hints.command,
				prefix: "$ ",
				className: "toolcall-cmd",
			};
		}
		case "read":
		case "read_file":
		case "view_file": {
			if (!hints.path) return null;
			const base = baseFileName(hints.path);
			const range = formatLineRange(hints.startLine, hints.endLine);
			return {
				text: range ? `${base} ${range}` : base,
				title: range ? `${hints.path} ${range}` : hints.path,
				className: "toolcall-path",
			};
		}
		case "write":
		case "write_file":
		case "write_to_file":
		case "create_file":
		case "edit":
		case "edit_file":
		case "multiedit":
		case "patch":
		case "apply_patch":
		case "replace_file_content":
		case "multi_replace_file_content":
		case "str_replace_editor":
		case "tool-str-replace-editor":
		case "file_change":
		case "delete_file":
		case "copy_file":
		case "move_file": {
			if (!hints.path) return null;
			return {
				text: baseFileName(hints.path),
				title: hints.path,
				className: "toolcall-path",
			};
		}
		case "ls":
		case "list_dir":
		case "list_files": {
			if (!hints.path) return null;
			return {
				text: shortenPath(hints.path),
				title: hints.path,
				className: "toolcall-path",
			};
		}
		case "skill": {
			if (!hints.skillName) return null;
			return {
				text: hints.skillName,
				title: hints.skillName,
				className: "toolcall-skill",
			};
		}
		case "hook": {
			let hookEvent = "";
			if (argumentsText) {
				try {
					const parsed = JSON.parse(argumentsText) as { hook?: unknown };
					if (typeof parsed?.hook === "string") hookEvent = parsed.hook.trim();
				} catch {
					// 忽略非 JSON 参数
				}
			}
			if (!hookEvent) return null;
			return {
				text: hookEvent,
				title: `Hook · ${hookEvent}`,
				className: "toolcall-path",
			};
		}
		case "delegate_task":
		case "subagent":
		case "subagent_spawn":
		case "invoke_subagent":
		case "task":
		case "tool-subagent":
		case "tool-subagent-fork":
		case "tool-subagent-control":
		case "tool-subagent-list-agents": {
			const label = hints.agent || hints.skillName;
			if (!label) return null;
			return {
				text: label,
				title: label,
				prefix: "◈ ",
				className: "toolcall-agent",
			};
		}
		case "present":
		case "present_files":
		case "presented_files": {
			if (!hints.path) return null;
			return {
				text: baseFileName(hints.path),
				title: hints.path,
				className: "toolcall-path",
			};
		}
		case "codemode":
		case "eval": {
			if (!hints.codeLines) return null;
			return {
				text: `${hints.codeLines}L`,
				title: `${hints.codeLines} lines`,
				prefix: "λ ",
				className: "toolcall-timeout",
			};
		}
		case "tool_search":
		case "toolsearch":
		case "glob":
		case "grep":
		case "grep_search":
		case "find_by_name":
		case "search_files":
		case "search_web":
		case "web_search":
		case "web_fetch":
		case "browser_search":
		case "tool-web":
		case "tool-fs-search": {
			if (!hints.query) return null;
			return {
				text: hints.query,
				title: hints.query,
				className: "toolcall-query",
			};
		}
		case "ask_user_question":
		case "askuserquestion":
		case "ask_question":
		case "askquestion":
		case "request_user_input":
		case "request_user_input_async": {
			if (!hints.questionTitle) return null;
			return {
				text: hints.questionTitle,
				title: hints.questionTitle,
				className: "toolcall-query",
			};
		}
		default: {
			if (hints.path) {
				return {
					text: shortenPath(hints.path),
					title: hints.path,
					className: "toolcall-path",
				};
			}
			if (hints.query) {
				return {
					text: hints.query,
					title: hints.query,
					className: "toolcall-query",
				};
			}
			return null;
		}
	}
}

export function toolArgHints(argsText?: string): ToolArgHints {
	if (!argsText) return {};
	const text = argsText.length > SCAN_LIMIT ? argsText.slice(0, SCAN_LIMIT) : argsText;
	const { startLine, endLine } = lineRangeHint(text);
	return {
		path: pathHint(text),
		startLine,
		endLine,
		timeout: timeoutHint(text),
		command: commandHint(argsText),
		agent: agentHint(text),
		skillName: skillHint(text),
		codeLines: codeLinesHint(argsText),
		query: queryHint(text),
		questionTitle: questionnaireHint(text),
	};
}

function baseFileName(path: string): string {
	const parts = path.split(/[\\/]+/).filter(Boolean);
	return parts[parts.length - 1] ?? path;
}

function formatLineRange(startLine?: number, endLine?: number): string {
	if (!startLine || startLine <= 0) return "";
	if (endLine && endLine >= startLine) {
		return endLine === startLine ? `#L${startLine}` : `#L${startLine}-${endLine}`;
	}
	return `#L${startLine}`;
}

function lineRangeHint(text: string): { startLine?: number; endLine?: number } {
	const sm = START_LINE_RE.exec(text);
	const em = END_LINE_RE.exec(text);
	const lm = LIMIT_LINE_RE.exec(text);
	const start = sm ? Number(sm[1]) : undefined;
	const endRaw = em ? Number(em[1]) : undefined;
	const limit = lm ? Number(lm[1]) : undefined;
	const validStart = start && Number.isFinite(start) && start > 0 ? Math.floor(start) : undefined;
	let validEnd = endRaw && Number.isFinite(endRaw) && endRaw > 0 ? Math.floor(endRaw) : undefined;
	if (!validEnd && validStart && limit && Number.isFinite(limit) && limit > 0) {
		validEnd = validStart + Math.floor(limit) - 1;
	}
	if (validStart && validEnd && validEnd < validStart) {
		validEnd = validStart;
	}
	return { startLine: validStart, endLine: validEnd };
}

function agentHint(text: string): string | undefined {
	const m = AGENT_RE.exec(text);
	if (!m) return undefined;
	const v = m[1].replace(/[\u0000-\u001f\u007f]/g, "").trim();
	if (!v) return undefined;
	return v.length > VALUE_LIMIT ? `${v.slice(0, VALUE_LIMIT)}…` : v;
}

function skillHint(text: string): string | undefined {
	const m = SKILL_RE.exec(text);
	if (!m) return undefined;
	const raw = decodeJsonString(m[1]);
	const cleaned = raw
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return undefined;
	return cleaned.length > VALUE_LIMIT ? `${cleaned.slice(0, VALUE_LIMIT - 1)}…` : cleaned;
}

const DELEGATE_FIELDS = ["task", "expected_outcome", "required_tools", "must_do", "must_not_do", "context"] as const;

export type DelegateField = (typeof DELEGATE_FIELDS)[number];

export function parseDelegateArgs(argsText?: string): Partial<Record<DelegateField | "agent" | "model", string>> {
	if (!argsText || argsText.length > SCAN_LIMIT) return {};
	try {
		const o = JSON.parse(argsText) as unknown;
		if (!o || typeof o !== "object" || Array.isArray(o)) return {};
		const rec = o as Record<string, unknown>;
		const out: Partial<Record<DelegateField | "agent" | "model", string>> = {};
		for (const k of [...DELEGATE_FIELDS, "agent", "model"] as const) {
			if (typeof rec[k] === "string" && (rec[k] as string).trim()) out[k] = rec[k] as string;
		}
		return out;
	} catch {
		return {};
	}
}

export function shortenPath(path: string, max = 56): string {
	if (path.length <= max) return path;
	const parts = path.split(/[\\/]+/).filter(Boolean);
	const last = parts[parts.length - 1];
	if (!last || parts.length <= 1) return `…${path.slice(-(max - 1))}`;
	let out = last;
	for (let i = parts.length - 2; i >= 0; i--) {
		const next = `${parts[i]}/${out}`;
		if (next.length + 2 > max) break;
		out = next;
	}
	return `…/${out}`;
}

function pathHint(text: string): string | undefined {
	const m = PATH_RE.exec(text);
	if (!m) return undefined;
	const raw = decodeJsonString(m[2]);
	const cleaned = raw
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return undefined;
	return cleaned.length > VALUE_LIMIT ? `${cleaned.slice(0, VALUE_LIMIT - 1)}…` : cleaned;
}

function timeoutHint(text: string): string | undefined {
	const m = TIMEOUT_RE.exec(text);
	if (!m) return undefined;
	const value = Number(m[2]);
	if (!Number.isFinite(value) || value <= 0 || value > TIMEOUT_MAX) return undefined;
	const key = m[1].toLowerCase();
	if (!key.endsWith("ms") && !key.endsWith("milliseconds")) return `${value}s`;
	if (value < 1000) return `${value}ms`;
	return `${Math.round(value / 100) / 10}s`;
}

function queryHint(text: string): string | undefined {
	const m = QUERY_RE.exec(text);
	if (!m) return undefined;
	const raw = decodeJsonString(m[2]);
	const cleaned = raw
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return undefined;
	return cleaned.length > 60 ? `${cleaned.slice(0, 57)}…` : cleaned;
}

function commandHint(argsText: string): string | undefined {
	if (argsText.length > SCAN_LIMIT) return undefined;
	try {
		const parsed = JSON.parse(argsText) as { command?: unknown; CommandLine?: unknown } | null;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		// agy run_command 使用 CommandLine 字段，其余引擎用 command
		const cmd = parsed.command ?? parsed.CommandLine;
		return typeof cmd === "string" && cmd.trim() ? cmd : undefined;
	} catch {
		return undefined;
	}
}

function decodeJsonString(raw: string): string {
	try {
		const decoded: unknown = JSON.parse(`"${raw}"`);
		return typeof decoded === "string" ? decoded : raw;
	} catch {
		return raw;
	}
}

export function parseCodemodeArgs(argsText?: string): { code?: string; options?: Record<string, unknown> } {
	if (!argsText) return {};
	let rawCode: string | undefined;
	const trimmed = argsText.trim();
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed) as { code?: unknown };
			if (typeof parsed?.code === "string") {
				rawCode = parsed.code;
			}
		} catch {
			const m = /"code"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(trimmed);
			if (m) rawCode = decodeJsonString(m[1]);
		}
	} else if (trimmed) {
		rawCode = argsText;
	}

	if (!rawCode) return {};

	const firstNewline = rawCode.indexOf("\n");
	const firstLine = firstNewline === -1 ? rawCode.trim() : rawCode.slice(0, firstNewline).trim();
	let options: Record<string, unknown> | undefined;
	if (firstLine.startsWith("// @options:")) {
		try {
			options = JSON.parse(firstLine.slice(12).trim()) as Record<string, unknown>;
		} catch {}
	}

	return { code: rawCode, options };
}

function codeLinesHint(argsText: string): number | undefined {
	const parsed = parseCodemodeArgs(argsText);
	if (!parsed.code) return undefined;
	const lines = parsed.code.split("\n").length;
	return lines > 0 ? lines : undefined;
}

const QUESTION_RE = /"(?:header|question)"\s*:\s*"((?:[^"\\\n]|\\.){0,200})"/;

function questionnaireHint(text: string): string | undefined {
	const m = QUESTION_RE.exec(text);
	if (!m) return undefined;
	const raw = decodeJsonString(m[1]);
	const cleaned = raw
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return undefined;
	return cleaned.length > 40 ? `${cleaned.slice(0, 38)}…` : cleaned;
}

/** 工具名归一化：codebuddy-acp / claude 上报驼峰 AskUserQuestion，agy 上报 ask_question，codex 上报 request_user_input(_async)，视为同一问卷工具。 */
export function isQuestionnaireToolName(name: string): boolean {
	const normalized = name.toLowerCase().replace(/[_-]/g, "");
	return (
		normalized === "askuserquestion" ||
		normalized === "askquestion" ||
		normalized === "requestuserinput" ||
		normalized === "requestuserinputasync"
	);
}

/** 命令执行工具名归一化：pi 上报 bash，codebuddy-acp 上报 Bash，agy 上报 run_command，视为同一类工具以正确显示命令预览与停止按钮。 */
export function isBashToolName(name: string): boolean {
	const lower = name.toLowerCase();
	return lower === "bash" || lower === "run_command";
}

export function parseQuestionnaireArgs(argsText?: string): { questions: UiQuestion[] } | null {
	if (!argsText || argsText.length > SCAN_LIMIT) return null;
	try {
		const o = JSON.parse(argsText) as unknown;
		if (!o || typeof o !== "object" || Array.isArray(o)) return null;
		const qs = (o as { questions?: unknown }).questions;
		if (!Array.isArray(qs) || qs.length === 0) return null;
		// 兼容 pi 原生 ask_user_question（options 为对象数组）、agy ask_question（options 为字符串数组、is_multi_select、缺省 id）与 codex request_user_input（题干字段为 title）
		const normalized: UiQuestion[] = [];
		for (let i = 0; i < qs.length; i++) {
			const raw = qs[i] as Record<string, unknown> | null;
			if (!raw || typeof raw !== "object") continue;
			const question = typeof raw.question === "string" ? raw.question : typeof raw.title === "string" ? raw.title : "";
			if (!question) continue;
			const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `q${i + 1}`;
			const multiSelect = Boolean(raw.multiSelect ?? raw.is_multi_select);
			const rawOpts = Array.isArray(raw.options) ? raw.options : [];
			const options = rawOpts
				.map((opt) => {
					if (typeof opt === "string") {
						const trimmed = opt.trim();
						if (!trimmed) return null;
						const recommended = /\(Recommended\)/i.test(trimmed);
						const label = recommended ? trimmed.replace(/\s*\(Recommended\)\s*/gi, " ").trim() || trimmed : trimmed;
						return { label, ...(recommended ? { recommended: true } : {}) };
					}
					if (opt && typeof opt === "object" && typeof (opt as { label?: unknown }).label === "string") {
						return opt as UiQuestion["options"] extends Array<infer T> ? T : never;
					}
					return null;
				})
				.filter((x): x is NonNullable<typeof x> => x !== null);
			normalized.push({
				id,
				question,
				...(typeof raw.header === "string" ? { header: raw.header } : {}),
				...(typeof raw.detail === "string" ? { detail: raw.detail } : {}),
				...(options.length > 0 ? { options } : {}),
				...(multiSelect ? { multiSelect: true } : {}),
			});
		}
		return normalized.length > 0 ? { questions: normalized } : null;
	} catch {
		return null;
	}
}
