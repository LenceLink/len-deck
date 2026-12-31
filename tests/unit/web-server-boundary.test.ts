/**
 * web/src → server 边界守卫（DF-04a：shared/ 契约下沉）。
 *
 * 判据：
 *   1. `web/src/**\/*.{ts,tsx}` 不允许出现白名单之外的 `server/` 运行时值导入
 *      （`import type` / `export type` / 全类型说明符导入 / 类型位 `import("...").T` 不算运行时值导入；
 *      `import { type Foo, bar } from ...` 这类混合导入属于值导入）。
 *   2. 白名单必须精确命中当前实际存在的导入，过期条目要删掉（防白名单腐化）。
 *   3. 已下沉到 `shared/` 的 5 组模块在 `web/src/` 中零运行时值导入。
 *   4. `shared/*.ts`（除明确允许 Node API 的 `instance-lock.ts` 与 `hide-console-windows.ts` 外）
 *      零 `node:*` 导入、零 `server/` 运行时值导入。
 */
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WEB_SRC_DIR = join(ROOT, "web", "src");
const SHARED_DIR = join(ROOT, "shared");

const NODE_BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));

/** 协议版本单源特例：`web/src/protocol-version.ts -> ../../server/protocol-version.js`。
 *  原因：老桌面壳（`desktop/runtime-store.ts`、`scripts/build-desktop-runtime.mjs`）用正则直接读取
 *  `dist/server/protocol-version.js` 里的 `export const PROTOCOL_VERSION = <数字>` 字面量；
 *  若把 `server/protocol-version.ts` 改成 re-export 会破坏老桌面壳在线更新运行时，因此该模块保留在 server/。 */
const PROTOCOL_VERSION_WHITELIST = "web/src/protocol-version.ts -> server/protocol-version";

/** 存量待迁模块冻结清单（精确到 `web/src 文件 -> 规范化后的 server 目标`，只许减少不许新增）。 */
const LEGACY_WEB_SERVER_WHITELIST: ReadonlySet<string> = new Set([
	"web/src/components/EnginePicker.tsx -> server/engine-catalog",
	"web/src/components/GroupDeliveries.tsx -> server/device-center/delivery-subject",
	"web/src/components/GroupIntegration.tsx -> server/device-center/delivery-subject",
	"web/src/components/GroupIntegration.tsx -> server/device-center/verification-limits",
	"web/src/components/NativeCliCreateModal.tsx -> server/engine-catalog",
	"web/src/components/PresetShareModal.tsx -> server/preset-fields",
	"web/src/components/canvas/canvas-i18n.ts -> server/canvas/canvas-runtime-messages",
	"web/src/components/canvas/canvas-state.ts -> server/canvas/canvas-runtime-messages",
	"web/src/components/canvas/pstack-skills-data.ts -> server/canvas/pstack-skills-content",
	"web/src/components/desktop-clipboard-control.tsx -> server/device-center/desktop-clipboard-dialog",
	"web/src/components/desktop-clipboard-control.tsx -> server/device-center/desktop-clipboard-manual",
	"web/src/components/desktop-clipboard-control.tsx -> server/device-center/desktop-clipboard-status",
	"web/src/components/desktop-clipboard-control.tsx -> server/device-center/desktop-preferences",
	"web/src/components/desktop-files-control.tsx -> server/device-center/desktop-file-manager",
	"web/src/components/desktop-files-control.tsx -> server/device-center/desktop-files-bridge",
	"web/src/components/desktop-files-control.tsx -> server/device-center/desktop-files-browser",
	"web/src/components/desktop-files-control.tsx -> server/device-center/desktop-files-protocol",
	"web/src/components/settings/ModelsTab.tsx -> server/engine-catalog",
	"web/src/desktop-clipboard-bridge.ts -> server/device-center/desktop-clipboard-bridge",
	"web/src/device-access.ts -> server/device-center/device-label",
	"web/src/group-attention.ts -> server/device-center/delivery-subject",
	"web/src/group-desktop.ts -> server/device-center/device-label",
	"web/src/hooks/useAppNotificationEffects.ts -> server/engine-catalog",
	"web/src/hooks/useAppPluginHost.ts -> server/engine-catalog",
	"web/src/preset-plugins.ts -> server/preset-plugin-dependencies",
	"web/src/terminal-bridge.ts -> server/terminal-query",
	"web/src/use-desktop-preferences.ts -> server/device-center/desktop-preferences",
	"web/src/use-desktop-theme.ts -> server/device-center/desktop-theme",
]);

const ALLOWED_WEB_SERVER_IMPORTS = new Set([PROTOCOL_VERSION_WHITELIST, ...LEGACY_WEB_SERVER_WHITELIST]);

/** 已下沉到 `shared/` 的模块（web/src 中必须零运行时值导入）。 */
const MIGRATED_SERVER_TARGETS = new Set([
	"server/builtin-modules",
	"server/text-quote",
	"server/queue-utils",
	"server/approval-default-rules",
	"server/prompt-composer",
]);

/** 明确允许使用 Node API 的 shared 模块（内核锁 / Windows 控制台隐藏）。 */
const SHARED_NODE_ALLOWED = new Set(["shared/instance-lock.ts", "shared/hide-console-windows.ts"]);

function listSourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...listSourceFiles(full));
		else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
	}
	return out.sort();
}

function toRepoRel(absPath: string): string {
	return relative(ROOT, absPath).split(sep).join("/");
}

