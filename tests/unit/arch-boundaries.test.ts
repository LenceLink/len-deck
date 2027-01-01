import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ENGINE_IDS } from "../../server/engine-catalog.js";
import { countEffectiveCodeLines } from "../helpers/effective-lines.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const serverDir = join(root, "server");
const contractsDir = join(serverDir, "contracts");
const domainsDir = join(serverDir, "domains");
const routesDir = join(serverDir, "routes");

const webSrcDir = join(root, "web", "src");

const MAX_NEW_MODULE_LINES = 600;
/** web/src 普通单文件硬上限（600 行起仅 warn 提醒，超过 800 行阻断 CI，避免小改动被逐行卡死） */
const MAX_WEB_NEW_MODULE_HARD_LINES = 800;

/** 存量超标前端文件硬上限：零缓冲（冻结当前有效行数，只降不升） */
function legacyHardLimit(baseline: number): number {
	return baseline;
}

/** 存量后端巨型文件硬上限：零缓冲（冻结当前有效行数，只降不升） */
function legacyServerHardLimit(baseline: number): number {
	return baseline;
}

/** 禁止被前端子模块反向引用的顶层入口/巨型组件 */
const FORBIDDEN_FRONTEND_GOD_TARGETS = new Set([
	"web/src/App.tsx",
	"web/src/use-chat.ts",
	"web/src/components/SettingsModal.tsx",
	"web/src/components/LeftPanel.tsx",
]);

/** 尚未拆完的存量超标前端文件有效代码行数基线（排除空行与注释，只降不升） */
const LEGACY_FRONTEND_LINE_BASELINE: Record<string, number> = {
	"web/src/App.tsx": 1794,
	"web/src/components/BarItem.tsx": 1163,
	"web/src/components/ChatInput.tsx": 1296,
	"web/src/components/DeviceCenter.tsx": 823,
	"web/src/components/DeviceExecutionSettings.tsx": 855,
	"web/src/components/DeviceGroupManager.tsx": 730,
	"web/src/components/DirectoryBrowser.tsx": 1171,
	"web/src/components/FilePreview.tsx": 1387,
	"web/src/components/GlobalSearchModal.tsx": 789,
	"web/src/components/GroupConversation.tsx": 955,
	"web/src/components/GroupDeliveries.tsx": 606,
	"web/src/components/GroupIntegration.tsx": 810,
	"web/src/components/GroupWebhooks.tsx": 827,
	"web/src/components/LeftPanel.tsx": 1224,
	"web/src/components/LocalBots.tsx": 683,
	"web/src/components/McpServersPanel.tsx": 1031,
	"web/src/components/Message.tsx": 1483,
	"web/src/components/MessageList.tsx": 1278,
	"web/src/components/MessageListStatusCards.tsx": 641,
	"web/src/components/ModelConfigModal.tsx": 1625,
	"web/src/components/PresetShareModal.tsx": 891,
	"web/src/components/PromptTemplates.tsx": 849,
	"web/src/components/QuickAskPopover.tsx": 802,
	"web/src/components/RightPanel.tsx": 1181,
	"web/src/components/SCMPanel.tsx": 1660,
	"web/src/components/SchedulerPanel.tsx": 761,
	"web/src/components/SettingsModal.tsx": 1525,
	"web/src/components/SubagentInspectorView.tsx": 667,
	"web/src/components/TerminalPanel.tsx": 1130,
	"web/src/components/TopBar.tsx": 1386,
	"web/src/components/canvas/CanvasNodeCard.tsx": 776,
	"web/src/components/canvas/CanvasNodeDrawer.tsx": 1041,
	"web/src/components/canvas/CanvasStudio.tsx": 1446,
	"web/src/components/canvas/CanvasTypes.ts": 997,
	"web/src/components/use-chat-scroll.ts": 651,
	"web/src/file-diff.ts": 654,
	"web/src/plugin-host.ts": 1112,
	"web/src/ui-slots.ts": 826,
	"web/src/use-chat.ts": 886,
};

/** 单文件全局样式表有效代码行数冻结基线（排除空行与注释，精确零缓冲，只降不升；新增样式一律落到 web/src/styles/<domain>.css） */
const STYLES_CSS_LINE_BASELINE = 32;

/** 尚未拆完的存量超标后端核心文件有效代码行数基线（排除空行与注释，只降不升，每完成一个 4.x 子步同步下调） */
const LEGACY_SERVER_LINE_BASELINE: Record<string, number> = {
	"server/agent-service.ts": 7680,
	"server/universal/universal-session.ts": 4257,
	"server/dsh/dsh-agent-service.ts": 4848,
	"server/index.ts": 1061,
	"server/agent-service-daemon.ts": 1645,
	"server/plugins.ts": 3983,
	"server/device-center/hub.ts": 3221,
};

/** 存量超标 domain 文件有效代码行数基线（当前全部 domain 有效代码均 <= 600 行，保持空表） */
const LEGACY_DOMAIN_LINE_BASELINE: Record<string, number> = {};

/** Stage B2 新抽出的 UniversalSession 协作者（显式白名单，统一受行数/反向依赖/AGY 边界约束） */
const STAGE_B2_UNIVERSAL_FILES = [
	"server/universal/universal-model-controller.ts",
	"server/universal/universal-interaction.ts",
	"server/universal/universal-conv-ops.ts",
	"server/universal/universal-history-ops.ts",
	"server/universal/universal-settings-ops.ts",
	"server/universal/universal-scm-commit.ts",
	"server/universal/universal-subagent-helpers.ts",
	"server/universal/universal-subagents.ts",
];

/** 纯通用协作者：不得依赖任何 agy-* 模块，也不得出现 AGY 专属宿主字段 */
const STAGE_B2_PURE_UNIVERSAL_FILES = [
	"server/universal/universal-model-controller.ts",
	"server/universal/universal-interaction.ts",
	"server/universal/universal-subagent-helpers.ts",
	"server/universal/universal-subagents.ts",
];

