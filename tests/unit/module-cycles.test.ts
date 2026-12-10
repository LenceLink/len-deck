/**
 * 前端运行时循环依赖守卫（架构重构 P1 9.2c）。
 *
 * 判据：
 *   1. 静态扫描 `web/src` 下全部 `.ts` / `.tsx` 文件的相对导入；
 *   2. 按 `web/tsconfig.json` 的 `verbatimModuleSyntax: true` 语义只擦除显式 type-only 导入
 *      （`import type` / `export type` / 内联 `type` 说明符 / `import("./x").Type` 类型查询），
 *      副作用导入与动态 `import()` 仍视为运行时边；
 *   3. 用 Tarjan 算法求强连通分量（SCC），长度 >= 2 的分量即为一个运行时循环依赖环；
 *   4. 存量环登记在 `EXISTING_CYCLE_ALLOWLIST`，只许缩小（成员减少），不许膨胀（新增成员或环合并）。
 *
 * 解析器说明：使用项目已有 devDependency `esbuild` 做 TypeScript 类型擦除，而不是手写正则，
 * 因为手写正则无法可靠区分 `import { type A, B }`、`export type` 与 `import("./x").Type`。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const WEB_SRC_DIR = join(ROOT, "web", "src");
const SERVER_DIR = join(ROOT, "server");

/**
 * 存量运行时循环依赖 allowlist（2026-12-10 实测基线）。
 *
 * 每个条目是排序后的环成员集合：
 *   - 只许删除文件（环缩小），不许新增文件（环膨胀）；
 *   - 若某条存量环被彻底解除，请直接删除对应条目；
 *   - 禁止为了过测试把新文件塞进已有条目，新环必须通过拆分模块或改为 type-only 导入解除。
 *
 * 架构重构 P1 9.2c：消息渲染链与 Bot 管理链已通过叶子模块拆分解除，allowlist 清零，
 * `web/src` 自此锁定为零运行时循环依赖。
 */
const EXISTING_CYCLE_ALLOWLIST: ReadonlyArray<ReadonlyArray<string>> = [];

/** 转为仓库根相对路径，统一使用 `/`，保证跨平台输出稳定。 */
function toRepoPath(fileAbs: string): string {
	return relative(ROOT, fileAbs).replace(/\\/g, "/");
}

/** 递归收集目录下的 `.ts` / `.tsx` 源文件（跳过 `.d.ts`）。 */
function walkSourceFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules") continue;
			walkSourceFiles(full, out);
		} else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
			out.push(full);
		}
	}
	return out;
}