/**
 * 扫描源码里的运行时值导入说明符。
 * 先用 esbuild 转译 TS/TSX（`verbatimModuleSyntax` 下的类型导入、全类型说明符导入、
 * 类型位 `import("...").T` 都会被擦除，混合导入只留下值说明符），再对生成的 ESM 代码提取
 * 静态导入 / re-export 与动态 `import()` / `require()`。
 */
function scanRuntimeSpecifiersFromSource(fileName: string, source: string): string[] {
	const loader = fileName.endsWith(".tsx") ? "tsx" : "ts";
	const code = transformSync(source, {
		loader,
		format: "esm",
		target: "esnext",
		jsx: "preserve",
		sourcefile: fileName,
		// 与 tsconfig.server.json / web/tsconfig.json 保持一致：未标 type 的导入即使只用于类型位也必须保留为运行时导入，防止漏检。
		tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
	}).code;
	const patterns = [
		// 静态 import：`import x from "..."` / `import { a } from "..."` / `import "..."`（多行命名导入也可匹配）
		/^\s*import\s+(?:[^;]*?\bfrom\s*)?["']([^"']+)["']/gm,
		// re-export：`export * from "..."` / `export { a } from "..."`
		/^\s*export\s+(?:\*|\{[^}]*\})[^;]*?\bfrom\s*["']([^"']+)["']/gm,
		// 动态 import()
		/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
		// CommonJS require()
		/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
	];
	const out: string[] = [];
	for (const pattern of patterns) {
		for (const match of code.matchAll(pattern)) out.push(match[1]);
	}
	return out;
}

function scanFile(filePath: string): string[] {
	return scanRuntimeSpecifiersFromSource(filePath, readFileSync(filePath, "utf8"));
}

/** 将相对说明符按所属文件目录归一为仓库相对路径（去掉常见 TS/JS 扩展名）。 */
function normalizeRelativeTarget(fromRepoRel: string, specifier: string): string | null {
	if (!specifier.startsWith(".")) return null;
	const joined = posix.normalize(posix.join(posix.dirname(fromRepoRel), specifier));
	return joined.replace(/\.(js|mjs|cjs|ts|mts|cts|tsx)$/, "");
}

function isServerTarget(target: string | null): boolean {
	return target === "server" || Boolean(target?.startsWith("server/"));
}

function isNodeBuiltin(specifier: string): boolean {
	if (specifier.startsWith("node:")) return true;
	const bare = specifier.replace(/^node:/, "");
	return NODE_BUILTINS.has(bare) || NODE_BUILTINS.has(bare.split("/")[0]);
}

function collectWebServerImports(): Set<string> {
	const entries = new Set<string>();
	for (const file of listSourceFiles(WEB_SRC_DIR)) {
		const rel = toRepoRel(file);
		for (const specifier of scanFile(file)) {
			const target = normalizeRelativeTarget(rel, specifier);
			if (isServerTarget(target)) entries.add(`${rel} -> ${target}`);
		}
	}
	return entries;
}

describe("web/src → server 边界守卫", () => {
	it("扫描器能区分类型导入与运行时值导入（含混合导入与未标 type 的仅类型用法）", () => {
		const sample = `import { type A, b } from "x";
import { type C } from "y";
import type { D } from "z";
import { TypeOnlyWithoutKeyword } from "bare-value-import";
import "side";
export type { E } from "w";
export { type F } from "v";
export { g } from "re";
const t: import("q").T = 1 as any;
const u: TypeOnlyWithoutKeyword = 1 as any;
async function f() {
	await import("dyn");
}
export { b, t, u };`;
		// verbatimModuleSyntax: true 下，仅 import type / export type / 类型位 import().T 会被擦除；
		// import { type C } / export { type F } 会退化为运行时空导入，同样应被捕获。
		expect(scanRuntimeSpecifiersFromSource("sample.ts", sample).sort()).toEqual(
			["bare-value-import", "dyn", "re", "side", "v", "x", "y"].sort(),
		);
	});

	it("不存在白名单之外的 web/src -> server/ 运行时值导入", () => {
		const actual = collectWebServerImports();
		const unexpected = [...actual].filter((entry) => !ALLOWED_WEB_SERVER_IMPORTS.has(entry));
		expect(unexpected).toEqual([]);
	});

	it("白名单不含过期条目（防白名单腐化）", () => {
		const actual = collectWebServerImports();
		const stale = [...ALLOWED_WEB_SERVER_IMPORTS].filter((entry) => !actual.has(entry));
		expect(stale).toEqual([]);
	});

	it("已下沉到 shared/ 的模块在 web/src 中零运行时值导入", () => {
		const actual = collectWebServerImports();
		const violations = [...actual].filter((entry) => MIGRATED_SERVER_TARGETS.has(entry.split(" -> ")[1] ?? ""));
		expect(violations).toEqual([]);
	});

	it("shared/*.ts 零 server/ 运行时值导入，且除 Node API 白名单外零 node:* 导入", () => {
		const violations: string[] = [];
		for (const file of listSourceFiles(SHARED_DIR)) {
			const rel = toRepoRel(file);
			const allowNode = SHARED_NODE_ALLOWED.has(rel);
			for (const specifier of scanFile(file)) {
				if (isNodeBuiltin(specifier)) {
					if (!allowNode) violations.push(`${rel} -> ${specifier}（node 内置模块）`);
					continue;
				}
				const target = normalizeRelativeTarget(rel, specifier);
				if (isServerTarget(target)) {
					violations.push(`${rel} -> ${specifier}（server 运行时值导入）`);
				}
			}
		}
		expect(violations).toEqual([]);
	});
});
