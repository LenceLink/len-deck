/**
 * 多引擎规则与规范文件配置领域服务：
 * - agy：~/.gemini/GEMINI.md + ~/.gemini/config/rules/*.md + <cwd>/.agents/rules/*.md
 * - pi：<agentDir>/AGENTS.md + <agentDir>/{APPEND_SYSTEM.md,SYSTEM.md,rules/*.md} + <cwd>/{AGENTS.md,.pi/rules/*.md,.agents/rules/*.md}
 */

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type {
	AgyRuleTrigger,
	EngineRuleScope,
	RuleEngineId,
	UiEngineRuleInfo,
	UiEngineRulesState,
} from "../protocol.js";
import { decodeText } from "../text-sniff.js";

export interface EngineRuleContentResult {
	ok: boolean;
	engine: RuleEngineId;
	scope: EngineRuleScope;
	name: string;
	filePath: string;
	resolvedPath?: string;
	content: string;
	trigger: AgyRuleTrigger;
	description: string;
	globs: string;
	body: string;
	error?: string;
}

export interface EngineRuleMutationResult {
	ok: boolean;
	error?: string;
	errorEn?: string;
}

const VALID_TRIGGERS = new Set<AgyRuleTrigger>(["always_on", "model_decision", "glob", "manual"]);

/** 获取引擎全局主规范文件路径 */
export function getEnginePrimaryRulePath(engine: RuleEngineId, homeDir = homedir(), agentDir?: string): string {
	if (engine === "agy") {
		return join(resolve(homeDir), ".gemini", "GEMINI.md");
	}
	const base = agentDir ? resolve(agentDir) : join(resolve(homeDir), ".pi", "agent");
	return join(base, "AGENTS.md");
}

/** 获取引擎全局规则目录 */
export function getEngineGlobalRulesDir(engine: RuleEngineId, homeDir = homedir(), agentDir?: string): string {
	if (engine === "agy") {
		return join(resolve(homeDir), ".gemini", "config", "rules");
	}
	const base = agentDir ? resolve(agentDir) : join(resolve(homeDir), ".pi", "agent");
	return join(base, "rules");
}

/** 获取引擎项目规则目录 */
export function getEngineProjectRulesDir(engine: RuleEngineId, cwd: string): string {
	return engine === "agy" ? join(resolve(cwd), ".agents", "rules") : join(resolve(cwd), ".pi", "rules");
}

/** 校验并归一化规则文件名（确保落在目标目录内、以 .md 结尾） */
function normalizeRuleFileName(rawName: string): string | null {
	const trimmed = rawName.trim();
	if (!trimmed) return null;
	const withExt = trimmed.endsWith(".md") ? trimmed : `${trimmed}.md`;
	if (
		withExt.includes("/") ||
		withExt.includes("\\") ||
		withExt.includes("..") ||
		withExt.startsWith(".") ||
		!/^[a-zA-Z0-9._-]+$/.test(withExt)
	) {
		return null;
	}
	return withExt;
}

/** 解析软链接实际目标路径（若为软链接且指向有效目标则返回真实路径） */
function resolveSymlinkTarget(filePath: string): string | undefined {
	try {
		const st = lstatSync(filePath);
		if (!st.isSymbolicLink()) return undefined;
		const real = realpathSync(filePath);
		return real !== filePath ? real : undefined;
	} catch {
		return undefined;
	}
}

/** 解析规则文件的 YAML frontmatter 与正文 */
export function parseAgyRuleFrontmatter(raw: string): {
	trigger: AgyRuleTrigger;
	description: string;
	globs: string;
	body: string;
} {
	const normalized = raw.replace(/\r\n/g, "\n");
	const trimmed = normalized.trimStart();
	let trigger: AgyRuleTrigger = "always_on";
	let description = "";
	let globs = "";
	let body = normalized;

	if (trimmed.startsWith("---\n") || trimmed === "---") {
		const endIdx = trimmed.indexOf("\n---", 3);
		if (endIdx !== -1) {
			const header = trimmed.slice(4, endIdx);
			body = trimmed.slice(endIdx + 4).replace(/^\n/, "");
			for (const line of header.split("\n")) {
				const colon = line.indexOf(":");
				if (colon <= 0) continue;
				const key = line.slice(0, colon).trim().toLowerCase();
				let val = line.slice(colon + 1).trim();
				if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
					val = val.slice(1, -1);
				}
				if (key === "trigger" && VALID_TRIGGERS.has(val as AgyRuleTrigger)) {
					trigger = val as AgyRuleTrigger;
				} else if (key === "description") {
					description = val;
				} else if (key === "globs") {
					globs = val;
				}
			}
		}
	}

	return { trigger, description, globs, body };
}

