import type { LanguageFn } from "highlight.js";
import { cloneElement, createElement, isValidElement, useEffect, useState, type ReactNode } from "react";
import { splitCodeLines } from "./code-lines";

/** 超过该字符数跳过语法高亮，避免大文件阻塞主线程 */
export const MAX_HIGHLIGHT_CHARS = 250_000;
/** 超过该行数跳过语法高亮 */
export const MAX_HIGHLIGHT_LINES = 4000;
/** 存在超过该长度的单行（如压缩代码）时跳过语法高亮 */
export const MAX_HIGHLIGHT_LINE_LENGTH = 8000;

interface HljsLike {
	getLanguage(name: string): unknown;
	registerLanguage(name: string, language: LanguageFn): void;
	highlight(code: string, options: { language: string; ignoreIllegals?: boolean }): { value: string };
}

/** 补充注册到 highlight.js/lib/common 之外的常用语言（优先补齐 Java 生态与容器/脚本语言） */
const EXTRA_LANGUAGE_LOADERS: Record<string, () => Promise<{ default: LanguageFn }>> = {
	properties: () => import("highlight.js/lib/languages/properties"),
	gradle: () => import("highlight.js/lib/languages/gradle"),
	groovy: () => import("highlight.js/lib/languages/groovy"),
	dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
	scala: () => import("highlight.js/lib/languages/scala"),
	protobuf: () => import("highlight.js/lib/languages/protobuf"),
	powershell: () => import("highlight.js/lib/languages/powershell"),
	dos: () => import("highlight.js/lib/languages/dos"),
	nginx: () => import("highlight.js/lib/languages/nginx"),
	http: () => import("highlight.js/lib/languages/http"),
};

let commonPromise: Promise<HljsLike> | null = null;
let cachedHljs: HljsLike | null = null;
let extraLangsPromise: Promise<Record<string, LanguageFn>> | null = null;
/** 单语言按需加载缓存：按语言名缓存 pending Promise，失败时删除以便重试 */
const extraLangPromises = new Map<string, Promise<LanguageFn | null>>();

/** 按需异步加载 common 之外的补充语言定义（供文件预览与 rehype-highlight 共用） */
export function loadExtraHighlightLanguages(): Promise<Record<string, LanguageFn>> {
	if (!extraLangsPromise) {
		const entries = Object.entries(EXTRA_LANGUAGE_LOADERS);
		extraLangsPromise = Promise.all(
			entries.map(async ([name, loader]) => {
				const mod = await loader();
				return [name, mod.default] as const;
			}),
		)
			.then((pairs) => Object.fromEntries(pairs))
			.catch((err) => {
				extraLangsPromise = null;
				throw err;
			});
	}
	return extraLangsPromise;
}

/**
 * 按需加载单个 common 之外的扩展语言定义。
 * 非扩展语言直接返回 null（不触发任何网络/分包加载）；同一语言复用 pending Promise，失败时清空缓存允许重试。
 */
export function loadExtraHighlightLanguage(lang: string): Promise<LanguageFn | null> {
	if (!Object.hasOwn(EXTRA_LANGUAGE_LOADERS, lang)) return Promise.resolve(null);
	const loader = EXTRA_LANGUAGE_LOADERS[lang];
	const cached = extraLangPromises.get(lang);
	if (cached) return cached;
	const pending = loader()
		.then((mod) => mod.default)
		.catch((err) => {
			extraLangPromises.delete(lang);
			throw err;
		});
	extraLangPromises.set(lang, pending);
	return pending;
}