/** 将相对导入解析为真实存在的 `.ts` / `.tsx` 文件；非相对导入或非源码目标返回 null。 */
function resolveRelativeImport(fromFileAbs: string, specifier: string): string | null {
	if (!specifier.startsWith(".")) return null;
	// Vite 可能带 `?raw` / `?url` 查询串，解析文件时去掉。
	const cleanSpecifier = specifier.split(/[?#]/, 1)[0];
	if (!cleanSpecifier) return null;

	const raw = resolve(dirname(fromFileAbs), cleanSpecifier);
	const candidates: string[] = [];
	// TS/Vite 常见写法：源码里写 `./foo.js`，实际文件是 `./foo.ts` / `./foo.tsx`。
	if (raw.endsWith(".js")) {
		candidates.push(`${raw.slice(0, -3)}.ts`, `${raw.slice(0, -3)}.tsx`);
	} else if (raw.endsWith(".jsx")) {
		candidates.push(`${raw.slice(0, -4)}.tsx`, `${raw.slice(0, -4)}.ts`);
	}
	candidates.push(raw, `${raw}.ts`, `${raw}.tsx`, join(raw, "index.ts"), join(raw, "index.tsx"));

	for (const candidate of candidates) {
		if (!/\.(ts|tsx)$/.test(candidate) || candidate.endsWith(".d.ts")) continue;
		try {
			if (statSync(candidate).isFile()) return candidate;
		} catch {
			// 候选路径不存在时继续尝试下一个后缀。
		}
	}
	return null;
}

/**
 * 用 esbuild 做 TypeScript 类型擦除，得到真实运行时模块代码。
 * `.ts` 文件正常用 ts loader；若文件暂时含 JSX（例如并行重构中的过渡态），回退到 tsx loader。
 */
function transformToRuntimeCode(fileAbs: string, source: string): string {
	const loaders: Array<"ts" | "tsx"> = fileAbs.endsWith(".tsx") ? ["tsx"] : ["ts", "tsx"];
	let lastError: unknown;
	for (const loader of loaders) {
		try {
			return transformSync(source, {
				loader,
				format: "esm",
				target: "es2022",
				sourcefile: fileAbs,
				jsx: "automatic",
				tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
			}).code;
		} catch (error) {
			lastError = error;
		}
	}
	throw new Error(`无法解析 ${toRepoPath(fileAbs)} 的 TypeScript/TSX 源码：${String(lastError)}`);
}

/** 从类型擦除后的运行时代码中提取 import / export ... from / 动态 import() 的模块说明符。 */
function extractRuntimeImportSpecifiers(fileAbs: string, source: string): string[] {
	const code = transformToRuntimeCode(fileAbs, source);
	const specifiers = new Set<string>();

	// 静态 import / export ... from（含副作用导入与 `export * from`）；`[^;]*?` 防止跨语句误匹配。
	for (const match of code.matchAll(/(?:^|\n)[ \t]*(?:import|export)\s+(?:[^;]*?\s+from\s+)?["']([^"']+)["']/g)) {
		specifiers.add(match[1]);
	}
	// 动态 import("...") 是运行时边；类型查询 `import("./x").Type` 已被 esbuild 擦除。
	for (const match of code.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
		specifiers.add(match[1]);
	}
	return [...specifiers];
}

interface RuntimeImportGraph {
	/** 排序后的仓库根相对文件路径。 */
	files: string[];
	/** 文件 -> 其运行时相对导入目标（仓库根相对路径，已排序去重）。 */
	edges: Map<string, string[]>;
}

/** 构建指定源码目录的运行时相对导入图（仅保留目录内的 `.ts` / `.tsx` 节点）。 */
function buildRuntimeImportGraph(rootDir: string): RuntimeImportGraph {
	const files = walkSourceFiles(rootDir).map(toRepoPath).sort();
	const fileSet = new Set(files);
	const edges = new Map<string, string[]>();

	for (const file of files) {
		const fileAbs = join(ROOT, file);
		const specifiers = extractRuntimeImportSpecifiers(fileAbs, readFileSync(fileAbs, "utf8"));
		const targets = new Set<string>();
		for (const specifier of specifiers) {
			const targetAbs = resolveRelativeImport(fileAbs, specifier);
			if (!targetAbs) continue;
			const target = toRepoPath(targetAbs);
			if (fileSet.has(target)) targets.add(target);
		}
		edges.set(file, [...targets].sort());
	}
	return { files, edges };
}

/** Tarjan 强连通分量算法；只返回长度 >= 2 的分量（自环按约定不算循环依赖环）。 */
function findStronglyConnectedComponents(files: string[], edges: Map<string, string[]>): string[][] {
	let nextIndex = 0;
	const indices = new Map<string, number>();
	const lowLinks = new Map<string, number>();
	const stack: string[] = [];
	const onStack = new Set<string>();
	const components: string[][] = [];

	const visit = (node: string): void => {
		indices.set(node, nextIndex);
		lowLinks.set(node, nextIndex);
		nextIndex += 1;
		stack.push(node);
		onStack.add(node);

		for (const next of edges.get(node) ?? []) {
			if (!indices.has(next)) {
				visit(next);
				lowLinks.set(node, Math.min(lowLinks.get(node)!, lowLinks.get(next)!));
			} else if (onStack.has(next)) {
				lowLinks.set(node, Math.min(lowLinks.get(node)!, indices.get(next)!));
			}
		}

		if (lowLinks.get(node) === indices.get(node)) {
			const component: string[] = [];
			let member: string;
			do {
				member = stack.pop()!;
				onStack.delete(member);
				component.push(member);
			} while (member !== node);
			if (component.length >= 2) components.push(component.sort());
		}
	};

	for (const file of files) {
		if (!indices.has(file)) visit(file);
	}
	return components.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
}

/** 格式化一个环的成员与内部导入边，便于失败时直接定位。 */
function formatCycle(component: string[], edges: Map<string, string[]>): string {
	const memberSet = new Set(component);
	const internalEdges = component.flatMap((from) =>
		(edges.get(from) ?? []).filter((to) => memberSet.has(to)).map((to) => `    ${from} -> ${to}`),
	);
	return [
		`  环成员（${component.length} 个文件）：`,
		...component.map((file) => `    - ${file}`),
		"  环内导入边：",
		...internalEdges,
	].join("\n");
}

describe("前端运行时循环依赖守卫", () => {
	it("EXISTING_CYCLE_ALLOWLIST 格式合法（排序、去重、至少 2 个文件、条目互不交叉）", () => {
		const problems: string[] = [];
		const seen = new Map<string, string>();

		for (const [index, entry] of EXISTING_CYCLE_ALLOWLIST.entries()) {
			const label = `第 ${index + 1} 条`;
			if (entry.length < 2) problems.push(`${label}只有 ${entry.length} 个文件，循环至少需要 2 个文件`);
			if (new Set(entry).size !== entry.length) problems.push(`${label}存在重复文件`);
			if ([...entry].sort().join("\n") !== entry.join("\n")) problems.push(`${label}未按文件路径排序`);
			if (!entry.every((file) => file.startsWith("web/src/"))) problems.push(`${label}包含 web/src 之外的路径`);
			for (const file of entry) {
				const previous = seen.get(file);
				if (previous) {
					problems.push(`${label}与${previous}交叉包含 ${file}（环拆分/合并后无法判定归属，请人工更新 allowlist）`);
				} else {
					seen.set(file, label);
				}
			}
		}

		expect(problems, "EXISTING_CYCLE_ALLOWLIST 维护格式错误").toEqual([]);
	});

	it("运行时导入提取忽略 import type/export type，保留内联 type 的空导入副作用边与动态导入", () => {
		const source = [
			'import type { A } from "./type-a";',
			// verbatimModuleSyntax 下 `import { type B }` 会保留为 `import {} from "./type-b"`，仍是副作用运行时边。
			'import { type B } from "./type-b";',
			'export type { C } from "./type-c";',
			'import { D, type E } from "./value-d";',
			'export { type F, G } from "./value-g";',
			'import "./side-effect";',
			'export * from "./star";',
			'type Query = import("./type-query").Query;',
			'const lazy = () => import("./lazy");',
		].join("\n");

		const specifiers = extractRuntimeImportSpecifiers("/virtual/scanner-sample.ts", source);
		expect(specifiers.sort()).toEqual(["./lazy", "./side-effect", "./star", "./type-b", "./value-d", "./value-g"]);
	});

	it("Tarjan SCC 只返回长度 >= 2 的强连通分量", () => {
		const files = ["a", "b", "c", "d", "e"];
		const edges = new Map<string, string[]>([
			["a", ["b"]],
			["b", ["c"]],
			["c", ["a", "d"]],
			["d", []],
			["e", ["e"]], // 自环长度为 1，按约定不算循环依赖环
		]);

		expect(findStronglyConnectedComponents(files, edges)).toEqual([["a", "b", "c"]]);
	});

	it("不得出现 allowlist 之外的运行时循环依赖，且存量环只许缩小", () => {
		const { files, edges } = buildRuntimeImportGraph(WEB_SRC_DIR);
		const actualCycles = findStronglyConnectedComponents(files, edges);
		const allowlist = EXISTING_CYCLE_ALLOWLIST.map((entry) => [...entry].sort());
		const knownFiles = new Set(allowlist.flat());
		const violations: string[] = [];

		for (const component of actualCycles) {
			const matchedEntry = allowlist.find((entry) => component.every((file) => entry.includes(file)));
			if (matchedEntry) continue;

			const addedFiles = component.filter((file) => !knownFiles.has(file));
			const reason =
				addedFiles.length > 0
					? `出现 allowlist 之外的新文件：${addedFiles.join("、")}`
					: "疑似多个存量环合并膨胀（成员均来自 allowlist，但不属于同一个存量环）";
			violations.push(
				`发现未登记的运行时循环依赖（${component.length} 个文件）：${reason}\n${formatCycle(component, edges)}`,
			);
		}

		expect(
			violations,
			[
				"前端运行时循环依赖守卫失败：",
				"新增循环依赖必须通过拆分模块或改为 type-only 导入解除；",
				"若存量环已缩小，请同步收紧 tests/unit/module-cycles.test.ts 的 EXISTING_CYCLE_ALLOWLIST。",
				"",
				...violations,
			].join("\n"),
		).toEqual([]);
	}, 30_000);

	it("server/ 同样保持零运行时循环依赖", () => {
		const { files, edges } = buildRuntimeImportGraph(SERVER_DIR);
		const actualCycles = findStronglyConnectedComponents(files, edges);
		const violations = actualCycles.map(
			(component) => `发现后端运行时循环依赖（${component.length} 个文件）：\n${formatCycle(component, edges)}`,
		);

		expect(
			violations,
			[
				"后端运行时循环依赖守卫失败：",
				"server/ 已锁定为零运行时循环依赖，新增环必须通过抽离叶子模块或改为 import type 解除。",
				"",
				...violations,
			].join("\n"),
		).toEqual([]);
	}, 30_000);
});
