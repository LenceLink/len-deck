/**
 * 跨引擎 Skill 发现与配置管理领域服务（pi + agy）。
 *
 * - pi 引擎沿用 `skill-discovery.ts`（`.pi/skills`、`~/.pi/agent/skills` 等多 Agent 通用目录）。
 * - agy 引擎扫描原生技能目录：
 *   - 项目级：`<cwd>/.gemini/skills`
 *   - 全局自定义：`~/.gemini/config/skills` 与 `~/.gemini/skills`
 *   - 内置技能：`~/.gemini/antigravity-cli/builtin/skills`（只读，不可卸载）
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SkillEngineId, UiSkillInfo, UiSkillScope } from "../protocol.js";
import {
	discoverDiskSkills,
	parseSkillFrontmatter,
	readSkillInstruction,
	type DiscoveredSkill,
} from "../skill-discovery.js";
import { decodeText } from "../text-sniff.js";

export interface AgySkillEntry {
	name: string;
	description: string;
	filePath: string;
	dirPath: string;
	scope: "project" | "global" | "builtin";
	source: "agy-project" | "agy-config" | "agy-home" | "agy-builtin";
	removable: boolean;
}

export interface SkillMutationResult {
	ok: boolean;
	error?: string;
	errorEn?: string;
}

/** 获取 agy 全局自定义技能目录 */
export function getAgySkillsDir(homeDir = homedir()): string {
	return join(resolve(homeDir), ".gemini", "config", "skills");
}

/** 获取 agy 全局兼容技能目录 */
export function getAgyLegacyHomeSkillsDir(homeDir = homedir()): string {
	return join(resolve(homeDir), ".gemini", "skills");
}

/** 获取 agy CLI 内置只读技能目录 */
export function getAgyBuiltinSkillsDir(homeDir = homedir()): string {
	return join(resolve(homeDir), ".gemini", "antigravity-cli", "builtin", "skills");
}

/** 获取 agy 项目级技能目录 */
export function getAgyProjectSkillsDir(cwd: string): string {
	return join(resolve(cwd), ".gemini", "skills");
}

/**
 * 判断目录条目是否为真实目录（兼容符号链接目录，如 `~/.gemini/config/skills/*`）。
 */
function isDirectoryEntry(
	parentDir: string,
	entry: { name: string; isDirectory(): boolean; isSymbolicLink(): boolean },
): boolean {
	if (entry.isDirectory()) return true;
	if (!entry.isSymbolicLink()) return false;
	try {
		return statSync(join(parentDir, entry.name)).isDirectory();
	} catch {
		return false;
	}
}

function scanSkillDir(
	dir: string,
	scope: "project" | "global" | "builtin",
	source: AgySkillEntry["source"],
	removable: boolean,
): AgySkillEntry[] {
	if (!dir || !existsSync(dir)) return [];
	const out: AgySkillEntry[] = [];
	try {
		const entries = readdirSync(dir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			const fullPath = join(dir, entry.name);
			if (isDirectoryEntry(dir, entry)) {
				const skillMd = join(fullPath, "SKILL.md");
				if (existsSync(skillMd)) {
					try {
						const text = decodeText(readFileSync(skillMd));
						const parsed = parseSkillFrontmatter(text, entry.name);
						out.push({
							name: parsed.name,
							description: parsed.description,
							filePath: skillMd,
							dirPath: fullPath,
							scope,
							source,
							removable,
						});
					} catch {}
					continue;
				}
				// 兼容两层嵌套目录
				try {
					const subEntries = readdirSync(fullPath, { withFileTypes: true });
					for (const sub of subEntries) {
						if (sub.name.startsWith(".") || !isDirectoryEntry(fullPath, sub)) continue;
						const nestedMd = join(fullPath, sub.name, "SKILL.md");
						if (!existsSync(nestedMd)) continue;
						try {
							const text = decodeText(readFileSync(nestedMd));
							const parsed = parseSkillFrontmatter(text, sub.name);
							out.push({
								name: parsed.name,
								description: parsed.description,
								filePath: nestedMd,
								dirPath: join(fullPath, sub.name),
								scope,
								source,
								removable,
							});
						} catch {}
					}
				} catch {}
			} else if (entry.isFile() && entry.name.endsWith(".md")) {
				try {
					const fallback = entry.name.slice(0, -3);
					const text = decodeText(readFileSync(fullPath));
					const parsed = parseSkillFrontmatter(text, fallback);
					out.push({
						name: parsed.name,
						description: parsed.description,
						filePath: fullPath,
						dirPath: dir,
						scope,
						source,
						removable,
					});
				} catch {}
			}
		}
	} catch {}
	return out;
}

