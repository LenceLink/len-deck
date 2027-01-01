import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STYLES_CSS = join(ROOT, "web", "src", "styles.css");
const STYLES_DIR = join(ROOT, "web", "src", "styles");
const TOKENS_RESET_CSS = join(STYLES_DIR, "tokens-reset.css");
const SHELL_OVERRIDES_CSS = join(STYLES_DIR, "shell-overrides.css");
const DOMAINS_CSS = join(STYLES_DIR, "domains.css");
const THEMES_DIR = join(ROOT, "themes");
const FLOW_BASE_CSS = join(THEMES_DIR, "bases", "flow-base.css");
const CORE_DOC = join(ROOT, "docs", "architecture-core.md");
const WEB_SRC = join(ROOT, "web", "src");
const COMPONENT_CSS_FILES = [
	join(STYLES_DIR, "group.css"),
	join(WEB_SRC, "components", "agent-bots.css"),
	join(WEB_SRC, "components", "group-share.css"),
	join(WEB_SRC, "components", "settings", "rules-panel.css"),
	join(WEB_SRC, "components", "settings-mobile", "settings-mobile.css"),
	join(STYLES_DIR, "native-cli.css"),
	join(STYLES_DIR, "drawer.css"),
];

const COMPONENT_DIRECT_CSS_FILES = [
	join(STYLES_DIR, "terminal.css"),
	join(STYLES_DIR, "scm.css"),
	join(STYLES_DIR, "canvas.css"),
	join(WEB_SRC, "components", "NativeCliCreateModal.css"),
];

const MAX_BASE_IMPORTANT = 1;

/** web/src/styles/*.css 的 !important 存量白名单（只降不升；新增样式禁止再写） */
const ALLOWED_STYLES_DIR_IMPORTANT: Record<string, number> = {
	"file-preview-panel.css": 1, // .fp-code-text.hljs 压过 highlight.js / 主题 .hljs 实心背景（历史遗留）
	"file-preview.css": 2, // 高亮层字重/字形锁定，避免与 textarea 折行错位
	"native-cli.css": 1, // .native-cli-main.hidden 隐藏兜底（迁入自 web/src 根目录的存量）
};

function readText(path: string): string {
	return readFileSync(path, "utf8");
}

/** 剥离 CSS 注释与字符串字面量，避免把注释/字符串里的 `!important` 计入 */
function stripCssCommentsAndStrings(css: string): string {
	return css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "");
}

function countImportant(css: string): number {
	return stripCssCommentsAndStrings(css).split("!important").length - 1;
}

/** 词法块扫描：返回顶层所有非 `@layer <name> {` 块的描述（含行号） */
function findUnlayeredTopLevelRules(css: string, maxSelectorLength = 80): string[] {
	const offenders: string[] = [];
	let i = 0;
	let depth = 0;
	let line = 1;
	let prelude = "";
	let preludeLine = 1;
	while (i < css.length) {
		const ch = css[i]!;
		if (ch === "/" && css[i + 1] === "*") {
			const end = css.indexOf("*/", i + 2);
			const seg = end === -1 ? css.slice(i) : css.slice(i, end + 2);
			line += (seg.match(/\n/g) ?? []).length;
			i = end === -1 ? css.length : end + 2;
			continue;
		}
		if (ch === '"' || ch === "'") {
			let j = i + 1;
			while (j < css.length && css[j] !== ch) {
				if (css[j] === "\\") j++;
				if (css[j] === "\n") line++;
				j++;
			}
			i = j + 1;
			continue;
		}
		if (ch === "\n") line++;
		if (ch === ";" && depth === 0) {
			prelude = "";
			i++;
			continue;
		}
		if (ch === "{") {
			if (depth === 0) {
				const head = prelude.trim();
				if (!/^@layer\s+[a-z-]+$/.test(head)) {
					offenders.push(`L${preludeLine}: ${head.slice(0, maxSelectorLength) || "(空选择器)"}`);
				}
			}
			depth++;
			prelude = "";
			i++;
			continue;
		}
		if (ch === "}") {
			depth--;
			if (depth === 0) prelude = "";
			i++;
			continue;
		}
		if (depth === 0) {
			if (!prelude.trim() && !/\s/.test(ch)) preludeLine = line;
			prelude += ch;
		}
		i++;
	}
	return offenders;
}

