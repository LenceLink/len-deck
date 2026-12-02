import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const serverDir = join(root, "server");
const contractsDir = join(serverDir, "contracts");
const domainsDir = join(serverDir, "domains");

const MAX_NEW_MODULE_LINES = 600;

/** 禁止被契约层及已解耦外围模块反向引用的巨型/入口模块 */
const FORBIDDEN_GOD_TARGETS = new Set([
	"server/agent-service.ts",
	"server/agent-service-daemon.ts",
	"server/index.ts",
	"server/dsh/dsh-agent-service.ts",
	"server/universal/universal-session.ts",
]);

/** 已解除对 server/agent-service.ts / server/index.ts 反向依赖的模块，禁止回流 */
const DECOUPLED_PERIPHERAL_FILES = [
	"server/dsh/dsh-agent-service.ts",
	"server/context-budget-runner.ts",
	"server/tool-host-factories.ts",
	"server/subagent-helpers.ts",
	"server/subagent-notify.ts",
	"server/control-socket.ts",
	"server/engine-service.ts",
];

function walkTsFiles(dir: string, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			walkTsFiles(full, out);
		} else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
			out.push(full);
		}
	}
	return out;
}

interface ParsedImport {
	specifier: string;
	typeOnly: boolean;
}

/** 剥离注释后提取静态 import / export ... from 语句 */
function extractImports(src: string): ParsedImport[] {
	const cleaned = src
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/\/\/[^\n]*/g, "");
	const results: ParsedImport[] = [];
	const re = /(?:^|\n)\s*(import|export)\s+(type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
	for (const match of cleaned.matchAll(re)) {
		const typeOnly = Boolean(match[2]);
		const specifier = match[3];
		results.push({ specifier, typeOnly });
	}
	return results;
}

/** 将相对路径导入解析为仓库根相对路径（统一 .js -> .ts） */
function resolveRepoImport(fromFileAbs: string, specifier: string): string | null {
	if (!specifier.startsWith(".")) return null;
	const raw = resolve(dirname(fromFileAbs), specifier);
	const tsPath = raw.replace(/\.js$/, ".ts");
	return relative(root, tsPath).replace(/\\/g, "/");
}

describe("architecture boundaries", () => {
	it("server/contracts/* 文件行数不超过 600 行且保持零运行时服务依赖", () => {
		const contractFiles = walkTsFiles(contractsDir);
		expect(contractFiles.length).toBeGreaterThan(0);

		const lineViolations: string[] = [];
		const importViolations: string[] = [];

		for (const fileAbs of contractFiles) {
			const rel = relative(root, fileAbs).replace(/\\/g, "/");
			const src = readFileSync(fileAbs, "utf8");
			const lineCount = src.split("\n").length;
			if (lineCount > MAX_NEW_MODULE_LINES) {
				lineViolations.push(`${rel}: ${lineCount} 行 (上限 ${MAX_NEW_MODULE_LINES})`);
			}

			for (const imp of extractImports(src)) {
				const target = resolveRepoImport(fileAbs, imp.specifier);
				if (target && FORBIDDEN_GOD_TARGETS.has(target)) {
					importViolations.push(`${rel} 禁止引用 ${target}`);
				}
				if (!imp.typeOnly && target && target.startsWith("server/")) {
					importViolations.push(`${rel} 禁止运行时 import ${target}（contracts 层仅允许 import type）`);
				}
			}
		}

		expect(lineViolations).toEqual([]);
		expect(importViolations).toEqual([]);
	});

	it("server/domains/* 文件行数不超过 600 行、域间不互相 import 且禁止反向引用巨型/入口模块", () => {
		const domainFiles = walkTsFiles(domainsDir);
		expect(domainFiles.length).toBeGreaterThan(0);

		const lineViolations: string[] = [];
		const importViolations: string[] = [];

		for (const fileAbs of domainFiles) {
			const rel = relative(root, fileAbs).replace(/\\/g, "/");
			const src = readFileSync(fileAbs, "utf8");
			const lineCount = src.split("\n").length;
			if (lineCount > MAX_NEW_MODULE_LINES) {
				lineViolations.push(`${rel}: ${lineCount} 行 (上限 ${MAX_NEW_MODULE_LINES})`);
			}

			for (const imp of extractImports(src)) {
				const target = resolveRepoImport(fileAbs, imp.specifier);
				if (!target) continue;
				if (FORBIDDEN_GOD_TARGETS.has(target)) {
					importViolations.push(`${rel} 禁止引用 ${target}`);
				}
				if (target.startsWith("server/domains/") && target !== rel) {
					importViolations.push(`${rel} 禁止跨 domain 引用 ${target}`);
				}
				if (target.startsWith("server/universal/")) {
					importViolations.push(`${rel} 禁止反向引用 ${target}`);
				}
			}
		}

		expect(lineViolations).toEqual([]);
		expect(importViolations).toEqual([]);
	});

	it("已解耦的外围模块与跨引擎目录禁止反向引用 agent-service / index", () => {
		const targetsToCheck = [
			...DECOUPLED_PERIPHERAL_FILES.map((rel) => join(root, rel)),
			...walkTsFiles(join(serverDir, "universal")),
			...walkTsFiles(join(serverDir, "durable")),
			join(serverDir, "agent-service.ts"),
		];

		const violations: string[] = [];
		for (const fileAbs of targetsToCheck) {
			if (!existsSync(fileAbs)) continue;
			const rel = relative(root, fileAbs).replace(/\\/g, "/");
			const src = readFileSync(fileAbs, "utf8");
			for (const imp of extractImports(src)) {
				const target = resolveRepoImport(fileAbs, imp.specifier);
				if (
					rel !== "server/agent-service.ts" &&
					(target === "server/agent-service.ts" ||
						target === "server/agent-service-daemon.ts" ||
						target === "server/index.ts")
				) {
					violations.push(`${rel} -> ${target}`);
				}
				if (
					(rel === "server/dsh/dsh-agent-service.ts" && target?.startsWith("server/universal/")) ||
					(rel === "server/agent-service.ts" && target === "server/universal/universal-attachments.ts")
				) {
					violations.push(`${rel} -> ${target} (禁止反向依赖 universal/)`);
				}
			}
		}

		expect(violations).toEqual([]);
	});
});