/** 按文件名推断 highlight.js 语言标识（仅列 common 子集常用语言） */
const EXT_TO_LANG: Record<string, string> = {
	js: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	jsx: "javascript",
	ts: "typescript",
	mts: "typescript",
	cts: "typescript",
	tsx: "typescript",
	java: "java",
	jsp: "java",
	properties: "properties",
	gradle: "gradle",
	groovy: "groovy",
	scala: "scala",
	sc: "scala",
	py: "python",
	pyw: "python",
	go: "go",
	rs: "rust",
	c: "c",
	h: "c",
	cpp: "cpp",
	cc: "cpp",
	cxx: "cpp",
	hpp: "cpp",
	hh: "cpp",
	hxx: "cpp",
	cs: "csharp",
	php: "php",
	rb: "ruby",
	swift: "swift",
	kt: "kotlin",
	kts: "kotlin",
	lua: "lua",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	sql: "sql",
	json: "json",
	jsonc: "json",
	yml: "yaml",
	yaml: "yaml",
	xml: "xml",
	xsd: "xml",
	xsl: "xml",
	xslt: "xml",
	wsdl: "xml",
	pom: "xml",
	svg: "xml",
	html: "xml",
	htm: "xml",
	css: "css",
	scss: "scss",
	less: "less",
	md: "markdown",
	markdown: "markdown",
	diff: "diff",
	patch: "diff",
	ini: "ini",
	toml: "ini",
	conf: "ini",
	env: "bash",
	makefile: "makefile",
	mk: "makefile",
	dockerfile: "dockerfile",
	proto: "protobuf",
	ps1: "powershell",
	psm1: "powershell",
	bat: "dos",
	cmd: "dos",
	nginx: "nginx",
	http: "http",
	pl: "perl",
	pm: "perl",
	r: "r",
	graphql: "graphql",
	gql: "graphql",
	wasm: "wasm",
};

/** 特殊无后缀文件名到语言的映射 */
const BASENAME_TO_LANG: Record<string, string> = {
	dockerfile: "dockerfile",
	makefile: "makefile",
	gnumakefile: "makefile",
	".bashrc": "bash",
	".zshrc": "bash",
	".bash_profile": "bash",
	".profile": "bash",
};

/** 根据文件名推导 highlight.js 语言名称，未知返回 null */
export function inferHighlightLanguage(fileName: string): string | null {
	const base = fileName.trim().split(/[/\\]/).pop()?.toLowerCase() ?? "";
	if (!base) return null;
	if (BASENAME_TO_LANG[base]) return BASENAME_TO_LANG[base];
	const dot = base.lastIndexOf(".");
	if (dot < 0 || dot === base.length - 1) return null;
	const ext = base.slice(dot + 1);
	return EXT_TO_LANG[ext] ?? null;
}

/** 判断文本规模是否适合同步做语法高亮 */
export function canHighlightText(text: string, lineCount: number): boolean {
	if (!text || text.length > MAX_HIGHLIGHT_CHARS || lineCount > MAX_HIGHLIGHT_LINES) {
		return false;
	}
	let start = 0;
	while (start < text.length) {
		const nl = text.indexOf("\n", start);
		const end = nl === -1 ? text.length : nl;
		if (end - start > MAX_HIGHLIGHT_LINE_LENGTH) return false;
		if (nl === -1) break;
		start = nl + 1;
	}
	return true;
}

/** 加载 highlight.js/lib/common 基础引擎并缓存（不触发任何扩展语言下载） */
function loadCommonHighlighter(): Promise<HljsLike> {
	if (cachedHljs) return Promise.resolve(cachedHljs);
	if (!commonPromise) {
		commonPromise = import("highlight.js/lib/common")
			.then((mod) => {
				const hljs = (mod.default ?? mod) as HljsLike;
				cachedHljs = hljs;
				return hljs;
			})
			.catch((err) => {
				commonPromise = null;
				throw err;
			});
	}
	return commonPromise;
}

/**
 * 异步加载 highlight.js/lib/common 并按目标语言按需注册扩展语言。
 * - 传入扩展语言名（如 dockerfile）时仅加载并注册该单一语言；
 * - 传入 common 语言或 null 时不下载任何扩展语言；
 * - 不传参数保持旧行为（加载全部扩展语言），兼容既有调用方。
 */
export async function loadHighlighter(lang?: string | null): Promise<HljsLike> {
	if (lang === undefined) {
		const [hljs, extraLangs] = await Promise.all([loadCommonHighlighter(), loadExtraHighlightLanguages()]);
		for (const [name, fn] of Object.entries(extraLangs)) {
			if (!hljs.getLanguage(name)) hljs.registerLanguage(name, fn);
		}
		return hljs;
	}
	if (lang && Object.hasOwn(EXTRA_LANGUAGE_LOADERS, lang)) {
		const [hljs, fn] = await Promise.all([loadCommonHighlighter(), loadExtraHighlightLanguage(lang)]);
		if (fn && !hljs.getLanguage(lang)) hljs.registerLanguage(lang, fn);
		return hljs;
	}
	return loadCommonHighlighter();
}