/** 全目录 server/universal/ AGY 依赖棘轮基线（只降不升；新增文件默认必须为 0） */
const STAGE_B2_UNIVERSAL_AGY_BASELINE: Record<string, { agyImports: number; agyFields: number }> = {
	"server/universal/agy/agy-bg-tasks.ts": { agyImports: 2, agyFields: 0 },
	"server/universal/agy/agy-interaction.ts": { agyImports: 1, agyFields: 0 },
	"server/universal/agy/agy-session-adapter.ts": { agyImports: 8, agyFields: 11 },
	"server/universal/agy/agy-session-helpers.ts": { agyImports: 2, agyFields: 21 },
	"server/universal/agy/agy-session-hooks.ts": { agyImports: 2, agyFields: 5 },
	"server/universal/agy/agy-session-sync.ts": { agyImports: 1, agyFields: 0 },
	"server/universal/agy/agy-side-effects.ts": { agyImports: 3, agyFields: 0 },
	"server/universal/agy/agy-state-mapper.ts": { agyImports: 1, agyFields: 0 },
	"server/universal/agy/agy-wakeup-sync.ts": { agyImports: 3, agyFields: 5 },
	"server/universal/driver-session-hooks.ts": { agyImports: 1, agyFields: 0 },
	"server/universal/drivers/agy-acp.ts": { agyImports: 3, agyFields: 0 },
	"server/universal/drivers/agy-native-media.ts": { agyImports: 1, agyFields: 0 },
	"server/universal/drivers/agy-native-models.ts": { agyImports: 1, agyFields: 0 },
	"server/universal/drivers/agy-native.ts": { agyImports: 10, agyFields: 0 },
	"server/universal/drivers/agy.ts": { agyImports: 1, agyFields: 0 },
	"server/universal/index.ts": { agyImports: 4, agyFields: 0 },
	"server/universal/session-store.ts": { agyImports: 1, agyFields: 0 },
	"server/universal/universal-history-ops.ts": { agyImports: 1, agyFields: 8 },
	"server/universal/universal-prompt-runner.ts": { agyImports: 2, agyFields: 0 },
	"server/universal/universal-prompt-sink.ts": { agyImports: 4, agyFields: 0 },
	"server/universal/universal-prompt-types.ts": { agyImports: 1, agyFields: 0 },
	"server/universal/universal-scm-commit.ts": { agyImports: 1, agyFields: 0 },
	"server/universal/universal-session-list.ts": { agyImports: 1, agyFields: 0 },
	"server/universal/universal-session.ts": { agyImports: 7, agyFields: 10 },
	"server/universal/universal-settings-ops.ts": { agyImports: 1, agyFields: 0 },
	"server/universal/universal-turn-post-effects.ts": { agyImports: 1, agyFields: 0 },
};

/** 除 universal-session.ts 外显式允许持有迁移额度的新协作者（其余新文件必须为 0） */
const STAGE_B2_AGY_MIGRATION_ALLOWED = new Set([
	"server/universal/universal-history-ops.ts",
	"server/universal/universal-settings-ops.ts",
	"server/universal/universal-scm-commit.ts",
]);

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
	"server/tool-host-factories.ts",
	"server/subagent-helpers.ts",
	"server/subagent-notify.ts",
	"server/control-socket.ts",
	"server/engine-service.ts",
];

/** 禁止直连跨引擎实现目录（universal / durable / dsh）的共享与 Pi 核心模块 */
const CROSS_ENGINE_ISOLATED_FILES = [
	"server/agent-service.ts",
	"server/client-state.ts",
	"server/settings-service.ts",
	"server/unified-sessions-bootstrap.ts",
	"server/engine-probe.ts",
	"server/model-admin.ts",
];

function walkSourceFiles(dir: string, exts = [".ts"], out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			walkSourceFiles(full, exts, out);
		} else if (entry.isFile() && exts.some((ext) => entry.name.endsWith(ext)) && !entry.name.endsWith(".d.ts")) {
			out.push(full);
		}
	}
	return out;
}

function walkTsFiles(dir: string, out: string[] = []): string[] {
	return walkSourceFiles(dir, [".ts"], out);
}

interface ParsedImport {
	specifier: string;
	typeOnly: boolean;
}

/** 剥离注释后提取静态 import / export ... from、动态 import("...") 与内联类型 import("...").Type */
function extractImports(src: string): ParsedImport[] {
	const cleaned = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
	const results: ParsedImport[] = [];
	const staticRe = /(?:^|\n)\s*(import|export)\s+(type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
	for (const match of cleaned.matchAll(staticRe)) {
		const typeOnly = Boolean(match[2]);
		const specifier = match[3];
		results.push({ specifier, typeOnly });
	}
	// 补齐动态 import("...") 与内联类型 import("./...").Type 解析盲区
	const callRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)(\s*\.)?/g;
	for (const match of cleaned.matchAll(callRe)) {
		const specifier = match[1];
		const typeOnly = Boolean(match[2]);
		results.push({ specifier, typeOnly });
	}
	return results;
}