function readRuleInfoFromFile(
	fullPath: string,
	scope: "global" | "project",
	pinned?: boolean,
): UiEngineRuleInfo | null {
	if (!existsSync(fullPath)) return null;
	try {
		const st = statSync(fullPath);
		if (!st.isFile()) return null;
		const fileName = basename(fullPath);
		const raw = decodeText(readFileSync(fullPath));
		const parsed = parseAgyRuleFrontmatter(raw);
		return {
			name: basename(fileName, ".md"),
			fileName,
			scope,
			filePath: fullPath,
			resolvedPath: resolveSymlinkTarget(fullPath),
			trigger: parsed.trigger,
			description: parsed.description,
			globs: parsed.globs || undefined,
			size: st.size,
			pinned,
		};
	} catch {
		return null;
	}
}

function scanRulesDir(dir: string, scope: "global" | "project"): UiEngineRuleInfo[] {
	if (!dir || !existsSync(dir)) return [];
	const out: UiEngineRuleInfo[] = [];
	try {
		const entries = readdirSync(dir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.name.startsWith(".") || !entry.name.endsWith(".md")) continue;
			const info = readRuleInfoFromFile(join(dir, entry.name), scope);
			if (info) out.push(info);
		}
	} catch {}
	return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** 列出指定引擎在当前工作区可见的规范与规则文件 */
export function listEngineRules(opts: {
	engine: RuleEngineId;
	cwd: string;
	homeDir?: string;
	agentDir?: string;
}): UiEngineRulesState {
	const globalDir = getEngineGlobalRulesDir(opts.engine, opts.homeDir, opts.agentDir);
	const projectDir = getEngineProjectRulesDir(opts.engine, opts.cwd);
	const primaryPath = getEnginePrimaryRulePath(opts.engine, opts.homeDir, opts.agentDir);
	let primaryExists = false;
	let primarySize = 0;
	let primaryResolved: string | undefined;

	if (existsSync(primaryPath)) {
		try {
			const st = statSync(primaryPath);
			if (st.isFile()) {
				primaryExists = true;
				primarySize = st.size;
				primaryResolved = resolveSymlinkTarget(primaryPath);
			}
		} catch {}
	}

	const rules: UiEngineRuleInfo[] = [];
	if (opts.engine === "agy") {
		rules.push(...scanRulesDir(projectDir, "project"), ...scanRulesDir(globalDir, "global"));
	} else {
		const piBase = opts.agentDir ? resolve(opts.agentDir) : join(resolve(opts.homeDir ?? homedir()), ".pi", "agent");
		const projectAgents = readRuleInfoFromFile(join(resolve(opts.cwd), "AGENTS.md"), "project", true);
		if (projectAgents) rules.push(projectAgents);
		rules.push(...scanRulesDir(projectDir, "project"));
		rules.push(...scanRulesDir(join(resolve(opts.cwd), ".agents", "rules"), "project"));

		const appendSys = readRuleInfoFromFile(join(piBase, "APPEND_SYSTEM.md"), "global", true);
		if (appendSys) rules.push(appendSys);
		const sysMd = readRuleInfoFromFile(join(piBase, "SYSTEM.md"), "global", true);
		if (sysMd) rules.push(sysMd);
		rules.push(...scanRulesDir(globalDir, "global"));
	}

	return {
		engine: opts.engine,
		globalDir,
		projectDir,
		primaryFile: {
			name: basename(primaryPath),
			path: primaryPath,
			resolvedPath: primaryResolved,
			exists: primaryExists,
			size: primarySize,
		},
		rules,
	};
}