/** 若高亮引擎已缓存则同步返回，否则返回 null */
export function getCachedHighlighter(): HljsLike | null {
	return cachedHljs;
}

/** 将 highlight.js 输出的安全 HTML（仅含 span.hljs-*）转为 ReactNode 树 */
function htmlToReactNode(html: string): ReactNode {
	if (typeof DOMParser === "undefined") return null;
	const doc = new DOMParser().parseFromString(html, "text/html");
	let keySeq = 0;
	const convert = (node: Node): ReactNode => {
		if (node.nodeType === 3) {
			return node.textContent ?? "";
		}
		if (node.nodeType === 1) {
			const el = node as HTMLElement;
			const children: ReactNode[] = [];
			for (let i = 0; i < el.childNodes.length; i += 1) {
				const child = convert(el.childNodes[i]);
				if (child !== null && child !== "") children.push(child);
			}
			const className = el.getAttribute("class") || undefined;
			return createElement("span", { key: `hl-${keySeq++}`, className }, ...children);
		}
		return null;
	};
	const nodes: ReactNode[] = [];
	for (let i = 0; i < doc.body.childNodes.length; i += 1) {
		const item = convert(doc.body.childNodes[i]);
		if (item !== null && item !== "") nodes.push(item);
	}
	return nodes;
}

/**
 * 使用已加载的 highlight.js 对整段文本做词法高亮，并拆分为逐行 ReactNode[][]。
 * 若语言不支持、超过大文件阈值或行数不对齐，返回 null 以便回退纯文本渲染。
 */
export function highlightTextToLines(
	hljs: HljsLike,
	text: string,
	fileName: string,
	expectedLineCount: number,
): ReactNode[][] | null {
	const lang = inferHighlightLanguage(fileName);
	if (!lang || !hljs.getLanguage(lang)) return null;
	if (!canHighlightText(text, expectedLineCount)) return null;

	const { value } = hljs.highlight(text, { language: lang, ignoreIllegals: true });
	const tree = htmlToReactNode(value);
	if (tree == null) return null;
	const lines = splitCodeLines(tree);
	// 严格对齐行数，避免尾部空行或异常输入导致行号错位
	if (lines.length !== expectedLineCount) return null;
	return lines;
}

/**
 * 按需加载 highlight.js/lib/common 的共享 React Hook。
 * 仅在 enabled 且文件名可识别语言时触发一次异步加载，加载完成后返回可用的 HljsLike 实例。
 */