/**
 * 发现 agy 原生技能（优先级：项目 `.gemini/skills` > 全局 `~/.gemini/config/skills` > `~/.gemini/skills` > 内置 `builtin/skills`）。
 */
export function discoverAgySkills(opts: { cwd?: string; homeDir?: string } = {}): AgySkillEntry[] {
	const home = opts.homeDir ? resolve(opts.homeDir) : homedir();
	const candidates: Array<{
		dir: string;
		scope: "project" | "global" | "builtin";
		source: AgySkillEntry["source"];
		removable: boolean;
	}> = [];

	if (opts.cwd?.trim()) {
		candidates.push({
			dir: getAgyProjectSkillsDir(opts.cwd),
			scope: "project",
			source: "agy-project",
			removable: true,
		});
	}
	candidates.push(
		{
			dir: getAgySkillsDir(home),
			scope: "global",
			source: "agy-config",
			removable: true,
		},
		{
			dir: getAgyLegacyHomeSkillsDir(home),
			scope: "global",
			source: "agy-home",
			removable: true,
		},
		{
			dir: getAgyBuiltinSkillsDir(home),
			scope: "builtin",
			source: "agy-builtin",
			removable: false,
		},
	);

	const dedup = new Map<string, AgySkillEntry>();
	for (const candidate of candidates) {
		const items = scanSkillDir(candidate.dir, candidate.scope, candidate.source, candidate.removable);
		for (const item of items) {
			const key = item.name.toLowerCase();
			if (!dedup.has(key)) {
				dedup.set(key, item);
			}
		}
	}

	return [...dedup.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** 将 agy 技能条目转换为前端 UiSkillInfo */
export function toAgyUiSkills(skills: AgySkillEntry[]): UiSkillInfo[] {
	return skills.map((sk) => ({
		name: sk.name,
		description: sk.description,
		enabled: true,
		engine: "agy",
		scope: sk.scope as UiSkillScope,
		source: sk.source,
		filePath: sk.filePath,
		removable: sk.removable,
	}));
}

/** 构造 Universal 会话的跨引擎技能列表（pi + agy） */
export function buildUniversalUiSkills(opts: {
	piSkills: DiscoveredSkill[];
	disabledSkills?: string[];
	cwd: string;
	homeDir?: string;
}): UiSkillInfo[] {
	const disabled = new Set(opts.disabledSkills ?? []);
	return [
		...opts.piSkills.map((sk) => ({
			name: sk.name,
			description: sk.description,
			enabled: !disabled.has(sk.name),
			engine: "pi" as const,
			scope: sk.scope as UiSkillScope | undefined,
			source: sk.source,
			filePath: sk.filePath,
		})),
		...toAgyUiSkills(discoverAgySkills({ cwd: opts.cwd, homeDir: opts.homeDir })),
	];
}

/** 读取本地技能正文（支持 pi 与 agy 引擎） */
export function readLocalSkillInstruction(opts: {
	cwd: string;
	agentDir?: string;
	skillId: string;
	engine?: SkillEngineId;
	homeDir?: string;
}): { found: boolean; content: string; filePath?: string } {
	const needle = opts.skillId.trim().toLowerCase();
	if (!needle) return { found: false, content: "" };

	const lookupAgy = () => {
		const agySkills = discoverAgySkills({ cwd: opts.cwd, homeDir: opts.homeDir });
		const matched = agySkills.find((s) => s.name.toLowerCase() === needle);
		if (!matched) return null;
		return { found: true, content: readSkillInstruction(matched.filePath), filePath: matched.filePath };
	};

	const lookupPi = () => {
		const diskSkills: DiscoveredSkill[] = discoverDiskSkills({
			cwd: opts.cwd,
			agentDir: opts.agentDir,
			homeDir: opts.homeDir,
		});
		const matched = diskSkills.find((s) => s.name.toLowerCase() === needle);
		if (!matched) return null;
		return { found: true, content: readSkillInstruction(matched.filePath), filePath: matched.filePath };
	};

	if (opts.engine === "agy") {
		return lookupAgy() ?? { found: false, content: "" };
	}
	if (opts.engine === "pi") {
		return lookupPi() ?? { found: false, content: "" };
	}
	return lookupPi() ?? lookupAgy() ?? { found: false, content: "" };
}

function resolveSkillInstallBaseDir(opts: {
	engine?: SkillEngineId;
	scope: "global" | "project";
	cwd: string;
	agentDir: string;
	homeDir?: string;
}): string {
	if (opts.engine === "agy") {
		return opts.scope === "global" ? getAgySkillsDir(opts.homeDir) : getAgyProjectSkillsDir(opts.cwd);
	}
	return opts.scope === "global" ? join(opts.agentDir, "skills") : join(opts.cwd, ".pi", "skills");
}

/** 安装技能到指定引擎目录（pi 或 agy） */
export function installEngineSkill(opts: {
	engine?: SkillEngineId;
	name: string;
	scope: "global" | "project";
	content: string;
	cwd: string;
	agentDir: string;
	homeDir?: string;
}): SkillMutationResult {
	const cleanName = opts.name.trim();
	if (!cleanName || !/^[a-zA-Z0-9_-]+$/.test(cleanName)) {
		return {
			ok: false,
			error: "技能名称非法，仅允许包含英文字母、数字、下划线及中划线",
			errorEn: "Invalid skill name: only letters, numbers, underscores and hyphens are allowed",
		};
	}

	const baseDir = resolveSkillInstallBaseDir(opts);
	const targetDir = join(baseDir, cleanName);
	try {
		mkdirSync(targetDir, { recursive: true });
		writeFileSync(join(targetDir, "SKILL.md"), `${opts.content.trim()}\n`, "utf8");
		return { ok: true };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			error: `安装技能失败：${msg}`,
			errorEn: `Failed to install skill: ${msg}`,
		};
	}
}

/** 从指定引擎目录卸载技能（pi 或 agy） */
export function uninstallEngineSkill(opts: {
	engine?: SkillEngineId;
	name: string;
	scope: "global" | "project";
	cwd: string;
	agentDir: string;
	homeDir?: string;
}): SkillMutationResult {
	const cleanName = opts.name.trim();
	if (!cleanName || !/^[a-zA-Z0-9_-]+$/.test(cleanName)) {
		return {
			ok: false,
			error: "技能名称非法，仅允许包含英文字母、数字、下划线及中划线",
			errorEn: "Invalid skill name: only letters, numbers, underscores and hyphens are allowed",
		};
	}

	const baseDir = resolveSkillInstallBaseDir(opts);
	const targetDir = join(baseDir, cleanName);
	const singleFile = join(baseDir, `${cleanName}.md`);

	try {
		let deleted = false;
		if (existsSync(targetDir)) {
			rmSync(targetDir, { recursive: true, force: true });
			deleted = true;
		}
		if (existsSync(singleFile)) {
			rmSync(singleFile, { force: true });
			deleted = true;
		}
		if (!deleted) {
			return {
				ok: false,
				error: `未找到技能「${cleanName}」的安装文件`,
				errorEn: `Skill "${cleanName}" installation file not found`,
			};
		}
		return { ok: true };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			error: `卸载技能失败：${msg}`,
			errorEn: `Failed to uninstall skill: ${msg}`,
		};
	}
}