/** 将相对路径导入解析为仓库根相对路径（统一 .js -> .ts，支持无后缀 .ts/.tsx 自动匹配） */
function resolveRepoImport(fromFileAbs: string, specifier: string): string | null {
	if (!specifier.startsWith(".")) return null;
	const raw = resolve(dirname(fromFileAbs), specifier);
	if (raw.endsWith(".js")) {
		return relative(root, raw.replace(/\.js$/, ".ts")).replace(/\\/g, "/");
	}
	for (const candidate of [raw, `${raw}.ts`, `${raw}.tsx`, join(raw, "index.ts"), join(raw, "index.tsx")]) {
		if (existsSync(candidate)) {
			return relative(root, candidate).replace(/\\/g, "/");
		}
	}
	return relative(root, raw).replace(/\\/g, "/");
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
			const lineCount = countEffectiveCodeLines(src);
			const domainLimit = LEGACY_DOMAIN_LINE_BASELINE[rel] ?? MAX_NEW_MODULE_LINES;
			if (lineCount > domainLimit) {
				lineViolations.push(`${rel}: ${lineCount} 行 (上限 ${domainLimit})`);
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
			const lineCount = countEffectiveCodeLines(src);
			const domainLimit = LEGACY_DOMAIN_LINE_BASELINE[rel] ?? MAX_NEW_MODULE_LINES;
			if (lineCount > domainLimit) {
				lineViolations.push(`${rel}: ${lineCount} 行 (上限 ${domainLimit})`);
			}

			for (const imp of extractImports(src)) {
				const target = resolveRepoImport(fileAbs, imp.specifier);
				if (!target) continue;
				if (FORBIDDEN_GOD_TARGETS.has(target)) {
					importViolations.push(`${rel} 禁止引用 ${target}`);
				}
				const domainName = (p: string) => {
					const rest = p.slice("server/domains/".length);
					const slash = rest.indexOf("/");
					return slash >= 0 ? rest.slice(0, slash) : rest.replace(/\.tsx?$/, "");
				};
				if (target.startsWith("server/domains/") && domainName(target) !== domainName(rel)) {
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

	it("server/domains/session-core/room-hub-{core,types}.ts 零引擎依赖（禁引用 agent-service* / universal / dsh / index）", () => {
		const targets = ["domains/session-core/room-hub-core.ts", "domains/session-core/room-hub-types.ts"];
		const violations: string[] = [];
		for (const sub of targets) {
			const fileAbs = join(serverDir, sub);
			expect(existsSync(fileAbs), `${sub} 必须存在`).toBe(true);
			const src = readFileSync(fileAbs, "utf8");
			for (const imp of extractImports(src)) {
				const target = resolveRepoImport(fileAbs, imp.specifier);
				if (!target) continue;
				if (
					target.startsWith("server/agent-service") ||
					target.startsWith("server/universal/") ||
					target.startsWith("server/dsh/") ||
					target === "server/index.ts"
				) {
					violations.push(`${sub} -> ${target}`);
				}
			}
		}
		expect(violations).toEqual([]);
	});

	it("server/protocol/* 协议域文件行数不超过 600 行、纯类型且禁止反向引用巨型/入口模块", () => {
		const protocolDir = join(serverDir, "protocol");
		const protocolFiles = walkTsFiles(protocolDir);
		expect(protocolFiles.length).toBeGreaterThan(0);

		const lineViolations: string[] = [];
		const runtimeViolations: string[] = [];
		const importViolations: string[] = [];

		for (const fileAbs of protocolFiles) {
			const rel = relative(root, fileAbs).replace(/\\/g, "/");
			const src = readFileSync(fileAbs, "utf8");
			const lineCount = countEffectiveCodeLines(src);
			const domainLimit = LEGACY_DOMAIN_LINE_BASELINE[rel] ?? MAX_NEW_MODULE_LINES;
			if (lineCount > domainLimit) {
				lineViolations.push(`${rel}: ${lineCount} 行 (上限 ${domainLimit})`);
			}

			// 协议域必须是纯类型：只允许 export type / export interface / import type。
			for (const match of src.matchAll(/^export\s+(?!type\b|interface\b)(?:declare\s+)?(\w+)/gm)) {
				runtimeViolations.push(`${rel} 出现运行时导出 ${match[1]}`);
			}
			if (/^(?:const|let|var|function|class|enum)\s/m.test(src)) {
				runtimeViolations.push(`${rel} 出现顶层运行时声明`);
			}

			for (const imp of extractImports(src)) {
				const target = resolveRepoImport(fileAbs, imp.specifier);
				if (!target) continue;
				if (FORBIDDEN_GOD_TARGETS.has(target)) {
					importViolations.push(`${rel} 禁止引用 ${target}`);
				}
				if (target.startsWith("server/universal/") || target.startsWith("server/dsh/")) {
					importViolations.push(`${rel} 禁止反向引用 ${target}`);
				}
				if (!imp.typeOnly && target.startsWith("server/")) {
					importViolations.push(`${rel} 禁止运行时 import ${target}（协议层仅允许 import type）`);
				}
			}
		}

		expect(lineViolations).toEqual([]);
		expect(runtimeViolations).toEqual([]);
		expect(importViolations).toEqual([]);
	});

	it("server/protocol.ts 是纯类型汇聚出口（只 re-export server/protocol/*）", () => {
		const src = readFileSync(join(serverDir, "protocol.ts"), "utf8");
		const lines = src
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => line !== "" && !line.startsWith("*") && !line.startsWith("/*") && !line.startsWith("//"));
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) {
			expect(line, `protocol.ts 只允许 type-only re-export，发现：${line}`).toMatch(
				/^export\s+type\s+\*\s+from\s+"\.\/protocol\/[a-z0-9-]+\.js";$/,
			);
		}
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
				if (rel === "server/agent-service.ts" && target === "server/agent-service-daemon.ts") {
					violations.push(`${rel} -> ${target} (禁止与 daemon 双向循环引用)`);
				}
				if (rel === "server/dsh/dsh-agent-service.ts" && target?.startsWith("server/universal/")) {
					violations.push(`${rel} -> ${target} (禁止反向依赖 universal/)`);
				}
			}
		}

		expect(violations).toEqual([]);
	});

	it("server/routes/* 文件行数不超过 600 行且禁止反向引用入口或引擎内部实现", () => {
		const routeFiles = walkTsFiles(routesDir);
		expect(routeFiles.length).toBeGreaterThan(0);

		const lineViolations: string[] = [];
		const importViolations: string[] = [];

		for (const fileAbs of routeFiles) {
			const rel = relative(root, fileAbs).replace(/\\/g, "/");
			const src = readFileSync(fileAbs, "utf8");
			const lineCount = countEffectiveCodeLines(src);
			const domainLimit = LEGACY_DOMAIN_LINE_BASELINE[rel] ?? MAX_NEW_MODULE_LINES;
			if (lineCount > domainLimit) {
				lineViolations.push(`${rel}: ${lineCount} 行 (上限 ${domainLimit})`);
			}
			for (const imp of extractImports(src)) {
				const target = resolveRepoImport(fileAbs, imp.specifier);
				if (!target) continue;
				if (FORBIDDEN_GOD_TARGETS.has(target)) {
					importViolations.push(`${rel} 禁止反向引用 ${target}`);
				}
				if (
					target.startsWith("server/universal/") ||
					target.startsWith("server/durable/") ||
					target.startsWith("server/dsh/")
				) {
					importViolations.push(`${rel} 禁止直连跨引擎目录 ${target}`);
				}
			}
		}

		expect(lineViolations).toEqual([]);
		expect(importViolations).toEqual([]);
	});

	it("共享模块与 Pi 核心禁止直连跨引擎目录（universal / durable / dsh）", () => {
		const violations: string[] = [];
		for (const rel of CROSS_ENGINE_ISOLATED_FILES) {
			const fileAbs = join(root, rel);
			if (!existsSync(fileAbs)) continue;
			const src = readFileSync(fileAbs, "utf8");
			for (const imp of extractImports(src)) {
				const target = resolveRepoImport(fileAbs, imp.specifier);
				if (!target) continue;
				if (
					target.startsWith("server/universal/") ||
					target.startsWith("server/durable/") ||
					target.startsWith("server/dsh/")
				) {
					violations.push(`${rel} -> ${target}`);
				}
			}
		}
		expect(violations).toEqual([]);
	});

	it("extractImports 覆盖静态 import/export、动态 import() 与内联类型 import().Type", () => {
		const sample = [
			'import { a } from "./a";',
			'import type { B } from "./b";',
			'export { c } from "./c";',
			'const d = await import("./d");',
			'type E = import("./e").Foo;',
		].join("\n");
		expect(extractImports(sample)).toEqual([
			{ specifier: "./a", typeOnly: false },
			{ specifier: "./b", typeOnly: true },
			{ specifier: "./c", typeOnly: false },
			{ specifier: "./d", typeOnly: false },
			{ specifier: "./e", typeOnly: true },
		]);
	});

	it("前端子目录（chat / hooks / settings / left-panel / scm / topbar / right-panel / tool-inspector / tool-call / chat-input）禁止反向引用顶层入口且行数 <= 600", () => {
		const guardedDirs = [
			join(webSrcDir, "chat"),
			join(webSrcDir, "hooks"),
			join(webSrcDir, "components", "settings"),
			join(webSrcDir, "components", "left-panel"),
			join(webSrcDir, "components", "scm"),
			join(webSrcDir, "components", "topbar"),
			join(webSrcDir, "components", "right-panel"),
			join(webSrcDir, "components", "tool-inspector"),
			join(webSrcDir, "components", "tool-call"),
			join(webSrcDir, "components", "chat-input"),
		];
		const files = guardedDirs.flatMap((d) => walkSourceFiles(d, [".ts", ".tsx"]));
		expect(files.length).toBeGreaterThan(0);

		const lineViolations: string[] = [];
		const importViolations: string[] = [];

		for (const fileAbs of files) {
			const rel = relative(root, fileAbs).replace(/\\/g, "/");
			const src = readFileSync(fileAbs, "utf8");
			const lineCount = countEffectiveCodeLines(src);
			const domainLimit = LEGACY_DOMAIN_LINE_BASELINE[rel] ?? MAX_NEW_MODULE_LINES;
			if (lineCount > domainLimit) {
				lineViolations.push(`${rel}: ${lineCount} 行 (上限 ${domainLimit})`);
			}
			for (const imp of extractImports(src)) {
				const target = resolveRepoImport(fileAbs, imp.specifier);
				if (target && FORBIDDEN_FRONTEND_GOD_TARGETS.has(target)) {
					importViolations.push(`${rel} 禁止反向引用 ${target}`);
				}
			}
		}

		expect(lineViolations).toEqual([]);
		expect(importViolations).toEqual([]);
	});

	it("web/src 单文件不超过 800 行（600 行起提醒），存量超标文件不超过基线缓冲", () => {
		const allWebFiles = walkSourceFiles(webSrcDir, [".ts", ".tsx"]);
		expect(allWebFiles.length).toBeGreaterThan(0);

		const violations: string[] = [];
		const warnings: string[] = [];
		for (const fileAbs of allWebFiles) {
			const rel = relative(root, fileAbs).replace(/\\/g, "/");
			const lineCount = countEffectiveCodeLines(readFileSync(fileAbs, "utf8"));
			const baseline = LEGACY_FRONTEND_LINE_BASELINE[rel];
			if (baseline !== undefined) {
				const hardLimit = legacyHardLimit(baseline);
				if (lineCount > hardLimit) {
					violations.push(`${rel}: ${lineCount} 行超过存量硬上限 ${hardLimit} 行（基线 ${baseline}）`);
				} else if (lineCount > baseline) {
					warnings.push(`${rel}: ${lineCount} 行（基线 ${baseline}，缓冲上限 ${hardLimit}）`);
				}
			} else if (lineCount > MAX_WEB_NEW_MODULE_HARD_LINES) {
				violations.push(`${rel}: ${lineCount} 行超过新文件硬上限 ${MAX_WEB_NEW_MODULE_HARD_LINES} 行`);
			} else if (lineCount > MAX_NEW_MODULE_LINES) {
				warnings.push(
					`${rel}: ${lineCount} 行（建议 <= ${MAX_NEW_MODULE_LINES}，硬上限 ${MAX_WEB_NEW_MODULE_HARD_LINES}）`,
				);
			}
		}

		if (warnings.length > 0) {
			console.warn(`[arch-boundaries] web/src 行数提醒：\n${warnings.join("\n")}`);
		}
		expect(violations).toEqual([]);
	});

	it("web/src/styles.css 行数不超过冻结基线（STYLES_CSS_LINE_BASELINE 零缓冲）", () => {
		const rel = "web/src/styles.css";
		const fileAbs = join(root, rel);
		expect(existsSync(fileAbs), `${rel} 必须存在`).toBe(true);
		const lineCount = countEffectiveCodeLines(readFileSync(fileAbs, "utf8"), "css");
		expect(
			lineCount,
			`${rel}: 有效样式 ${lineCount} 行超过冻结基线 ${STYLES_CSS_LINE_BASELINE} 行（零缓冲；新增样式请落 web/src/styles/<domain>.css）`,
		).toBeLessThanOrEqual(STYLES_CSS_LINE_BASELINE);
	});

	it("web/src/use-chat.ts 禁止作为 barrel 被除 App.tsx 外的业务模块导入", () => {
		const allWebFiles = walkSourceFiles(webSrcDir, [".ts", ".tsx"]);
		const allowed = new Set(["web/src/App.tsx", "web/src/use-chat.ts"]);
		const violations: string[] = [];
		for (const fileAbs of allWebFiles) {
			const rel = relative(root, fileAbs).replace(/\\/g, "/");
			if (allowed.has(rel)) continue;
			const src = readFileSync(fileAbs, "utf8");
			for (const imp of extractImports(src)) {
				const resolved = resolveRepoImport(fileAbs, imp.specifier);
				if (resolved === "web/src/use-chat.ts") {
					violations.push(`${rel} -> ${resolved}（类型请走 chat/chat-types，存储请走 chat/chat-storage）`);
				}
			}
		}
		expect(violations).toEqual([]);
	});

	it("存量后端巨型文件不超过行数基线缓冲（LEGACY_SERVER_LINE_BASELINE）", () => {
		const violations: string[] = [];
		const warnings: string[] = [];
		for (const [rel, baseline] of Object.entries(LEGACY_SERVER_LINE_BASELINE)) {
			const fileAbs = join(root, rel);
			if (!existsSync(fileAbs)) continue;
			const lineCount = countEffectiveCodeLines(readFileSync(fileAbs, "utf8"));
			const hardLimit = legacyServerHardLimit(baseline);
			if (lineCount > hardLimit) {
				violations.push(`${rel}: ${lineCount} 行超过存量硬上限 ${hardLimit} 行（基线 ${baseline}）`);
			} else if (lineCount > baseline) {
				warnings.push(`${rel}: ${lineCount} 行（基线 ${baseline}，缓冲上限 ${hardLimit}）`);
			}
		}
		if (warnings.length > 0) {
			console.warn(`[arch-boundaries] server 存量行数提醒：\n${warnings.join("\n")}`);
		}
		expect(violations).toEqual([]);
	});

	it("Stage B1 守卫：universal-turn-finalizer.ts 零 agy-* 依赖且不含 agyHost，post-effects 不依赖 agy-session-adapter", () => {
		const rel = "server/universal/universal-turn-finalizer.ts";
		const fileAbs = join(root, rel);
		const src = readFileSync(fileAbs, "utf8");
		const violations: string[] = [];
		for (const imp of extractImports(src)) {
			const resolved = resolveRepoImport(fileAbs, imp.specifier);
			if (resolved && /\/agy-[^/]+$/.test(resolved)) {
				violations.push(`${rel} 禁止 import ${resolved}`);
			}
		}
		if (/\bagyHost\b/.test(src)) {
			violations.push(`${rel} 禁止出现 agyHost，请通过通用 hookHost/DriverSessionHooks 调用`);
		}
		const postEffectsRel = "server/universal/universal-turn-post-effects.ts";
		const postEffectsAbs = join(root, postEffectsRel);
		const postEffectsSrc = readFileSync(postEffectsAbs, "utf8");
		for (const imp of extractImports(postEffectsSrc)) {
			const resolved = resolveRepoImport(postEffectsAbs, imp.specifier);
			if (resolved === "server/universal/agy/agy-session-adapter.ts") {
				violations.push(`${postEffectsRel} 禁止 import ${resolved}，通用标题同步须直接操作 DriverHookHost`);
			}
		}
		expect(violations).toEqual([]);
	});

	it("Stage B1 守卫：driver-session-hooks.ts 的 DriverSessionHooks 接口零引擎名", () => {
		const rel = "server/universal/driver-session-hooks.ts";
		const src = readFileSync(join(root, rel), "utf8");
		const ifaceMatch = src.match(/export interface DriverSessionHooks\s*\{[\s\S]*?\n\}/);
		expect(ifaceMatch, `${rel} 必须导出 DriverSessionHooks 接口`).toBeTruthy();
		// 剥离注释后检查整个接口定义，禁止任何 agy 引擎命名回流
		const ifaceCode = ifaceMatch![0].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
		expect(ifaceCode, "DriverSessionHooks 接口体不得出现引擎专属命名 (agy)").not.toMatch(/agy/i);
	});

	it("Stage B1 守卫：server/universal/ 禁止使用 new Proxy 包装 sink", () => {
		const universalDir = join(serverDir, "universal");
		const violations: string[] = [];
		for (const fileAbs of walkSourceFiles(universalDir, [".ts"])) {
			const rel = relative(root, fileAbs).replace(/\\/g, "/");
			const src = readFileSync(fileAbs, "utf8")
				.replace(/\/\*[\s\S]*?\*\//g, "")
				.replace(/\/\/[^\n]*/g, "");
			if (/\bnew\s+Proxy\s*\(/.test(src)) {
				violations.push(`${rel} 禁止使用 new Proxy(...)，请改用显式委托类 ScopedAgentEventSink`);
			}
		}
		expect(violations).toEqual([]);
	});
	it("Stage B2 守卫：8 个新抽出的 universal 协作者文件行数 <= 600", () => {
		const violations: string[] = [];
		for (const rel of STAGE_B2_UNIVERSAL_FILES) {
			const fileAbs = join(root, rel);
			expect(existsSync(fileAbs), `${rel} 必须存在`).toBe(true);
			const lineCount = countEffectiveCodeLines(readFileSync(fileAbs, "utf8"));
			if (lineCount > MAX_NEW_MODULE_LINES) {
				violations.push(`${rel}: ${lineCount} 行 (上限 ${MAX_NEW_MODULE_LINES})`);
			}
		}
		expect(violations).toEqual([]);
	});

	it("Stage B2 守卫：新协作者禁止反向 import universal-session.ts（含 type-only）", () => {
		const violations: string[] = [];
		for (const rel of STAGE_B2_UNIVERSAL_FILES) {
			const fileAbs = join(root, rel);
			for (const imp of extractImports(readFileSync(fileAbs, "utf8"))) {
				const target = resolveRepoImport(fileAbs, imp.specifier);
				if (target === "server/universal/universal-session.ts") {
					violations.push(`${rel} 禁止反向 import ${target}`);
				}
			}
		}
		expect(violations).toEqual([]);
	});

	it("Stage B2 守卫：纯协作者零 agy-* 依赖且不含 AGY 专属字段", () => {
		const violations: string[] = [];
		const agyFieldRe = /\b(?:agyBgTasks|agyWatchers|agyOneShotTimers|agyRollbackSyncSuppressed|agyHost)\b/;
		for (const rel of STAGE_B2_PURE_UNIVERSAL_FILES) {
			const fileAbs = join(root, rel);
			const src = readFileSync(fileAbs, "utf8");
			for (const imp of extractImports(src)) {
				const target = resolveRepoImport(fileAbs, imp.specifier) ?? imp.specifier;
				if (/\/agy-[^/]+$/.test(target)) {
					violations.push(`${rel} 禁止 import ${target}`);
				}
			}
			const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
			const match = code.match(agyFieldRe);
			if (match) {
				violations.push(`${rel} 禁止出现 AGY 专属字段 ${match[0]}`);
			}
		}
		expect(violations).toEqual([]);
	});

	it("Stage B2 守卫：server/universal/ 全目录 AGY 依赖棘轮只降不升（新文件默认 0；仅显式登记的 Stage F2 拆层模块豁免域内互引）", () => {
		const universalDir = join(serverDir, "universal");
		const agyFieldRe = /\b(?:agyBgTasks|agyWatchers|agyOneShotTimers|agyRollbackSyncSuppressed|agyHost)\b/g;
		// 显式白名单：仅限 Stage F2 拆分涉及的 AGY 入口与 11 个域内协作者，防止任意新文件绕过棘轮
		const stageF2AgySplitAllowlist = new Set([
			"server/universal/drivers/agy-acp.ts",
			"server/universal/drivers/agy-acp-protocol.ts",
			"server/universal/drivers/agy-acp-hooks.ts",
			"server/universal/drivers/agy-acp-history.ts",
			"server/universal/drivers/agy-acp-steer.ts",
			"server/universal/drivers/agy-acp-ephemeral.ts",
			"server/universal/drivers/agy-native.ts",
			"server/universal/drivers/agy-native-stream.ts",
			"server/universal/drivers/agy-native-config.ts",
			"server/universal/drivers/agy-native-revert.ts",
			"server/universal/agy/agy-session-sync.ts",
			"server/universal/agy/agy-transcript-reader.ts",
			"server/universal/agy/agy-transcript-metrics.ts",
			"server/universal/agy/agy-transcript-wakeup.ts",
		]);
		const files = walkSourceFiles(universalDir, [".ts"]);
		expect(files.length).toBeGreaterThan(0);
		const violations: string[] = [];
		let totalRatchetImports = 0;
		let totalFields = 0;
		for (const fileAbs of files) {
			const rel = relative(root, fileAbs).replace(/\\/g, "/");
			const src = readFileSync(fileAbs, "utf8");
			const inF2Split = stageF2AgySplitAllowlist.has(rel);
			let agyImports = 0;
			for (const imp of extractImports(src)) {
				const target = resolveRepoImport(fileAbs, imp.specifier);
				if (target && /\/agy-[^/]+$/.test(target)) agyImports++;
			}
			const cleaned = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
			const agyFields = (cleaned.match(agyFieldRe) ?? []).length;
			totalFields += agyFields;
			if (!inF2Split) totalRatchetImports += agyImports;
			const baseline = STAGE_B2_UNIVERSAL_AGY_BASELINE[rel];
			if (!baseline) {
				if ((!inF2Split && agyImports > 0) || agyFields > 0) {
					violations.push(`${rel} 未登记基线但出现 AGY 依赖 (import=${agyImports}, field=${agyFields})`);
				}
				continue;
			}
			if ((!inF2Split && agyImports > baseline.agyImports) || agyFields > baseline.agyFields) {
				violations.push(
					`${rel} AGY 依赖回涨 (import ${agyImports}>${baseline.agyImports} 或 field ${agyFields}>${baseline.agyFields})`,
				);
			}
			if (STAGE_B2_UNIVERSAL_FILES.includes(rel)) {
				if (!STAGE_B2_AGY_MIGRATION_ALLOWED.has(rel) && (agyImports > 0 || agyFields > 0)) {
					violations.push(`${rel} 非迁移白名单新协作者必须保持零 AGY 依赖`);
				}
			}
		}
		const baselineRatchetImports = Object.entries(STAGE_B2_UNIVERSAL_AGY_BASELINE)
			.filter(([rel]) => !stageF2AgySplitAllowlist.has(rel))
			.reduce((sum, [, v]) => sum + v.agyImports, 0);
		const baselineTotalFields = Object.values(STAGE_B2_UNIVERSAL_AGY_BASELINE).reduce((sum, v) => sum + v.agyFields, 0);
		if (totalRatchetImports > baselineRatchetImports) {
			violations.push(`AGY import 总量回涨 (${totalRatchetImports} > ${baselineRatchetImports})`);
		}
		if (totalFields > baselineTotalFields) {
			violations.push(`AGY 字段总量回涨 (${totalFields} > ${baselineTotalFields})`);
		}
		expect(violations).toEqual([]);
	});

	it("Stage E 守卫：multi-engine.ts / multi-engine-merge.ts / engine-routing-table.ts 零引擎名硬编码且受行数与单向依赖约束", () => {
		const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const engineLiteralRe = new RegExp(`["'\`](?:${ENGINE_IDS.map(escapeRe).join("|")})["'\`]`, "g");
		const violations: string[] = [];

		// 1. multi-engine.ts 行数上限 + 零引擎名硬编码
		const multiEngineRel = "server/multi-engine.ts";
		const multiEngineSrc = readFileSync(join(root, multiEngineRel), "utf8");
		const multiEngineLines = countEffectiveCodeLines(multiEngineSrc);
		if (multiEngineLines > 1200) {
			violations.push(`${multiEngineRel}: 有效代码 ${multiEngineLines} 行超过 Stage E 上限 1200 行`);
		}
		const multiEngineCleaned = multiEngineSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
		const multiEngineLiterals = multiEngineCleaned.match(engineLiteralRe);
		if (multiEngineLiterals) {
			violations.push(`${multiEngineRel} 禁止引擎名硬编码：${multiEngineLiterals.join(", ")}`);
		}

		// 2. multi-engine-merge.ts 行数 <= 600 + 零反向引用 multi-engine.ts + 零引擎名硬编码
		const mergeRel = "server/multi-engine-merge.ts";
		const mergeAbs = join(root, mergeRel);
		expect(existsSync(mergeAbs), `${mergeRel} 必须存在`).toBe(true);
		const mergeSrc = readFileSync(mergeAbs, "utf8");
		const mergeLines = countEffectiveCodeLines(mergeSrc);
		if (mergeLines > MAX_NEW_MODULE_LINES) {
			violations.push(`${mergeRel}: 有效代码 ${mergeLines} 行超过上限 ${MAX_NEW_MODULE_LINES}`);
		}
		for (const imp of extractImports(mergeSrc)) {
			const target = resolveRepoImport(mergeAbs, imp.specifier);
			if (target === "server/multi-engine.ts") {
				violations.push(`${mergeRel} 禁止反向 import ${target}`);
			}
		}
		const mergeCleaned = mergeSrc.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
		const mergeLiterals = mergeCleaned.match(engineLiteralRe);
		if (mergeLiterals) {
			violations.push(`${mergeRel} 禁止引擎名硬编码：${mergeLiterals.join(", ")}`);
		}

		// 3. engine-routing-table.ts 零引擎名硬编码（行数与跨 domain 隔离已由 domains 守卫覆盖）
		const routingRel = "server/domains/engine-routing-table.ts";
		const routingAbs = join(root, routingRel);
		expect(existsSync(routingAbs), `${routingRel} 必须存在`).toBe(true);
		const routingCleaned = readFileSync(routingAbs, "utf8")
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/\/\/[^\n]*/g, "");
		const routingLiterals = routingCleaned.match(engineLiteralRe);
		if (routingLiterals) {
			violations.push(`${routingRel} 禁止引擎名硬编码：${routingLiterals.join(", ")}`);
		}

		expect(violations).toEqual([]);
	});
});

