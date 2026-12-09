import { describe, expect, it } from "vitest";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	deleteEngineRule,
	listEngineRules,
	parseAgyRuleFrontmatter,
	readEngineRule,
	saveEngineRule,
} from "../../server/domains/engine-rules-config.js";

function withTempSandbox(fn: (dirs: { homeDir: string; cwd: string; agentDir: string }) => void): void {
	const root = mkdtempSync(join(tmpdir(), "pi-rules-test-"));
	const homeDir = join(root, "home");
	const cwd = join(root, "proj");
	const agentDir = join(homeDir, ".pi", "agent");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	try {
		fn({ homeDir, cwd, agentDir });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("engine-rules-config", () => {
	it("parses agy frontmatter triggers and body", () => {
		const parsed = parseAgyRuleFrontmatter(
			`---\ntrigger: glob\ndescription: TS rules\nglobs: "*.ts, src/**/*.tsx"\n---\n# Hello\nBody line\n`,
		);
		expect(parsed.trigger).toBe("glob");
		expect(parsed.description).toBe("TS rules");
		expect(parsed.globs).toBe("*.ts, src/**/*.tsx");
		expect(parsed.body).toContain("# Hello");
	});

	it("preserves symlink when saving GEMINI.md and manages agy global/project rules", () => {
		withTempSandbox(({ homeDir, cwd }) => {
			const realTarget = join(homeDir, "real-agents.md");
			writeFileSync(realTarget, "# Initial Global\n", "utf8");
			mkdirSync(join(homeDir, ".gemini"), { recursive: true });
			const geminiLink = join(homeDir, ".gemini", "GEMINI.md");
			symlinkSync(realTarget, geminiLink);

			mkdirSync(join(homeDir, ".gemini", "config", "rules"), { recursive: true });
			writeFileSync(
				join(homeDir, ".gemini", "config", "rules", "style.md"),
				`---\ntrigger: model_decision\ndescription: Style guide\n---\nKeep it short.\n`,
				"utf8",
			);
			mkdirSync(join(cwd, ".agents", "rules"), { recursive: true });
			writeFileSync(join(cwd, ".agents", "rules", "local.md"), "# Local rule\n", "utf8");

			const state = listEngineRules({ engine: "agy", cwd, homeDir });
			expect(state.primaryFile.exists).toBe(true);
			expect(state.primaryFile.resolvedPath).toBe(realTarget);
			expect(state.rules.map((r) => `${r.scope}:${r.name}`)).toEqual(["project:local", "global:style"]);

			const saveRes = saveEngineRule({
				engine: "agy",
				cwd,
				homeDir,
				scope: "primary",
				content: "# Updated via UI",
			});
			expect(saveRes.ok).toBe(true);
			expect(lstatSync(geminiLink).isSymbolicLink()).toBe(true);
			expect(readFileSync(realTarget, "utf8")).toBe("# Updated via UI\n");

			const readRes = readEngineRule({ engine: "agy", cwd, homeDir, scope: "global", name: "style" });
			expect(readRes.ok).toBe(true);
			expect(readRes.trigger).toBe("model_decision");
			expect(readRes.description).toBe("Style guide");

			const delRes = deleteEngineRule({ engine: "agy", cwd, homeDir, scope: "project", name: "local" });
			expect(delRes.ok).toBe(true);
			expect(listEngineRules({ engine: "agy", cwd, homeDir }).rules.map((r) => r.name)).toEqual(["style"]);
		});
	});

	it("scans and edits pi global and project instruction files", () => {
		withTempSandbox(({ homeDir, cwd, agentDir }) => {
			writeFileSync(join(agentDir, "AGENTS.md"), "# Pi Global\n", "utf8");
			writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), "# Append System\n", "utf8");
			writeFileSync(join(cwd, "AGENTS.md"), "# Project AGENTS\n", "utf8");

			const state = listEngineRules({ engine: "pi", cwd, homeDir, agentDir });
			expect(state.primaryFile.name).toBe("AGENTS.md");
			expect(state.primaryFile.exists).toBe(true);
			expect(state.rules.map((r) => `${r.scope}:${r.fileName}`)).toEqual([
				"project:AGENTS.md",
				"global:APPEND_SYSTEM.md",
			]);

			const readAppend = readEngineRule({
				engine: "pi",
				cwd,
				homeDir,
				agentDir,
				scope: "global",
				name: "APPEND_SYSTEM",
			});
			expect(readAppend.ok).toBe(true);
			expect(readAppend.content).toContain("# Append System");

			const badName = saveEngineRule({
				engine: "pi",
				cwd,
				homeDir,
				agentDir,
				scope: "global",
				name: "../evil",
				content: "nope",
			});
			expect(badName.ok).toBe(false);
		});
	});
});
