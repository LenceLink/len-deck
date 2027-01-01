import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WEB_SRC = resolve(ROOT, "web", "src");
const STYLES_DIR = resolve(WEB_SRC, "styles");

interface UnprotectedHoverHit {
	file: string;
	line: number;
	selectors: string[];
}

/**
 * 轻量 CSS 词法块扫描：找出不在 `@media (...hover: hover...)` 保护内、声明了 background/background-color
 * 的顶栏（.topbar）与底栏/操作栏（.statusbar / .footer）非激活 :hover 规则。
 */
function findUnprotectedBarHoverBackgrounds(relFile: string, src: string): UnprotectedHoverHit[] {
	const hits: UnprotectedHoverHit[] = [];
	let i = 0;
	let line = 1;
	const stack: Array<{ header: string; headerLine: number; isHoverMedia: boolean; body: string }> = [];
	let buf = "";
	let bufLine = 1;

	while (i < src.length) {
		const ch = src[i];
		if (ch === "/" && src[i + 1] === "*") {
			const end = src.indexOf("*/", i + 2);
			const seg = end === -1 ? src.slice(i) : src.slice(i, end + 2);
			line += (seg.match(/\n/g) ?? []).length;
			i = end === -1 ? src.length : end + 2;
			continue;
		}
		if (ch === "\n") line++;
		if (ch === "{") {
			const header = buf.trim();
			const isHoverMedia = /@media[^{]*hover\s*:\s*hover/i.test(header);
			stack.push({ header, headerLine: bufLine, isHoverMedia, body: "" });
			buf = "";
			bufLine = line;
		} else if (ch === "}") {
			const top = stack.pop();
			if (top) {
				top.body += buf;
				const inHoverMedia = stack.some((s) => s.isHoverMedia);
				if (!inHoverMedia && /:hover\b/.test(top.header) && /\bbackground(?:-color)?\s*:/.test(top.body)) {
					const selectors = top.header
						.split(",")
						.map((s) => s.trim())
						.filter(
							(s) =>
								/\.(topbar|statusbar|footer)\b/.test(s) &&
								/:hover\b/.test(s) &&
								!/html\.touch-ui|html:not\(\.touch-ui\)|\.active\b|aria-selected="true"|aria-expanded="true"|\.dropdown\.open|\.win-ctrl-/.test(
									s,
								),
						);
					if (selectors.length > 0) {
						hits.push({ file: relFile, line: top.headerLine, selectors });
					}
				}
			}
			buf = "";
			bufLine = line;
		} else if (ch === ";" && stack.length === 0) {
			buf = "";
			bufLine = line;
		} else {
			if (!buf.trim() && !/\s/.test(ch)) bufLine = line;
			buf += ch;
		}
		i++;
	}
	return hits;
}

describe("Stage D 4B-1：CSS @layer 归层收口与高频触屏 Hover 守卫", () => {
	it("main.tsx 仅允许导入 ./styles.css，禁止绕过 @layer 直引其他本地或第三方 CSS", () => {
		const mainTsx = readFileSync(resolve(WEB_SRC, "main.tsx"), "utf8");
		const cssImports = Array.from(mainTsx.matchAll(/import\s+["']([^"']+\.css)["']/g), (m) => m[1]);
		expect(cssImports).toEqual(["./styles.css"]);
	});

	it("styles.css 声明 5 层阶梯，且所有域 CSS 均已显式归入 @layer（无未归层泄漏）", () => {
		const stylesCss = readFileSync(resolve(WEB_SRC, "styles.css"), "utf8");
		expect(stylesCss.split("\n")[0]?.trim()).toBe("@layer guard, base, theme, drawer, shell;");

		const domainsCss = readFileSync(resolve(STYLES_DIR, "domains.css"), "utf8");
		const importRe = /@import\s+["']([^"']+\.css)["']([^;]*);/g;
		const unlayered: string[] = [];
		let match: RegExpExecArray | null;
		while ((match = importRe.exec(domainsCss)) !== null) {
			const href = match[1];
			const tail = match[2] ?? "";
			const hasLayerClause = /\blayer\s*\([^)]+\)/.test(tail);
			const targetPath = resolve(STYLES_DIR, href);
			const content = readFileSync(targetPath, "utf8");
			const hasInternalLayer = /^\s*@layer\s+\w+\s*\{/m.test(content);
			// 禁止无 layer 归属，也禁止同时在 @import 和文件内双重嵌套 @layer
			if (!hasLayerClause && !hasInternalLayer) unlayered.push(`${href}（未归层）`);
			if (hasLayerClause && hasInternalLayer) unlayered.push(`${href}（双重嵌套 @layer）`);
		}
		expect(unlayered).toEqual([]);
	});

	it("顶栏（.topbar）与底栏操作栏（.statusbar/.footer）非激活 :hover 背景色必须受精细悬停媒体查询保护", () => {
		const targets: Array<{ rel: string; abs: string }> = [
			{ rel: "web/src/styles.css", abs: resolve(WEB_SRC, "styles.css") },
			...readdirSync(STYLES_DIR)
				.filter((f) => f.endsWith(".css"))
				.sort()
				.map((f) => ({ rel: `web/src/styles/${f}`, abs: resolve(STYLES_DIR, f) })),
		];
		const violations = targets.flatMap(({ rel, abs }) =>
			findUnprotectedBarHoverBackgrounds(rel, readFileSync(abs, "utf8")),
		);
		expect(violations).toEqual([]);
	});

	it("已收口进 domains.css 的样式禁止在组件中重复导入，且所有组件按需导入的 styles/*.css 必须显式归层", () => {
		const domainsCss = readFileSync(resolve(STYLES_DIR, "domains.css"), "utf8");
		const domainFiles = new Set(Array.from(domainsCss.matchAll(/@import\s+["']\.\/([^"']+\.css)["']/g), (m) => m[1]));

		const walkTs = (dir: string, acc: string[] = []): string[] => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const full = resolve(dir, entry.name);
				if (entry.isDirectory()) walkTs(full, acc);
				else if (/\.(ts|tsx)$/.test(entry.name)) acc.push(full);
			}
			return acc;
		};

		const lazyStyleFiles = new Set<string>();
		const redundantImports: string[] = [];
		const entryLazyImports: string[] = [];
		const styleImportRe = /import\s+["'][^"']*\/styles\/([^/"']+\.css)["']/g;
		for (const file of walkTs(WEB_SRC)) {
			const rel = file.slice(ROOT.length + 1).replace(/\\/g, "/");
			const src = readFileSync(file, "utf8");
			for (const match of src.matchAll(styleImportRe)) {
				const cssFile = match[1];
				if (domainFiles.has(cssFile)) {
					redundantImports.push(`${rel} 重复导入已收口样式 styles/${cssFile}`);
				} else {
					lazyStyleFiles.add(cssFile);
					// 首屏入口文件不应静态直引按需懒加载域 CSS（应经 domains.css 收口或由懒加载子组件导入）
					if (rel === "web/src/main.tsx" || rel === "web/src/App.tsx") {
						entryLazyImports.push(`${rel} 首屏入口直引按需样式 styles/${cssFile}`);
					}
				}
			}
		}

		// 所有由组件按需加载的 styles/*.css 自身必须显式包裹 @layer，防止动态注入时跌出层序
		const unlayeredLazy: string[] = [];
		for (const cssFile of Array.from(lazyStyleFiles).sort()) {
			const content = readFileSync(resolve(STYLES_DIR, cssFile), "utf8");
			if (!/^\s*@layer\s+\w+\s*\{/m.test(content)) {
				unlayeredLazy.push(`styles/${cssFile}（按需加载但未显式包裹 @layer）`);
			}
		}

		expect(redundantImports).toEqual([]);
		expect(entryLazyImports).toEqual([]);
		expect(unlayeredLazy).toEqual([]);
	});
});