/** 从 styles.css 顶部层序声明解析合法层名与顺序 */
function readLayerOrder(): string[] {
	const css = readText(STYLES_CSS);
	const decl = css.match(/@layer\s+([^;]+);/);
	if (!decl) return [];
	return decl[1]!
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean);
}

function listCssFiles(dir: string): string[] {
	const out: string[] = [];
	const walk = (current: string) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			const full = join(current, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && entry.name.endsWith(".css")) out.push(full);
		}
	};
	walk(dir);
	return out.sort();
}

describe("CSS 分层契约（@layer guard, base, theme）", () => {
	it("styles.css 声明层序：guard < base < theme，可在末尾追加组件层", () => {
		const css = readText(STYLES_CSS);
		// 前三个是契约层序；`drawer`/`shell` 等组件层只能追加到最后。
		const order = css.match(/@layer\s+guard\s*,\s*base\s*,\s*theme(?:\s*,\s*[a-z-]+)*\s*;/);
		expect(
			order,
			"web/src/styles.css 必须显式声明层序 `@layer guard, base, theme[, <component>];`（顺序即优先级：普通声明后层 > 前层）",
		).not.toBeNull();
		const firstBaseImport = css.search(/@import\s+["']\.\/styles\/[^"']+\.css["']\s+layer\(base\)\s*;/);
		expect(firstBaseImport, "styles.css 应以 layer(base) @import 引入 styles/*.css 域样式").toBeGreaterThan(-1);
		expect(css.indexOf(order![0])).toBeLessThan(firstBaseImport);
		// CSS Cascade Layers 规范：带 layer() 的 @import 会先建立层序，因此层序声明必须在所有带 layer() 的 @import 之前。
		const firstLayeredImport = css.search(/@import\s+[^;]*\blayer\s*\(/);
		if (firstLayeredImport !== -1) {
			expect(
				css.indexOf(order![0]),
				"@layer 层序声明必须位于所有带 layer(...) 的 @import 之前，否则实际层序会被 @import 抢先反转",
			).toBeLessThan(firstLayeredImport);
		}
	});

	it("styles.css 通过 @import ... layer(base) 引入 styles/*.css 域样式，且文件内部不得再嵌套 @layer", () => {
		const css = readText(STYLES_CSS);
		const imports = [...css.matchAll(/@import\s+["']\.\/styles\/([^"']+\.css)["']\s*([^;]*);/g)];
		expect(imports.length, "styles.css 应以 @import 引入 styles/*.css 域样式").toBeGreaterThan(0);
		expect(
			imports.some((m) => m[1] === "tokens-reset.css"),
			"styles.css 缺少 tokens-reset.css 导入",
		).toBe(true);
		const offenders: string[] = [];
		for (const m of imports) {
			const file = m[1]!;
			const qualifier = (m[2] ?? "").trim();
			// domains.css 是域样式汇总裸入口，drawer.css 内部已显式包在 @layer drawer 中，均保持裸导入避免子层嵌套。
			if (file === "domains.css" || file === "drawer.css") {
				if (qualifier) offenders.push(`${file}（应保持裸导入）`);
				continue;
			}
			if (!/\blayer\s*\(\s*base\s*\)/.test(qualifier)) {
				offenders.push(`${file}（缺少 layer(base) 归层）`);
			}
			const content = readText(join(STYLES_DIR, file));
			if (/^\s*@layer\s+[a-z-]+\s*\{/m.test(content)) {
				offenders.push(`${file}（文件内部不得再写 @layer，避免形成 base.base 嵌套子层）`);
			}
		}
		expect(
			offenders,
			"styles.css 导入的 styles/*.css 必须通过 @import ... layer(base) 归层，文件正文不得再包一层 @layer",
		).toEqual([]);
	});

	it("例外规则所在的 @layer guard { ... }（若存在）必须排在所有 @import 之后", () => {
		const css = readText(STYLES_CSS);
		const guardAt = css.indexOf("@layer guard {");
		if (guardAt === -1) return;
		const lastImportAt = css.lastIndexOf("@import");
		expect(lastImportAt, "styles.css 应包含 @import").toBeGreaterThan(-1);
		expect(
			guardAt,
			"@layer guard { 必须写在所有 @import 之后：同文件内按文本顺序阅读时它才是「例外收口」而不是主体",
		).toBeGreaterThan(lastImportAt);
		const guardBody = css.slice(guardAt);
		expect(guardBody, "@layer guard 内的 !important 是唯一合法用法（用来压内联样式）").toContain("!important");
	});

	it(`styles.css 的 !important 数量 ≤ ${MAX_BASE_IMPORTANT}`, () => {
		const count = countImportant(readText(STYLES_CSS));
		expect(
			count,
			`web/src/styles.css 现有 ${count} 处 !important，上限 ${MAX_BASE_IMPORTANT}（唯一活口：mermaid 运行时内联 style）。` +
				"新增 !important 前先想：同层内用复合类提权；盖主题/三方库普通声明收进 @layer shell 的 shell-overrides.css；" +
				"只有运行时内联 style（如 mermaid d3 .style()）才配写，并写明原因、收进 @layer guard。",
		).toBeLessThanOrEqual(MAX_BASE_IMPORTANT);
	});

	it("styles.css 顶层不得出现无层样式规则（全部规则必须归入 @layer 块）", () => {
		const offenders = findUnlayeredTopLevelRules(readText(STYLES_CSS));
		expect(
			offenders,
			"web/src/styles.css 只允许 @import / @layer 声明与 @layer 块；无层裸规则会压过所有层（含主题），请归入 @layer base 或收进 styles/shell-overrides.css",
		).toEqual([]);
	});

	it("裸导入的 styles/*.css 与组件直引 CSS 顶层不得残留无层规则", () => {
		const domains = readText(DOMAINS_CSS);
		const bareImports: string[] = [];
		for (const m of domains.matchAll(/@import\s+["']\.\/([^"']+\.css)["']([^;]*);/g)) {
			if (!/\blayer\s*\(/.test(m[2] ?? "")) bareImports.push(join(STYLES_DIR, m[1]!));
		}
		expect(bareImports.length, "domains.css 应存在裸导入（文件内自带 @layer）的样式").toBeGreaterThan(0);
		const terminalCss = join(STYLES_DIR, "terminal.css");
		const targets = [...bareImports, ...COMPONENT_CSS_FILES, ...COMPONENT_DIRECT_CSS_FILES];
		const offenders: string[] = [];
		for (const file of targets) {
			const hits = findUnlayeredTopLevelRules(readText(file), file === terminalCss ? Infinity : 80);
			for (const hit of hits) {
				if (file === terminalCss) {
					const head = hit.replace(/^L\d+:\s*/, "");
					const selectors = head
						.split(",")
						.map((selector) => selector.trim())
						.filter(Boolean);
					// terminal.css 只允许保留 xterm 视口底色这一个无层覆盖块（压三方未分层 #000）
					if (selectors.length > 0 && selectors.every((selector) => /\.xterm-viewport$/.test(selector))) {
						continue;
					}
				}
				offenders.push(`${relative(ROOT, file).split("\\").join("/")} ${hit}`);
			}
		}
		expect(
			offenders,
			"裸导入/组件直引 CSS 必须整体包进 @layer base { ... }，顶层不得出现无层规则（无层声明会压过所有层与主题）",
		).toEqual([]);
	});

	it("terminal.css 仅保留一个无层 xterm-viewport 覆盖块且零 !important", () => {
		const terminalCss = join(STYLES_DIR, "terminal.css");
		const css = readText(terminalCss);
		const hits = findUnlayeredTopLevelRules(css, Infinity);
		expect(hits, "terminal.css 顶层只应有 xterm 视口底色一个无层覆盖块").toHaveLength(1);
		const selectors = hits[0]!
			.replace(/^L\d+:\s*/, "")
			.split(",")
			.map((selector) => selector.trim())
			.filter(Boolean);
		expect(selectors.length).toBeGreaterThan(0);
		expect(selectors.every((selector) => /\.xterm-viewport$/.test(selector))).toBe(true);
		expect(countImportant(css), "terminal.css 不得再用 !important 压 xterm.css").toBe(0);
	});

	it("所有 @layer <name> { 块只使用层序声明中定义的合法层名，且 drawer 排在 shell 之前", () => {
		const order = readLayerOrder();
		expect(order, "styles.css 顶部缺少 @layer 层序声明").toContain("base");
		expect(order.indexOf("drawer"), "drawer 层必须排在 shell 之前").toBeGreaterThanOrEqual(0);
		expect(order.indexOf("drawer")).toBeLessThan(order.indexOf("shell"));
		const allowed = new Set(order);
		const offenders: string[] = [];
		const files = [STYLES_CSS, ...listCssFiles(STYLES_DIR), ...COMPONENT_CSS_FILES];
		for (const file of files) {
			const css = readText(file);
			for (const m of css.matchAll(/@layer\s+([a-z0-9-]+)\s*\{/g)) {
				if (!allowed.has(m[1]!)) {
					offenders.push(`${relative(ROOT, file).split("\\").join("/")}: @layer ${m[1]}`);
				}
			}
		}
		expect(offenders, "未知层名不会被层序声明覆盖，会形成新的最高优先级匿名层，请改用已声明层名").toEqual([]);
	});

	it("tokens-reset.css 必须在 domains.css 之前以 layer(base) 导入，保证全局基线先于领域样式", () => {
		const css = readText(STYLES_CSS);
		const tokensImport = css.match(/@import\s+["']\.\/styles\/tokens-reset\.css["']\s+layer\(base\)\s*;/);
		expect(
			tokensImport,
			'styles.css 必须以 @import "./styles/tokens-reset.css" layer(base); 引入全局基线',
		).not.toBeNull();
		const domainsAt = css.indexOf('@import "./styles/domains.css"');
		expect(domainsAt, "styles.css 缺少 domains.css 导入").toBeGreaterThan(-1);
		expect(
			css.indexOf(tokensImport![0]),
			"tokens-reset.css 必须排在 domains.css 之前，否则全局 reset/tokens 会晚于领域样式声明、反向压掉领域覆盖",
		).toBeLessThan(domainsAt);
		const tokens = readText(TOKENS_RESET_CSS);
		expect(tokens, "tokens-reset.css 不应再嵌套 @layer（由 @import layer(base) 归层）").not.toMatch(
			/^\s*@layer\s+[a-z-]+\s*\{/m,
		);
		expect(countImportant(tokens), "tokens-reset.css 不得出现 !important").toBe(0);
	});

	it("需压过主题的覆盖收口在 shell 层（shell-overrides.css 经 domains.css layer(shell) 导入，无 !important）", () => {
		expect(existsSync(SHELL_OVERRIDES_CSS), "缺少 web/src/styles/shell-overrides.css").toBe(true);
		const domains = readText(DOMAINS_CSS);
		expect(domains, "domains.css 必须以 layer(shell) 导入 shell-overrides.css").toMatch(
			/@import\s+["']\.\/shell-overrides\.css["']\s+layer\(shell\)\s*;/,
		);
		const shell = readText(SHELL_OVERRIDES_CSS);
		expect(shell, "shell-overrides.css 不应再嵌套 @layer（由 @import layer(shell) 归层）").not.toMatch(
			/^\s*@layer\s+[a-z-]+\s*\{/m,
		);
		expect(countImportant(shell), "shell-overrides.css 靠层序胜出，不得使用 !important").toBe(0);
	});

	it("web/src/styles/*.css 的 !important 只减不增（仅允许白名单内的存量）", () => {
		const offenders: string[] = [];
		for (const name of readdirSync(STYLES_DIR).filter((f) => f.endsWith(".css"))) {
			const count = countImportant(readText(join(STYLES_DIR, name)));
			const allowed = ALLOWED_STYLES_DIR_IMPORTANT[name] ?? 0;
			if (count > allowed) offenders.push(`styles/${name} (${count} > ${allowed})`);
		}
		expect(
			offenders,
			"web/src/styles/*.css 新增 !important：同层提权用复合类，盖主题/三方库普通声明收进 @layer shell 的 shell-overrides.css",
		).toEqual([]);
	});

	it("themes/**/*.css 里 !important 必须为 0（主题只靠 theme 层胜出）", () => {
		const files = listCssFiles(THEMES_DIR);
		expect(files.length, "themes/ 下应当存在主题样式文件").toBeGreaterThan(0);

		const offenders: string[] = [];
		let total = 0;
		for (const file of files) {
			const count = countImportant(readText(file));
			if (count > 0) offenders.push(`${relative(ROOT, file).split("\\").join("/")} (${count})`);
			total += count;
		}
		expect(
			total,
			"Theme CSS must not use !important — the `@layer theme` wrapper (server/themes.ts) already outranks `@layer base`, " +
				`so !important here only restarts the arms race. Offenders: ${offenders.join(", ") || "(none)"}`,
		).toBe(0);
	});

	it("themes/bases/flow-base.css 不再用 #root 提权重（分层后靠层序而非 ID 权重）", () => {
		const css = readText(FLOW_BASE_CSS);
		expect(
			/#root\s+\.flow-turn/.test(css),
			"themes/bases/flow-base.css 已不需要 `#root .flow-turn` 这类 ID 加权选择器（它属于 theme 层，天然压过 base）",
		).toBe(false);
	});

	it("docs/architecture-core.md 写明分层契约", () => {
		const doc = readText(CORE_DOC);
		expect(doc).toContain("@layer");
		for (const keyword of ["guard", "base", "theme", "!important"]) {
			expect(doc, `docs/architecture-core.md 的分层说明缺少关键字 \`${keyword}\``).toContain(keyword);
		}
		expect(doc).toMatch(/@layer guard, base, theme(?:, [a-z-]+)*;/);
	});

	it("懒加载 @layer base 域样式不得在运行时反压首屏 @layer base 的 @media 响应规则", () => {
		const stylesCss = readText(STYLES_CSS);
		const domainsCss = readText(DOMAINS_CSS);
		const entryBaseFiles: string[] = [];
		for (const m of stylesCss.matchAll(/@import\s+["']\.\/styles\/([^"']+\.css)["']\s+layer\(base\)\s*;/g)) {
			entryBaseFiles.push(m[1]!);
		}
		const allImported = new Set<string>(entryBaseFiles);
		for (const m of (stylesCss + "\n" + domainsCss).matchAll(/@import\s+["']\.\/(?:styles\/)?([^"']+\.css)["']/g)) {
			allImported.add(m[1]!);
		}
		const lazyFiles = readdirSync(STYLES_DIR)
			.filter((f) => f.endsWith(".css") && !allImported.has(f))
			.sort();

		// 解析每个样式文件中的 (selector, media, props) 集合，核对懒加载默认规则不会覆盖首屏 @media 适配
		const parseRules = (css: string) => {
			const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
			const rules: Array<{ sel: string; media: string; props: Set<string> }> = [];
			let i = 0;
			const walk = (mediaStack: string[]) => {
				let buf = "";
				while (i < clean.length) {
					const ch = clean[i++]!;
					if (ch === "}") return;
					if (ch === "{") {
						const head = buf.trim();
						buf = "";
						if (head.startsWith("@media") || head.startsWith("@supports") || head.startsWith("@layer")) {
							walk(head.startsWith("@media") ? [...mediaStack, head] : mediaStack);
						} else if (head.startsWith("@keyframes") || head.startsWith("@-webkit-keyframes")) {
							let depth = 1;
							while (i < clean.length && depth > 0) {
								if (clean[i] === "{") depth++;
								else if (clean[i] === "}") depth--;
								i++;
							}
						} else {
							let body = "";
							let depth = 1;
							while (i < clean.length && depth > 0) {
								const c = clean[i++]!;
								if (c === "{") depth++;
								else if (c === "}") depth--;
								if (depth > 0) body += c;
							}
							const props = new Set([...body.matchAll(/([a-zA-Z-]+)\s*:/g)].map((m) => m[1]!));
							for (const sel of head
								.split(",")
								.map((s) => s.replace(/\s+/g, " ").trim())
								.filter(Boolean)) {
								rules.push({ sel, media: mediaStack.join(" & "), props });
							}
						}
					} else if (ch === ";" && buf.trim().startsWith("@")) {
						buf = "";
					} else {
						buf += ch;
					}
				}
			};
			walk([]);
			return rules;
		};

		const entryMediaRules = entryBaseFiles.flatMap((file) =>
			parseRules(readText(join(STYLES_DIR, file)))
				.filter((r) => r.media.includes("max-width") || r.media.includes("min-width"))
				.map((r) => ({ file, ...r })),
		);

		const collisions: string[] = [];
		for (const lazyFile of lazyFiles) {
			const lazyRules = parseRules(readText(join(STYLES_DIR, lazyFile)));
			for (const lr of lazyRules) {
				for (const er of entryMediaRules) {
					if (lr.sel !== er.sel) continue;
					const shared = [...lr.props].filter((p) => er.props.has(p));
					if (shared.length > 0) {
						collisions.push(
							`lazy styles/${lazyFile} (${lr.media || "default"}) 覆盖 entry styles/${er.file} (${er.media}): ${lr.sel} [${shared.join(", ")}]`,
						);
					}
				}
			}
		}
		expect(
			collisions,
			"懒加载 @layer base 样式在运行时晚于首屏 index.css 插入，会反压首屏 @layer base（含 responsive.css）里的 @media 适配；请将对应 @media 规则迁入懒加载样式文件末尾",
		).toEqual([]);
	});

	it("并行懒加载的设置域 CSS（settings.css 与 settings-mobile.css）不得存在同特指度无互斥属性冲突", () => {
		// 提取单个选择器（无后代组合符）的顶层 compound 类名集合与 (a, b, c) 类特指度，
		// 专门兜底 Promise.all 并行懒加载时因插入顺序不确定导致的样式竞态（如 .modal.settings-modal vs .settings-modal.is-mobile）。
		const parseCompoundRules = (css: string) => {
			const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
			const rules: Array<{ sel: string; classes: Set<string>; negated: Set<string>; props: Set<string> }> = [];
			let i = 0;
			const walk = () => {
				let buf = "";
				while (i < clean.length) {
					const ch = clean[i++]!;
					if (ch === "}") return;
					if (ch === "{") {
						const head = buf.trim();
						buf = "";
						if (head.startsWith("@media") || head.startsWith("@supports") || head.startsWith("@layer")) {
							walk();
						} else if (head.startsWith("@keyframes") || head.startsWith("@-webkit-keyframes")) {
							let depth = 1;
							while (i < clean.length && depth > 0) {
								if (clean[i] === "{") depth++;
								else if (clean[i] === "}") depth--;
								i++;
							}
						} else {
							let body = "";
							let depth = 1;
							while (i < clean.length && depth > 0) {
								const c = clean[i++]!;
								if (c === "{") depth++;
								else if (c === "}") depth--;
								if (depth > 0) body += c;
							}
							const props = new Set([...body.matchAll(/([a-zA-Z-]+)\s*:/g)].map((m) => m[1]!));
							for (const sel of head
								.split(",")
								.map((s) => s.replace(/\s+/g, " ").trim())
								.filter(Boolean)) {
								// 仅检查根级 compound 选择器（如 .modal.settings-modal / .settings-modal.is-mobile）
								if (/[\s>+~]/.test(sel)) continue;
								const negated = new Set<string>();
								const withoutNot = sel.replace(/:not\(([^)]*)\)/g, (_, inner: string) => {
									for (const cm of inner.matchAll(/\.([a-zA-Z0-9_-]+)/g)) negated.add(cm[1]!);
									return "";
								});
								const classes = new Set([...withoutNot.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((m) => m[1]!));
								if (classes.has("settings-modal")) {
									rules.push({ sel, classes, negated, props });
								}
							}
						}
					} else if (ch === ";" && buf.trim().startsWith("@")) {
						buf = "";
					} else {
						buf += ch;
					}
				}
			};
			walk();
			return rules;
		};

		const settingsRules = parseCompoundRules(readText(join(STYLES_DIR, "settings.css")));
		const mobileRules = parseCompoundRules(
			readText(join(WEB_SRC, "components", "settings-mobile", "settings-mobile.css")),
		);
		const races: string[] = [];
		for (const sr of settingsRules) {
			for (const mr of mobileRules) {
				// 显式 :not(...) 互斥不冲突
				const mutuallyExclusive =
					[...sr.negated].some((c) => mr.classes.has(c)) || [...mr.negated].some((c) => sr.classes.has(c));
				if (mutuallyExclusive) continue;
				// 若 settings.css 规则特指度 >= settings-mobile.css（不含 :not 提权），且共享属性，则存在并行懒加载顺序竞态
				if (sr.classes.size >= mr.classes.size) {
					const shared = [...sr.props].filter((p) => mr.props.has(p));
					if (shared.length > 0) {
						races.push(
							`settings.css("${sr.sel}") 与 settings-mobile.css("${mr.sel}") 同/高特指度碰撞 [${shared.join(", ")}]`,
						);
					}
				}
			}
		}
		expect(
			races,
			"settings.css 与 settings-mobile.css 会并行懒加载，禁止出现无 :not(...) 互斥且特指度打平的属性冲突",
		).toEqual([]);
	});
});
