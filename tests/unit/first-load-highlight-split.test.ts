import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import viteConfig from "../../web/vite.config";
import { loadExtraHighlightLanguage, loadExtraHighlightLanguages, loadHighlighter } from "../../web/src/code-highlight";
import {
	getHighlightLanguages,
	getHighlightPlugin,
	loadHighlightPlugin,
} from "../../web/src/markdown-highlight-loader";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

interface ChunkGroup {
	name: string;
	test: RegExp;
}

const groups = ((
	viteConfig as unknown as {
		build?: { rollupOptions?: { output?: { advancedChunks?: { groups?: ChunkGroup[] } } } };
	}
).build?.rollupOptions?.output?.advancedChunks?.groups ?? []) as ChunkGroup[];

describe("首屏 highlight 分包规则", () => {
	it("highlight chunk 只匹配 JS 模块，不匹配 highlight.js 样式文件", () => {
		const highlight = groups.find((g) => g.name === "highlight");
		expect(highlight).toBeTruthy();
		const test = highlight!.test;
		expect(test.test("/app/node_modules/highlight.js/lib/common.js")).toBe(true);
		expect(test.test("/app/node_modules/rehype-highlight/index.js")).toBe(true);
		expect(test.test("/app/node_modules/lowlight/index.js")).toBe(true);
		expect(test.test("C:\\app\\node_modules\\highlight.js\\lib\\common.js")).toBe(true);
		expect(test.test("/app/node_modules/highlight.js/styles/github-dark.css")).toBe(false);
		expect(test.test("/app/node_modules/highlight.js/lib/languages/dockerfile.js")).toBe(false);
		expect(test.test("C:\\app\\node_modules\\highlight.js\\lib\\languages\\powershell.js")).toBe(false);
	});
});

describe("扩展语言按需加载", () => {
	it("非扩展语言返回 null，不触发额外语言加载", async () => {
		await expect(loadExtraHighlightLanguage("typescript")).resolves.toBeNull();
		await expect(loadExtraHighlightLanguage("not-exist")).resolves.toBeNull();
	});

	it("扩展语言 dockerfile 按需加载并按语言名缓存 pending Promise", async () => {
		const first = loadExtraHighlightLanguage("dockerfile");
		const second = loadExtraHighlightLanguage("dockerfile");
		expect(first).toBe(second);
		const fn = await first;
		expect(typeof fn).toBe("function");
		expect(await loadExtraHighlightLanguage("dockerfile")).toBe(fn);
	});

	it("common 语言加载不触发扩展语言注册，扩展语言才按需注册", async () => {
		const hljs = await loadHighlighter("typescript");
		expect(hljs.getLanguage("dockerfile")).toBeFalsy();
		const withDocker = await loadHighlighter("dockerfile");
		expect(withDocker.getLanguage("dockerfile")).toBeTruthy();
	});

	it("loadExtraHighlightLanguages 仍可一次性加载全部扩展语言", async () => {
		const all = await loadExtraHighlightLanguages();
		expect(Object.keys(all)).toHaveLength(10);
		expect(typeof all.dockerfile).toBe("function");
		expect(typeof all.properties).toBe("function");
	});
});

describe("Markdown 高亮与 SCM 懒加载防回流守卫", () => {
	it("markdown-highlight-loader 禁止直接动态 import('lowlight')（防止拖入全量 192 种语言）", () => {
		const src = readFileSync(join(ROOT, "web/src/markdown-highlight-loader.ts"), "utf8");
		expect(src).not.toMatch(/import\(\s*["']lowlight["']\s*\)/);
	});

	it("loadHighlightPlugin 加载后合并 common 与扩展语言，且不含非 common 冷门语言", async () => {
		await loadHighlightPlugin();
		expect(typeof getHighlightPlugin()).toBe("function");
		const langs = getHighlightLanguages() as Record<string, unknown> | undefined;
		expect(langs).toBeTruthy();
		expect(typeof langs?.typescript).toBe("function");
		expect(typeof langs?.dockerfile).toBe("function");
		expect(langs?.mathematica).toBeUndefined();
		expect(langs?.abnf).toBeUndefined();
	});

	it("useAppScmTab 仅做类型引用并懒加载 SCMPanel，禁止静态值导入", () => {
		const src = readFileSync(join(ROOT, "web/src/hooks/useAppScmTab.tsx"), "utf8");
		expect(src).not.toMatch(/^\s*import\s+(?!type\b)[^;]*SCMPanel/m);
		expect(src).toMatch(/lazy\(\(\)\s*=>\s*import\(["']\.\.\/components\/SCMPanel["']\)/);
	});
});