describe("Stage F1：ACP 内核分层与 CodeBuddy 收编守卫", () => {
	it("ACP 通用内核文件有效代码行数达标且零具体引擎名硬编码", () => {
		const limits: Record<string, number> = {
			"server/universal/acp/acp-driver.ts": 1000,
			"server/universal/acp/acp-session-slot.ts": MAX_NEW_MODULE_LINES,
			"server/universal/acp/acp-turn-connection.ts": MAX_NEW_MODULE_LINES,
			"server/universal/acp/acp-flavor.ts": MAX_NEW_MODULE_LINES,
			"server/universal/acp/acp-fs-rpc.ts": MAX_NEW_MODULE_LINES,
		};
		const violations: string[] = [];
		for (const [rel, limit] of Object.entries(limits)) {
			const abs = join(root, rel);
			if (!existsSync(abs)) {
				violations.push(`${rel} 必须存在`);
				continue;
			}
			const src = readFileSync(abs, "utf8");
			const lines = countEffectiveCodeLines(src);
			if (lines > limit) {
				violations.push(`${rel}: 有效代码 ${lines} 行超过上限 ${limit}`);
			}
			const cleaned = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
			const engineMatch = cleaned.match(/codebuddy|agy|claude|codex|qoder|cursor/i);
			if (engineMatch) {
				violations.push(`${rel} 禁止具体引擎名硬编码：${engineMatch[0]}`);
			}
		}
		expect(violations).toEqual([]);
	});

	it("CodeBuddy ACP 驱动已收编继承 AcpAgentDriver 且行数与通信方式合规", () => {
		const rel = "server/universal/drivers/codebuddy-acp.ts";
		const abs = join(root, rel);
		expect(existsSync(abs), `${rel} 必须存在`).toBe(true);
		const src = readFileSync(abs, "utf8");
		const lines = countEffectiveCodeLines(src);
		const violations: string[] = [];
		if (!/extends\s+AcpAgentDriver\b/.test(src)) violations.push(`${rel} 必须继承 AcpAgentDriver`);
		if (lines > 800) violations.push(`${rel}: 有效代码 ${lines} 行超过上限 800`);
		if (/\bAcpStdioRpc\b/.test(src)) violations.push(`${rel} 禁止使用 AcpStdioRpc`);
		if (/node:readline|from\s+["']readline["']/.test(src)) violations.push(`${rel} 禁止直接使用 readline`);
		expect(violations).toEqual([]);
	});

	it("CodeBuddy 历史解析模块行数不超过 600 行", () => {
		const rel = "server/universal/drivers/codebuddy-history.ts";
		const abs = join(root, rel);
		expect(existsSync(abs), `${rel} 必须存在`).toBe(true);
		const lines = countEffectiveCodeLines(readFileSync(abs, "utf8"));
		expect(lines, `${rel} 有效代码超过 600 行`).toBeLessThanOrEqual(600);
	});

	it("ACP 驱动统一合约测试覆盖全部已收编驱动（去注释精确校验）", () => {
		const rel = "tests/unit/acp-driver-contract.test.ts";
		const abs = join(root, rel);
		expect(existsSync(abs), `${rel} 必须存在`).toBe(true);
		const cleaned = readFileSync(abs, "utf8")
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/\/\/[^\n]*/g, "");
		const contractMatches = [...cleaned.matchAll(/\bdefineDriverContract\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1]);
		const missing = [
			"CodebuddyAcpDriver",
			"ClaudeAcpDriver",
			"CodexAcpDriver",
			"QoderAcpDriver",
			"CursorAcpDriver",
		].filter((name) => !contractMatches.some((label) => new RegExp(`\\b${name}\\b`).test(label)));
		expect(missing).toEqual([]);
	});
});

describe("Stage F2：AGY ACP 收编与 AGY Native/Sync 拆层守卫", () => {
	it("AgyAcpDriver 已收编继承 AcpAgentDriver 且有效代码行数与通信方式合规", () => {
		const rel = "server/universal/drivers/agy-acp.ts";
		const abs = join(root, rel);
		expect(existsSync(abs), `${rel} 必须存在`).toBe(true);
		const src = readFileSync(abs, "utf8");
		const lines = countEffectiveCodeLines(src);
		const violations: string[] = [];
		if (!/extends\s+AcpAgentDriver\b/.test(src)) violations.push(`${rel} 必须继承 AcpAgentDriver`);
		if (lines > 1000) violations.push(`${rel}: 有效代码 ${lines} 行超过上限 1000`);
		if (/\bAcpStdioRpc\b/.test(src)) violations.push(`${rel} 禁止使用 AcpStdioRpc`);
		if (/node:readline|from\s+["']readline["']/.test(src)) violations.push(`${rel} 禁止直接使用 readline`);
		expect(violations).toEqual([]);
	});

	it("Stage F2 新拆 AGY 协作者有效代码行数 <= 600、严格单向无环且禁被非 AGY 模块直接引用", () => {
		const groups: Array<{ entry: string; entryMaxLines: number; helpers: string[] }> = [
			{
				entry: "server/universal/drivers/agy-acp.ts",
				entryMaxLines: 1000,
				helpers: [
					"server/universal/drivers/agy-acp-protocol.ts",
					"server/universal/drivers/agy-acp-hooks.ts",
					"server/universal/drivers/agy-acp-history.ts",
					"server/universal/drivers/agy-acp-steer.ts",
					"server/universal/drivers/agy-acp-ephemeral.ts",
				],
			},
			{
				entry: "server/universal/drivers/agy-native.ts",
				entryMaxLines: 1500,
				helpers: [
					"server/universal/drivers/agy-native-stream.ts",
					"server/universal/drivers/agy-native-config.ts",
					"server/universal/drivers/agy-native-revert.ts",
				],
			},
			{
				entry: "server/universal/agy/agy-session-sync.ts",
				entryMaxLines: 600,
				helpers: [
					"server/universal/agy/agy-transcript-reader.ts",
					"server/universal/agy/agy-transcript-metrics.ts",
					"server/universal/agy/agy-transcript-wakeup.ts",
				],
			},
		];
		const violations: string[] = [];
		const allHelpers = new Set(groups.flatMap((g) => g.helpers));
		const helperEdges = new Map<string, Set<string>>();
		for (const group of groups) {
			const entryAbs = join(root, group.entry);
			if (!existsSync(entryAbs)) {
				violations.push(`${group.entry} 必须存在`);
				continue;
			}
			const entryLines = countEffectiveCodeLines(readFileSync(entryAbs, "utf8"));
			if (entryLines > group.entryMaxLines) {
				violations.push(`${group.entry}: 有效代码 ${entryLines} 行超过上限 ${group.entryMaxLines}`);
			}
			for (const helperRel of group.helpers) {
				const helperAbs = join(root, helperRel);
				if (!existsSync(helperAbs)) {
					violations.push(`${helperRel} 必须存在`);
					continue;
				}
				const src = readFileSync(helperAbs, "utf8");
				const lines = countEffectiveCodeLines(src);
				if (lines > MAX_NEW_MODULE_LINES) {
					violations.push(`${helperRel}: 有效代码 ${lines} 行超过上限 ${MAX_NEW_MODULE_LINES}`);
				}
				if (/\bnew\s+Proxy\b/.test(src)) {
					violations.push(`${helperRel} 禁止使用 new Proxy`);
				}
				const edges = new Set<string>();
				helperEdges.set(helperRel, edges);
				for (const imp of extractImports(src)) {
					const target = resolveRepoImport(helperAbs, imp.specifier);
					if (target === group.entry) {
						violations.push(`${helperRel} 禁止反向 import ${group.entry}`);
					}
					if (target && allHelpers.has(target) && target !== helperRel) {
						edges.add(target);
					}
				}
			}
		}
		// DFS 检测协作者间循环依赖
		const visiting = new Set<string>();
		const visited = new Set<string>();
		const dfs = (node: string, stack: string[]) => {
			if (visited.has(node)) return;
			visiting.add(node);
			for (const next of helperEdges.get(node) ?? []) {
				if (visiting.has(next)) {
					violations.push(`协作者存在循环依赖：${[...stack, node, next].join(" -> ")}`);
					continue;
				}
				if (!visited.has(next)) dfs(next, [...stack, node]);
			}
			visiting.delete(node);
			visited.add(node);
		};
		for (const h of allHelpers) dfs(h, []);
		// 非 AGY 通用层与非 AGY 驱动禁止直接 import Stage F2 内部协作者
		for (const fileAbs of walkSourceFiles(join(serverDir, "universal"), [".ts"])) {
			const rel = relative(root, fileAbs).replace(/\\/g, "/");
			if (/\/agy-[^/]+\.ts$/.test(rel)) continue;
			const src = readFileSync(fileAbs, "utf8");
			for (const imp of extractImports(src)) {
				const target = resolveRepoImport(fileAbs, imp.specifier);
				if (target && allHelpers.has(target)) {
					violations.push(`${rel} 禁止直接依赖 Stage F2 内部协作者 ${target}`);
				}
			}
		}
		expect(violations).toEqual([]);
	});

	it("ACP 驱动统一合约测试覆盖全部六个已收编驱动（含 AgyAcpDriver / CursorAcpDriver，去注释精确校验）", () => {
		const rel = "tests/unit/acp-driver-contract.test.ts";
		const abs = join(root, rel);
		expect(existsSync(abs), `${rel} 必须存在`).toBe(true);
		const cleaned = readFileSync(abs, "utf8")
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/\/\/[^\n]*/g, "");
		const contractMatches = [...cleaned.matchAll(/\bdefineDriverContract\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1]);
		const missing = [
			"CodebuddyAcpDriver",
			"ClaudeAcpDriver",
			"CodexAcpDriver",
			"QoderAcpDriver",
			"CursorAcpDriver",
			"AgyAcpDriver",
		].filter((name) => !contractMatches.some((label) => new RegExp(`\\b${name}\\b`).test(label)));
		expect(missing).toEqual([]);
	});
});

describe("DF-13：Pi 引擎 server/pi/* 拆层架构守卫", () => {
	const PI_LAYER1 = new Set([
		"server/pi/pi-client-state.ts",
		"server/pi/pi-core-context.ts",
		"server/pi/pi-session-core.ts",
		"server/pi/pi-client-events.ts",
		"server/pi/pi-mcp-host.ts",
		"server/pi/pi-housekeeper.ts",
		"server/pi/pi-model-settings.ts",
	]);
	const PI_LAYER2 = new Set([
		"server/pi/pi-runtime-factory.ts",
		"server/pi/pi-runtime-extensions.ts",
		"server/pi/pi-tool-registry.ts",
		"server/pi/pi-event-sink.ts",
		"server/pi/pi-event-handlers.ts",
		"server/pi/pi-prompt-preflight.ts",
		"server/pi/pi-prompt-runner.ts",
		"server/pi/pi-session-lifecycle.ts",
		"server/pi/pi-session-dismiss.ts",
		"server/pi/pi-session-create.ts",
		"server/pi/pi-session-ops.ts",
		"server/pi/pi-session-takeover.ts",
		"server/pi/pi-session-switch.ts",
		"server/pi/pi-workspace-cwd.ts",
		"server/pi/pi-history-ops.ts",
		"server/pi/pi-state-projection.ts",
		"server/pi/pi-layer2-deps-factory.ts",
		"server/pi/pi-tool-hosts.ts",
	]);
	const PI_LAYER3_DOMAIN = (rel: string): string | null => {
		if (rel === "server/pi/pi-interaction.ts" || rel.startsWith("server/pi/pi-interaction-")) return "interaction";
		if (rel === "server/pi/pi-native-cli.ts") return "native-cli";
		if (rel === "server/pi/pi-goal-plan.ts") return "goal-plan";
		if (rel === "server/pi/pi-bot-chat.ts") return "bot";
		if (rel === "server/pi/pi-background-bridge.ts") return "background";
		if (rel.startsWith("server/pi/pi-subagent-")) return "subagent";
		return null;
	};
	const piLayerOf = (rel: string): 1 | 2 | 3 | null => {
		if (PI_LAYER1.has(rel)) return 1;
		if (PI_LAYER2.has(rel)) return 2;
		if (PI_LAYER3_DOMAIN(rel) !== null) return 3;
		return null;
	};

	it("server/pi/* 单文件 <= 600 有效行、严禁反向导入 agent-service.ts、严格分层单向且零循环依赖", () => {
		const piDir = join(serverDir, "pi");
		if (!existsSync(piDir)) return;
		const files = walkSourceFiles(piDir, [".ts"]);
		const violations: string[] = [];
		const edges = new Map<string, Set<string>>();
		const allPiFiles = new Set(files.map((f) => relative(root, f).replace(/\\/g, "/")));

		for (const fileAbs of files) {
			const rel = relative(root, fileAbs).replace(/\\/g, "/");
			const src = readFileSync(fileAbs, "utf8");
			const lines = countEffectiveCodeLines(src);
			if (lines > MAX_NEW_MODULE_LINES) {
				violations.push(`${rel}: 有效代码 ${lines} 行超过上限 ${MAX_NEW_MODULE_LINES}`);
			}
			const myLayer = piLayerOf(rel);
			const myEdges = new Set<string>();
			edges.set(rel, myEdges);
			for (const imp of extractImports(src)) {
				const target = resolveRepoImport(fileAbs, imp.specifier);
				if (!target) continue;
				if (target === "server/agent-service.ts") {
					violations.push(`${rel} 禁止反向导入 ${target}`);
				}
				if (allPiFiles.has(target) && target !== rel) {
					myEdges.add(target);
					const targetLayer = piLayerOf(target);
					if (myLayer !== null && targetLayer !== null) {
						if (myLayer < targetLayer) {
							violations.push(`${rel} (Layer ${myLayer}) 禁止向上依赖 ${target} (Layer ${targetLayer})`);
						} else if (myLayer === 3 && targetLayer === 3) {
							const d1 = PI_LAYER3_DOMAIN(rel);
							const d2 = PI_LAYER3_DOMAIN(target);
							if (d1 !== d2) {
								violations.push(`${rel} (Layer 3:${d1}) 禁止跨业务域依赖 ${target} (Layer 3:${d2})`);
							}
						}
					}
				}
			}
		}

		// DFS 检测 server/pi/* 零循环依赖
		const visiting = new Set<string>();
		const visited = new Set<string>();
		const dfs = (node: string, stack: string[]) => {
			if (visited.has(node)) return;
			visiting.add(node);
			for (const next of edges.get(node) ?? []) {
				if (visiting.has(next)) {
					violations.push(`server/pi 存在循环依赖：${[...stack, node, next].join(" -> ")}`);
					continue;
				}
				if (!visited.has(next)) dfs(next, [...stack, node]);
			}
			visiting.delete(node);
			visited.add(node);
		};
		for (const node of allPiFiles) dfs(node, []);

		expect(violations).toEqual([]);
	});
});