/** 解析 pi 特殊固定规范文件（AGENTS.md / APPEND_SYSTEM.md / SYSTEM.md）或常规规则路径 */
function resolveTargetRulePath(opts: {
	engine: RuleEngineId;
	cwd: string;
	scope: EngineRuleScope;
	name?: string;
	homeDir?: string;
	agentDir?: string;
}): { fileName: string; filePath: string } | null {
	if (opts.scope === "primary") {
		const primaryPath = getEnginePrimaryRulePath(opts.engine, opts.homeDir, opts.agentDir);
		return { fileName: basename(primaryPath), filePath: primaryPath };
	}

	const fileName = normalizeRuleFileName(opts.name ?? "");
	if (!fileName) return null;

	if (opts.engine === "pi") {
		const piBase = opts.agentDir ? resolve(opts.agentDir) : join(resolve(opts.homeDir ?? homedir()), ".pi", "agent");
		if (opts.scope === "project" && fileName === "AGENTS.md") {
			return { fileName, filePath: join(resolve(opts.cwd), "AGENTS.md") };
		}
		if (opts.scope === "global" && (fileName === "APPEND_SYSTEM.md" || fileName === "SYSTEM.md")) {
			return { fileName, filePath: join(piBase, fileName) };
		}
		if (opts.scope === "project") {
			const piPath = join(getEngineProjectRulesDir("pi", opts.cwd), fileName);
			if (existsSync(piPath)) return { fileName, filePath: piPath };
			const agPath = join(resolve(opts.cwd), ".agents", "rules", fileName);
			if (existsSync(agPath)) return { fileName, filePath: agPath };
			return { fileName, filePath: piPath };
		}
	}

	const baseDir =
		opts.scope === "global"
			? getEngineGlobalRulesDir(opts.engine, opts.homeDir, opts.agentDir)
			: getEngineProjectRulesDir(opts.engine, opts.cwd);
	return { fileName, filePath: join(baseDir, fileName) };
}

/** 读取单条规则或主规范文件 */
export function readEngineRule(opts: {
	engine: RuleEngineId;
	cwd: string;
	scope: EngineRuleScope;
	name?: string;
	homeDir?: string;
	agentDir?: string;
}): EngineRuleContentResult {
	const target = resolveTargetRulePath(opts);
	if (!target) {
		return {
			ok: false,
			engine: opts.engine,
			scope: opts.scope,
			name: opts.name ?? "",
			filePath: "",
			content: "",
			trigger: "always_on",
			description: "",
			globs: "",
			body: "",
			error: "规则文件名非法，仅允许字母、数字、点、下划线与中划线",
		};
	}

	const resolvedPath = resolveSymlinkTarget(target.filePath);
	if (!existsSync(target.filePath)) {
		if (opts.scope === "primary") {
			return {
				ok: true,
				engine: opts.engine,
				scope: "primary",
				name: target.fileName,
				filePath: target.filePath,
				resolvedPath,
				content: "",
				trigger: "always_on",
				description: "",
				globs: "",
				body: "",
			};
		}
		return {
			ok: false,
			engine: opts.engine,
			scope: opts.scope,
			name: basename(target.fileName, ".md"),
			filePath: target.filePath,
			content: "",
			trigger: "always_on",
			description: "",
			globs: "",
			body: "",
			error: `未找到规则文件：${target.fileName}`,
		};
	}

	try {
		const content = decodeText(readFileSync(target.filePath));
		if (opts.scope === "primary") {
			return {
				ok: true,
				engine: opts.engine,
				scope: "primary",
				name: target.fileName,
				filePath: target.filePath,
				resolvedPath,
				content,
				trigger: "always_on",
				description: "",
				globs: "",
				body: content,
			};
		}
		const parsed = parseAgyRuleFrontmatter(content);
		return {
			ok: true,
			engine: opts.engine,
			scope: opts.scope,
			name: basename(target.fileName, ".md"),
			filePath: target.filePath,
			resolvedPath,
			content,
			trigger: parsed.trigger,
			description: parsed.description,
			globs: parsed.globs,
			body: parsed.body,
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			engine: opts.engine,
			scope: opts.scope,
			name: basename(target.fileName, ".md"),
			filePath: target.filePath,
			content: "",
			trigger: "always_on",
			description: "",
			globs: "",
			body: "",
			error: `读取规则失败：${msg}`,
		};
	}
}