export function useCodeHighlighter(fileName: string, enabled = true): HljsLike | null {
	const lang = fileName ? inferHighlightLanguage(fileName) : null;
	// 空文件名沿用旧行为加载全部扩展语言；已知 common 语言不触发扩展下载；扩展语言仅按需加载单一语言
	const legacyLoadAll = !fileName;
	const needsExtra = legacyLoadAll || Boolean(lang && EXTRA_LANGUAGE_LOADERS[lang]);
	const [, bumpVersion] = useState(0);
	const hljs = cachedHljs;
	const extraReady = !needsExtra
		? true
		: legacyLoadAll
			? Boolean(hljs && Object.keys(EXTRA_LANGUAGE_LOADERS).every((name) => hljs.getLanguage(name)))
			: Boolean(hljs && lang && hljs.getLanguage(lang));
	const available = Boolean(hljs && extraReady);

	useEffect(() => {
		if (!enabled || available) return;
		if (fileName && !lang) return;
		let cancelled = false;
		loadHighlighter(legacyLoadAll ? undefined : lang)
			.then(() => {
				if (!cancelled) bumpVersion((v) => v + 1);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [enabled, available, fileName, lang, legacyLoadAll]);
	return available ? hljs : null;
}

export interface DiffHighlightLineInput {
	type: "ctx" | "add" | "del" | "meta";
	text: string;
}

/**
 * 对 diff hunk 的旧版行（ctx+del）与新版行（ctx+add）分别整段高亮，
 * 再映射回原 hunk 行序，确保跨行注释与字符串在 diff 中仍连贯着色。
 */
export function highlightDiffHunkLines(
	hljs: HljsLike | null,
	fileName: string,
	lines: readonly DiffHighlightLineInput[],
): (ReactNode[] | null)[] {
	const result: (ReactNode[] | null)[] = new Array(lines.length).fill(null);
	if (!hljs || lines.length === 0) return result;

	const oldIndices: number[] = [];
	const oldTexts: string[] = [];
	const newIndices: number[] = [];
	const newTexts: string[] = [];

	for (let i = 0; i < lines.length; i += 1) {
		const ln = lines[i];
		if (ln.type === "ctx" || ln.type === "del") {
			oldIndices.push(i);
			oldTexts.push(ln.text);
		}
		if (ln.type === "ctx" || ln.type === "add") {
			newIndices.push(i);
			newTexts.push(ln.text);
		}
	}

	const oldHighlighted =
		oldTexts.length > 0 ? highlightTextToLines(hljs, oldTexts.join("\n"), fileName, oldTexts.length) : null;
	const newHighlighted =
		newTexts.length > 0 ? highlightTextToLines(hljs, newTexts.join("\n"), fileName, newTexts.length) : null;

	if (oldHighlighted) {
		for (let i = 0; i < oldIndices.length; i += 1) {
			result[oldIndices[i]] = oldHighlighted[i];
		}
	}
	if (newHighlighted) {
		for (let i = 0; i < newIndices.length; i += 1) {
			result[newIndices[i]] = newHighlighted[i];
		}
	}
	return result;
}

/** 按字符区间 [start, end) 裁剪高亮后的 ReactNode 树，保留嵌套 span 结构 */
function sliceHighlightNodes(nodes: readonly ReactNode[], start: number, end: number): ReactNode[] {
	if (start >= end) return [];
	let cursor = 0;
	let seq = 0;

	const walk = (node: ReactNode): ReactNode | null => {
		if (typeof node === "string" || typeof node === "number") {
			const s = String(node);
			const nodeStart = cursor;
			const nodeEnd = cursor + s.length;
			cursor = nodeEnd;
			const a = Math.max(start, nodeStart);
			const b = Math.min(end, nodeEnd);
			if (a >= b) return null;
			return s.slice(a - nodeStart, b - nodeStart);
		}
		if (Array.isArray(node)) {
			const out: ReactNode[] = [];
			for (const child of node) {
				const sliced = walk(child);
				if (sliced !== null) out.push(sliced);
			}
			return out.length > 0 ? out : null;
		}
		if (isValidElement<{ children?: ReactNode }>(node)) {
			const kids = node.props.children;
			if (kids == null) return null;
			const slicedKids = walk(kids);
			if (slicedKids === null) return null;
			return cloneElement(node, { key: `sl-${seq++}` }, slicedKids);
		}
		return null;
	};

	const out: ReactNode[] = [];
	for (const n of nodes) {
		const sliced = walk(n);
		if (sliced !== null) out.push(sliced);
	}
	return out;
}

export interface DiffWordPart {
	text: string;
	changed: boolean;
	markClassName: string;
}

/**
 * 渲染单行 diff 内容：将词级变更 <mark> 与语法高亮 <span> 叠加；
 * 任一方缺失时优雅回退。
 */
export function renderHighlightedDiffLine(
	syntaxNodes: ReactNode[] | null | undefined,
	rawText: string,
	wordParts?: readonly DiffWordPart[],
): ReactNode {
	if (!wordParts || wordParts.length === 0) {
		return syntaxNodes && syntaxNodes.length > 0 ? syntaxNodes : rawText;
	}
	let offset = 0;
	return wordParts.map((part, idx) => {
		const start = offset;
		const end = offset + part.text.length;
		offset = end;
		const content = syntaxNodes && syntaxNodes.length > 0 ? sliceHighlightNodes(syntaxNodes, start, end) : part.text;
		return part.changed
			? createElement("mark", { key: idx, className: part.markClassName }, content)
			: createElement("span", { key: idx }, content);
	});
}
