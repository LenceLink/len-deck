import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	discoverAgySkills,
	installEngineSkill,
	readLocalSkillInstruction,
	toAgyUiSkills,
	uninstallEngineSkill,
} from "../../server/domains/engine-skill-config.js";

describe("engine-skill-config (pi + agy)", () => {
	let root: string;
	let homeDir: string;
	let cwd: string;
	let agentDir: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "engine-skill-config-"));
		homeDir = join(root, "home");
		cwd = join(root, "workspace");
		agentDir = join(root, "pi-agent");
		mkdirSync(homeDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("discovers agy skills across project, config symlinks, and builtin dirs with priority", () => {
		// 1. builtin skill（同名将被 global/project 覆盖）
		const builtinDir = join(homeDir, ".gemini", "antigravity-cli", "builtin", "skills");
		mkdirSync(join(builtinDir, "run-workflow"), { recursive: true });
		writeFileSync(
			join(builtinDir, "run-workflow", "SKILL.md"),
			"---\nname: run-workflow\ndescription: Builtin workflow\n---\nBuiltin body\n",
		);
		mkdirSync(join(builtinDir, "shared-skill"), { recursive: true });
		writeFileSync(
			join(builtinDir, "shared-skill", "SKILL.md"),
			"---\nname: shared-skill\ndescription: Builtin shared\n---\nBuiltin shared\n",
		);

		// 2. global config symlink skill（模拟 ~/.gemini/config/skills/<name> -> 软链接）
		const linkTarget = join(root, "external-skills", "browser-debug");
		mkdirSync(linkTarget, { recursive: true });
		writeFileSync(
			join(linkTarget, "SKILL.md"),
			"---\nname: browser-debug\ndescription: Symlinked browser skill\n---\nBrowser debug instructions\n",
		);
		const configSkillsDir = join(homeDir, ".gemini", "config", "skills");
		mkdirSync(configSkillsDir, { recursive: true });
		symlinkSync(linkTarget, join(configSkillsDir, "browser-debug"), "dir");

		// 3. project skill（覆盖 builtin 的 shared-skill）
		const projectSkillsDir = join(cwd, ".gemini", "skills");
		mkdirSync(join(projectSkillsDir, "shared-skill"), { recursive: true });
		writeFileSync(
			join(projectSkillsDir, "shared-skill", "SKILL.md"),
			"---\nname: shared-skill\ndescription: Project override\n---\nProject body\n",
		);

		const skills = discoverAgySkills({ cwd, homeDir });
		expect(skills.map((s) => s.name)).toEqual(["browser-debug", "run-workflow", "shared-skill"]);

		const ui = toAgyUiSkills(skills);
		expect(ui.find((s) => s.name === "browser-debug")).toMatchObject({
			engine: "agy",
			scope: "global",
			removable: true,
			description: "Symlinked browser skill",
		});
		expect(ui.find((s) => s.name === "run-workflow")).toMatchObject({
			engine: "agy",
			scope: "builtin",
			removable: false,
		});
		expect(ui.find((s) => s.name === "shared-skill")).toMatchObject({
			engine: "agy",
			scope: "project",
			removable: true,
			description: "Project override",
		});
	});

	it("reads local skill content isolated by engine", () => {
		const piSkillDir = join(agentDir, "skills", "same-name");
		mkdirSync(piSkillDir, { recursive: true });
		writeFileSync(join(piSkillDir, "SKILL.md"), "---\nname: same-name\ndescription: pi\n---\nPI BODY\n");

		const agySkillDir = join(homeDir, ".gemini", "config", "skills", "same-name");
		mkdirSync(agySkillDir, { recursive: true });
		writeFileSync(join(agySkillDir, "SKILL.md"), "---\nname: same-name\ndescription: agy\n---\nAGY BODY\n");

		const piRead = readLocalSkillInstruction({ cwd, agentDir, homeDir, skillId: "same-name", engine: "pi" });
		expect(piRead.found).toBe(true);
		expect(piRead.content).toContain("PI BODY");

		const agyRead = readLocalSkillInstruction({ cwd, agentDir, homeDir, skillId: "same-name", engine: "agy" });
		expect(agyRead.found).toBe(true);
		expect(agyRead.content).toContain("AGY BODY");
	});

	it("installs and uninstalls agy skills in global and project scopes", () => {
		const installRes = installEngineSkill({
			engine: "agy",
			name: "custom-agy",
			scope: "global",
			content: "---\nname: custom-agy\ndescription: test\n---\nHello agy",
			cwd,
			agentDir,
			homeDir,
		});
		expect(installRes.ok).toBe(true);
		const installedFile = join(homeDir, ".gemini", "config", "skills", "custom-agy", "SKILL.md");
		expect(existsSync(installedFile)).toBe(true);
		expect(readFileSync(installedFile, "utf8")).toContain("Hello agy");

		const uninstallRes = uninstallEngineSkill({
			engine: "agy",
			name: "custom-agy",
			scope: "global",
			cwd,
			agentDir,
			homeDir,
		});
		expect(uninstallRes.ok).toBe(true);
		expect(existsSync(join(homeDir, ".gemini", "config", "skills", "custom-agy"))).toBe(false);
	});
});