/** 保存规则或主规范文件（若为软链接，自动写回真实目标文件以保留软链接） */
export function saveEngineRule(opts: {
	engine: RuleEngineId;
	cwd: string;
	scope: EngineRuleScope;
	name?: string;
	content: string;
	prevName?: string;
	homeDir?: string;
	agentDir?: string;
}): EngineRuleMutationResult {
	const target = resolveTargetRulePath(opts);
	if (!target) {
		return {
			ok: false,
			error: "规则文件名非法，仅允许字母、数字、点、下划线与中划线",
			errorEn: "Invalid rule filename: only letters, numbers, dots, underscores and hyphens are allowed",
		};
	}

	try {
		const writePath = resolveSymlinkTarget(target.filePath) ?? target.filePath;
		mkdirSync(resolve(writePath, ".."), { recursive: true });
		const normalized = opts.content.replace(/\r\n/g, "\n");
		writeFileSync(writePath, normalized.endsWith("\n") ? normalized : `${normalized}\n`, "utf8");

		if (opts.scope !== "primary" && opts.prevName) {
			const prevTarget = resolveTargetRulePath({ ...opts, name: opts.prevName });
			if (prevTarget && prevTarget.filePath !== target.filePath && existsSync(prevTarget.filePath)) {
				rmSync(prevTarget.filePath, { force: true });
			}
		}
		return { ok: true };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, error: `保存规则失败：${msg}`, errorEn: `Failed to save rule: ${msg}` };
	}
}

/** 删除全局或项目规则文件 */
export function deleteEngineRule(opts: {
	engine: RuleEngineId;
	cwd: string;
	scope: "global" | "project";
	name: string;
	homeDir?: string;
	agentDir?: string;
}): EngineRuleMutationResult {
	const target = resolveTargetRulePath(opts);
	if (!target) {
		return {
			ok: false,
			error: "规则文件名非法",
			errorEn: "Invalid rule filename",
		};
	}
	try {
		if (!existsSync(target.filePath)) {
			return {
				ok: false,
				error: `未找到规则「${basename(target.fileName, ".md")}」`,
				errorEn: `Rule "${basename(target.fileName, ".md")}" not found`,
			};
		}
		rmSync(target.filePath, { force: true });
		return { ok: true };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, error: `删除规则失败：${msg}`, errorEn: `Failed to delete rule: ${msg}` };
	}
}

/** 会话级规则操作聚合入口：执行保存/删除后统一回调消息并刷新列表 */
export function executeEngineRulesMutation(opts: {
	action: "save" | "delete";
	engine: RuleEngineId;
	cwd: string;
	agentDir?: string;
	scope: EngineRuleScope;
	name?: string;
	content?: string;
	prevName?: string;
	send: (msg: import("../protocol.js").ServerMessage) => void;
}): void {
	const res =
		opts.action === "save"
			? saveEngineRule({
					engine: opts.engine,
					cwd: opts.cwd,
					agentDir: opts.agentDir,
					scope: opts.scope,
					name: opts.name,
					content: opts.content ?? "",
					prevName: opts.prevName,
				})
			: deleteEngineRule({
					engine: opts.engine,
					cwd: opts.cwd,
					agentDir: opts.agentDir,
					scope: opts.scope === "primary" ? "global" : opts.scope,
					name: opts.name ?? "",
				});

	if (!res.ok) {
		opts.send({
			type: "notice",
			level: "error",
			text: res.error ?? "规则操作失败",
			textEn: res.errorEn ?? "Rule operation failed",
		});
		return;
	}
	opts.send({
		type: "notice",
		level: "info",
		text: opts.action === "save" ? "规则已保存" : "规则已删除",
		textEn: opts.action === "save" ? "Rule saved" : "Rule deleted",
	});
	opts.send({
		type: "engine_rules_result",
		state: listEngineRules({ engine: opts.engine, cwd: opts.cwd, agentDir: opts.agentDir }),
	});
}
