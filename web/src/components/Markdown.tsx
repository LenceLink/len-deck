import {
	Children,
	cloneElement,
	createContext,
	isValidElement,
	memo,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	type CSSProperties,
	type ReactNode,
} from "react";
import type { JSX } from "react";
import ReactMarkdown from "react-markdown";
import type { PluggableList } from "unified";
import { useSingleTildeStrikethrough } from "../markdown-settings";
import {
	remarkPlugins,
	remarkPluginsNoMath,
	remarkPluginsHardBreaks,
	remarkPluginsHardBreaksNoMath,
	remarkPluginsNoSingleTilde,
	remarkPluginsNoMathNoSingleTilde,
	remarkPluginsHardBreaksNoSingleTilde,
	remarkPluginsHardBreaksNoMathNoSingleTilde,
	isOpenablePathText,
	linkifyFileMentions,
	escapeNonMathDollars,
} from "../markdown-helpers";
// 保留历史导出入口：既有单测与外部引用从 Markdown 取用纯 helper
export { isOpenablePathText, linkifyFileMentions, escapeNonMathDollars } from "../markdown-helpers";
import {
	getHighlightLanguages,
	getHighlightPlugin,
	loadHighlightPlugin,
	subscribeHighlightPlugin,
} from "../markdown-highlight-loader";
import { getMathRenderer, loadMathRenderer, subscribeMathRenderer } from "../markdown-math-loader";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import { FiChevronDown, FiChevronRight } from "react-icons/fi";
import { CopyButton } from "./copy-button";
import { RunInTerminalButton } from "./terminal-run-button";
import { splitCodeLines } from "../code-lines";
import { noteUserLayoutChange } from "./scroll-viewport-controller";
import { splitStableMarkdownBlocks } from "../markdown-blocks";
import { childrenText, fenceLanguage } from "./mermaid";
import {
	getFenceRegistryVersion,
	hasFenceRenderer,
	hasMessageWidget,
	loadMessageWidget,
	subscribeFenceRegistry,
	widgetRegistry,
} from "../plugin-fence";
import type { FenceRenderContext } from "../plugin-loader";
import { useT } from "../i18n";
import { PluginFenceBlock } from "./PluginFenceBlock";
import { openFilePreview } from "../file-preview-bridge";
import { openImageLightbox } from "../image-lightbox-bridge";
import { appResourceCrossOrigin, appResourceUrl } from "../base-url";
import { appSend, useAppField } from "../app-globals";
import {
	isExternalOrProtocolLink,
	resolveWorkspaceFileUrl,
	normalizeTargetFilePath,
	markdownFileUrlTransform,
	splitPathLineAnchor,
} from "../workspace-file-url";

interface MarkdownProps {
	text: string;
	rawHtml?: boolean;
	hardBreaks?: boolean;
	disableMath?: boolean;
	/** 当前预览文件的路径或所在目录，用于解析相对链接与图片 */
	basePath?: string;
	baseDir?: string;
}

/** 当前 Markdown 渲染上下文的基础目录（用于 FilePreview 解析相对链接/图片） */
const MdBaseDirContext = createContext("");

/** 标记当前节点是否已处于 <a> 内部，防止行内代码路径再包一层 <a> 造成嵌套非法 HTML */
const MdInLinkContext = createContext(false);

/** GitHub README 常见语义标签补全（defaultSchema 尚未内置部分） */
const EXTRA_GITHUB_RAW_HTML_TAGS = [
	"mark",
	"abbr",
	"dfn",
	"bdo",
	"cite",
	"figure",
	"figcaption",
	"caption",
	"small",
	"time",
	"wbr",
];

/** rawHtml 下的安全清洗白名单：保留默认安全规则，补全 GitHub 常见标签并放行本地/内部文件协议 */
const rawHtmlSanitizeSchema = {
	...defaultSchema,
	tagNames: Array.from(new Set([...(defaultSchema.tagNames ?? []), ...EXTRA_GITHUB_RAW_HTML_TAGS])),
	protocols: {
		...defaultSchema.protocols,
		href: Array.from(new Set([...(defaultSchema.protocols?.href ?? []), "pi-path", "pi-file", "file", "sandbox"])),
		src: Array.from(new Set([...(defaultSchema.protocols?.src ?? []), "file", "sandbox"])),
	},
};

/** 仅当文本含潜在 HTML 标签或注释时才激活 rehype-raw，普通 Markdown 保持零开销与稳定分块 */
const RAW_HTML_SYNTAX_RE = /<(?:!--|\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$))/;
export function hasRawHtmlSyntax(text: string): boolean {
	return RAW_HTML_SYNTAX_RE.test(text);
}

/** 拆分 Markdown 文件首部 YAML frontmatter 与正文（要求内部至少含一行 key: 键值对） */
export function splitMarkdownFrontmatter(text: string): { frontmatter: string; body: string } {
	const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
	if (!match) return { frontmatter: "", body: text };
	const frontmatter = match[1] ?? "";
	if (!/^[ \t]*[A-Za-z0-9_.-]+[ \t]*:/m.test(frontmatter)) return { frontmatter: "", body: text };
	return { frontmatter, body: text.slice(match[0].length) };
}

/** 剥离 Markdown 文件首部 YAML frontmatter（仅用于文件预览，要求内部至少含一行 key: 键值对） */
export function maskMarkdownFrontmatter(text: string): string {
	return splitMarkdownFrontmatter(text).body;
}

const KNOWN_OR_DANGEROUS_SCHEME_RE =
	/^(?:javascript|vbscript|data|about|blob|mailto|tel|http|https|file|sandbox|pi-path|pi-file):/i;
const WINDOWS_DRIVE_LINK_RE = /^[A-Za-z]:[\\/]/;
const BARE_FILE_LINE_LINK_RE = /^[^/:?#\s]+:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/;

function normalizeLocalFileUrlForSanitize(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("?") || trimmed.startsWith("/")) return raw;
	if (WINDOWS_DRIVE_LINK_RE.test(trimmed)) {
		return `file:///${trimmed.replace(/\\/g, "/")}`;
	}
	if (!KNOWN_OR_DANGEROUS_SCHEME_RE.test(trimmed) && BARE_FILE_LINE_LINK_RE.test(trimmed)) {
		return `./${trimmed}`;
	}
	return raw;
}

/**
 * 在 rehype-raw 与 rehype-sanitize 之间归一化本地文件路径链接：
 * - Windows 盘符 `C:/x` → `file:///C:/x`
 * - 无目录前缀的行号链接 `README.md:3` / `.gitignore:3` → `./README.md:3`
 * 避免 rehype-sanitize 将冒号前片段误判为未知协议而剥离 href/src。
 */
function rehypeNormalizeLocalFileLinks() {
	return (tree: unknown) => {
		const visit = (node: unknown) => {
			if (!node || typeof node !== "object") return;
			const el = node as { type?: string; properties?: Record<string, unknown>; children?: unknown[] };
			if (el.type === "element" && el.properties) {
				if (typeof el.properties.href === "string") {
					el.properties.href = normalizeLocalFileUrlForSanitize(el.properties.href);
				}
				if (typeof el.properties.src === "string") {
					el.properties.src = normalizeLocalFileUrlForSanitize(el.properties.src);
				}
			}
			if (Array.isArray(el.children)) {
				for (const child of el.children) visit(child);
			}
		};
		visit(tree);
	};
}

/** 流式代码块折叠态上下文：供 StreamMarkdown 在未闭合围栏与正式渲染切换时保留折叠态 */
export const CodeBlockFoldContext = createContext<{
	collapsed: boolean;
	setCollapsed: (next: boolean) => void;
} | null>(null);

/** 将相对路径基于 baseDir 拼接并规范化（处理 `.` 和 `..`） */
function joinRelativePath(baseDir: string, rel: string): string {
	const raw = rel.split(/[?#]/)[0];
	if (
		!raw ||
		raw.startsWith("/") ||
		raw.startsWith("~/") ||
		/^[A-Za-z]:[\\/]/.test(raw) ||
		/^(?:file:\/\/|sandbox:)/i.test(raw)
	)
		return raw;
	const base = baseDir.replace(/\/+$/, "");
	if (!base) return raw;
	const parts = `${base}/${raw}`.split("/");
	const out: string[] = [];
	const leadingSlash = base.startsWith("/");
	for (const seg of parts) {
		if (!seg || seg === ".") continue;
		if (seg === "..") {
			if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
			else if (!leadingSlash) out.push("..");
		} else {
			out.push(seg);
		}
	}
	return (leadingSlash ? "/" : "") + out.join("/");
}

/** 从文件路径提取父目录 */
function dirnameOfPath(filePath?: string): string {
	if (!filePath) return "";
	const norm = filePath.replace(/\\/g, "/");
	const idx = norm.lastIndexOf("/");
	return idx > 0 ? norm.slice(0, idx) : idx === 0 ? "/" : "";
}

/**
 * 单块 Markdown 渲染体（memo 包裹）：流式追加时文本未变的块整体跳过重解析。
 */
export const MarkdownBody = memo(function MarkdownBody({
	text,
	rawHtml = false,
	hardBreaks = false,
	disableMath = false,
	basePath,
	baseDir,
}: {
	text: string;
	rawHtml?: boolean;
	hardBreaks?: boolean;
	disableMath?: boolean;
	basePath?: string;
	baseDir?: string;
}) {
	const effectiveRawHtml = rawHtml && hasRawHtmlSyntax(text);
	const highlight = useSyncExternalStore(subscribeHighlightPlugin, getHighlightPlugin, getHighlightPlugin);
	const mathRenderer = useSyncExternalStore(subscribeMathRenderer, getMathRenderer, getMathRenderer);
	// 仅当文本包含代码块时才异步加载 rehype-highlight，加载完成前正常渲染不高亮
	const codeCandidate = text.includes("```") || text.includes("~~~");
	useEffect(() => {
		if (codeCandidate && !highlight) void loadHighlightPlugin();
	}, [codeCandidate, highlight]);
	const mathCandidate = !disableMath && /[$\\]|math/i.test(text);
	useEffect(() => {
		if (mathCandidate && !mathRenderer) void loadMathRenderer();
	}, [mathCandidate, mathRenderer]);
	const rh = useMemo<PluggableList>(() => {
		const extraLanguages = getHighlightLanguages();
		const highlightPlugins: PluggableList = highlight
			? [
					[
						highlight,
						{
							detect: false,
							ignoreMissing: true,
							...(extraLanguages ? { languages: extraLanguages } : {}),
						},
					],
				]
			: [];
		const baseRehype: PluggableList =
			!disableMath && mathRenderer
				? [[mathRenderer, { strict: false, throwOnError: false }], ...highlightPlugins]
				: highlightPlugins;
		return effectiveRawHtml
			? [rehypeRaw, rehypeNormalizeLocalFileLinks, [rehypeSanitize, rawHtmlSanitizeSchema], ...baseRehype]
			: baseRehype;
	}, [highlight, disableMath, mathRenderer, effectiveRawHtml]);
	const processedText = useMemo(() => escapeNonMathDollars(linkifyFileMentions(text)), [text]);
	const singleTilde = useSingleTildeStrikethrough();
	const activeRemarks = singleTilde
		? disableMath
			? hardBreaks
				? remarkPluginsHardBreaksNoMath
				: remarkPluginsNoMath
			: hardBreaks
				? remarkPluginsHardBreaks
				: remarkPlugins
		: disableMath
			? hardBreaks
				? remarkPluginsHardBreaksNoMathNoSingleTilde
				: remarkPluginsNoMathNoSingleTilde
			: hardBreaks
				? remarkPluginsHardBreaksNoSingleTilde
				: remarkPluginsNoSingleTilde;
	const resolvedBaseDir = baseDir ?? dirnameOfPath(basePath);
	const body = (
		<ReactMarkdown
			remarkPlugins={activeRemarks}
			rehypePlugins={rh}
			urlTransform={markdownFileUrlTransform}
			components={MARKDOWN_COMPONENTS}
		>
			{processedText}
		</ReactMarkdown>
	);
	return resolvedBaseDir ? <MdBaseDirContext.Provider value={resolvedBaseDir}>{body}</MdBaseDirContext.Provider> : body;
});

const MARKDOWN_COMPONENTS = { pre: PreWithCopy, code: MdCode, a: MdLink, img: MdImage, table: MdTable };

export const Markdown = memo(function Markdown({
	text,
	rawHtml = false,
	hardBreaks = false,
	disableMath = false,
	basePath,
	baseDir,
}: MarkdownProps) {
	const effectiveRawHtml = rawHtml && hasRawHtmlSyntax(text);
	// 实际含 HTML 时可能跨块闭合，保守整段渲染；普通 Markdown 仍按稳定块切分以命中 memo
	const blocks = useMemo(() => (effectiveRawHtml ? [text] : splitStableMarkdownBlocks(text)), [text, effectiveRawHtml]);
	return (
		<div className="md">
			{blocks.length === 1 ? (
				<MarkdownBody
					text={text}
					rawHtml={effectiveRawHtml}
					hardBreaks={hardBreaks}
					disableMath={disableMath}
					basePath={basePath}
					baseDir={baseDir}
				/>
			) : (
				blocks.map((block, idx) => (
					<MarkdownBody
						key={idx}
						text={block}
						rawHtml={effectiveRawHtml}
						hardBreaks={hardBreaks}
						disableMath={disableMath}
						basePath={basePath}
						baseDir={baseDir}
					/>
				))
			)}
		</div>
	);
});

/** 行内代码识别可打开路径（支持含空格的文件/目录路径） */
function MdCode({ node: _node, className, children, ...rest }: JSX.IntrinsicElements["code"] & { node?: unknown }) {
	const t = useT();
	const inLink = useContext(MdInLinkContext);
	if (!className && !inLink) {
		const raw =
			typeof children === "string"
				? children
				: Array.isArray(children) && children.every((c) => typeof c === "string")
					? children.join("")
					: "";
		if (raw && !raw.includes("\n")) {
			// 保留 `:行号` / `#L行号`，否则点击后预览只能停在文件顶部
			const { path: clean, lineAnchor } = splitPathLineAnchor(raw);
			if (isOpenablePathText(clean)) {
				return (
					<a
						href={`pi-path://${encodeURIComponent(clean)}`}
						className="path-pill-code"
						title={t("mdOpenFileOrFolder", { path: clean })}
						onClick={(e) => {
							e.preventDefault();
							e.stopPropagation();
							appSend({ type: "open_path", path: clean + lineAnchor });
						}}
					>
						<code {...rest}>{children}</code>
					</a>
				);
			}
		}
	}
	return (
		<code className={className} {...rest}>
			{children}
		</code>
	);
}

function MdLink({ node: _node, href, children, ...rest }: JSX.IntrinsicElements["a"] & { node?: unknown }) {
	const target = String(href ?? "");
	const t = useT();
	const cwd = useAppField("cwd");
	const baseDir = useContext(MdBaseDirContext);
	const wrappedChildren = <MdInLinkContext.Provider value={true}>{children}</MdInLinkContext.Provider>;
	if (target.startsWith("pi-path://")) {
		const rawPath = target.slice("pi-path://".length);
		let decoded = rawPath;
		try {
			decoded = decodeURIComponent(rawPath);
		} catch {
			decoded = rawPath;
		}
		const { path, lineAnchor } = splitPathLineAnchor(decoded);
		return (
			<a
				href={`pi-path://${encodeURIComponent(path)}`}
				className="path-pill"
				title={t("mdOpenPath", { path })}
				onClick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					appSend({ type: "open_path", path: path + lineAnchor });
				}}
			>
				{wrappedChildren}
			</a>
		);
	}
	if (target.startsWith("pi-file://")) {
		const rawPath = target.slice("pi-file://".length);
		let decoded = rawPath;
		try {
			decoded = decodeURIComponent(rawPath);
		} catch {
			decoded = rawPath;
		}
		const { path: filePath, startLine, endLine } = splitPathLineAnchor(decoded);
		const fileName =
			typeof children === "string" && children.trim() ? children.trim() : (filePath.split("/").pop() ?? filePath);
		return (
			<button
				type="button"
				className="file-pill"
				title={t("markdownPreviewFileTip", { path: filePath })}
				onClick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					openFilePreview({ path: filePath, name: fileName.replace(/^@/, ""), startLine, endLine });
				}}
			>
				<span className="file-pill-icon" aria-hidden="true">
					📄
				</span>
				<span className="file-pill-name">{fileName}</span>
			</button>
		);
	}
	if (!isExternalOrProtocolLink(target)) {
		// 先拆行号再拼 baseDir / 归一化，避免行号被 normalizeTargetFilePath 当成路径尾部剥掉
		const { path: linkPath, lineAnchor, startLine, endLine } = splitPathLineAnchor(target);
		const effectiveTarget = baseDir ? joinRelativePath(baseDir, linkPath) : linkPath;
		const cleanPath = normalizeTargetFilePath(effectiveTarget, cwd);
		const fileName = cleanPath.split("/").pop() || cleanPath;
		const webUrl = resolveWorkspaceFileUrl(effectiveTarget, cwd);
		return (
			<a
				{...rest}
				href={webUrl}
				onClick={(e) => {
					if (e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
						e.preventDefault();
						e.stopPropagation();
						if (!appSend({ type: "open_path", path: cleanPath + lineAnchor })) {
							openFilePreview({ path: cleanPath, name: fileName, startLine, endLine });
						}
					}
				}}
				target="_blank"
				rel="noreferrer noopener"
				title={t("markdownPreviewTip", { path: cleanPath })}
			>
				{wrappedChildren}
			</a>
		);
	}
	if (target.startsWith("#") && target.length > 1) {
		return (
			<a
				href={href}
				{...rest}
				onClick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					const rawFrag = target.slice(1);
					let decoded = rawFrag;
					try {
						decoded = decodeURIComponent(rawFrag);
					} catch {
						decoded = rawFrag;
					}
					const container = e.currentTarget.closest(".fp-markdown-zoom, .md") ?? document;
					const candidates = [decoded, `user-content-${decoded}`];
					if (decoded.startsWith("user-content-")) {
						candidates.push(decoded.slice("user-content-".length));
					}
					for (const id of candidates) {
						if (!id) continue;
						const el = container.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
						if (el) {
							el.scrollIntoView({ behavior: "smooth", block: "start" });
							return;
						}
					}
				}}
			>
				{wrappedChildren}
			</a>
		);
	}
	if (!/^(https?:|mailto:|tel:)/i.test(target)) {
		return (
			<a href={href} {...rest}>
				{wrappedChildren}
			</a>
		);
	}
	return (
		<a {...rest} href={href} target="_blank" rel="noreferrer noopener">
			{wrappedChildren}
		</a>
	);
}

function MdImage({ node: _node, src, alt, ...rest }: JSX.IntrinsicElements["img"] & { node?: unknown }) {
	const rawSrc = String(src ?? "");
	const cwd = useAppField("cwd");
	const baseDir = useContext(MdBaseDirContext);
	let effectiveSrc = rawSrc;
	// 桌面端与移动端统一优先处理 /api/ 绝对接口路径，避免被误当工作区相对路径二次包装成 /api/file?path=%2Fapi%2F...
	if (rawSrc.startsWith("/api/")) {
		effectiveSrc = appResourceUrl(rawSrc);
	} else if (
		rawSrc &&
		!isExternalOrProtocolLink(rawSrc) &&
		!rawSrc.startsWith("data:") &&
		!rawSrc.startsWith("blob:")
	) {
		const resolvedTarget = baseDir ? joinRelativePath(baseDir, rawSrc) : rawSrc;
		effectiveSrc = resolveWorkspaceFileUrl(resolvedTarget, cwd);
	}
	if (appResourceCrossOrigin(effectiveSrc)) effectiveSrc = appResourceUrl(effectiveSrc);
	return (
		<button
			type="button"
			className="image-preview-trigger"
			aria-label={alt || "Image preview"}
			onClick={(e) => {
				e.preventDefault();
				e.stopPropagation();
				openImageLightbox({ src: effectiveSrc, alt });
			}}
		>
			<img
				{...rest}
				crossOrigin={appResourceCrossOrigin(effectiveSrc) ?? rest.crossOrigin}
				src={effectiveSrc}
				alt={alt}
				loading="lazy"
			/>
		</button>
	);
}

/**
 * 读取表格首行的列数与最长表头文本长度：
 * 列数用于窄屏最小宽度；长表头表（如多列对比表）在手机上需要更宽的列，避免长文本被挤成大量换行。
 */
function tableInfo(children: ReactNode): { count: number; maxLabelLength: number } {
	let cells: ReactNode[] = [];
	const visit = (nodes: ReactNode): boolean => {
		for (const node of Children.toArray(nodes)) {
			if (!isValidElement(node)) continue;
			if (node.type === "tr") {
				cells = Children.toArray((node.props as { children?: ReactNode }).children).filter(
					(cell) => isValidElement(cell) && (cell.type === "th" || cell.type === "td"),
				);
				return true;
			}
			if (visit((node.props as { children?: ReactNode }).children)) return true;
		}
		return false;
	};
	visit(children);
	const labels = cells.map((cell) => {
		if (!isValidElement(cell)) return "";
		return childrenText((cell.props as { children?: ReactNode }).children).trim();
	});
	return {
		count: cells.length,
		maxLabelLength: labels.reduce((max, label) => Math.max(max, label.length), 0),
	};
}

/**
 * 表格外层统一套滚动容器：
 * `<table>` 自身设 display:block 时，内部匿名表格会按内容收缩，流式追加内容会让
 * 表格可视宽度不断变宽；改为外层 div 承担横向滚动，table 保持 width:100% 的稳定宽度。
 */
function MdTable({ node: _node, children, style, ...rest }: JSX.IntrinsicElements["table"] & { node?: unknown }) {
	const { count: columnCount, maxLabelLength } = tableInfo(children);
	const tableStyle = columnCount > 0 ? ({ ...style, "--md-table-cols": String(columnCount) } as CSSProperties) : style;
	// 长表头通常意味着多列对比表；手机上给每列 200px 保底，避免内容列被挤成竖排
	const className = maxLabelLength >= 18 ? [rest.className, "md-table-wide"].filter(Boolean).join(" ") : rest.className;
	return (
		<div className="md-table-wrap">
			<table {...rest} className={className} style={tableStyle}>
				{children}
			</table>
		</div>
	);
}

function PreWithCopy({ node: _node, children, ...props }: JSX.IntrinsicElements["pre"] & { node?: unknown }) {
	useSyncExternalStore(subscribeFenceRegistry, getFenceRegistryVersion, getFenceRegistryVersion);
	const lang = fenceLanguage(children);
	if (lang && hasFenceRenderer(lang)) {
		return <PluginFenceBlock lang={lang} code={childrenText(children)} />;
	}
	return <PlainCodeBlock children={children} {...props} />;
}

function PlainCodeBlock({ node: _node, children, ...props }: JSX.IntrinsicElements["pre"] & { node?: unknown }) {
	const sharedFold = useContext(CodeBlockFoldContext);
	const [localCollapsed, setLocalCollapsed] = useState(false);
	const collapsed = sharedFold ? sharedFold.collapsed : localCollapsed;
	const toggleCollapsed = () => {
		// 代码块展开/收起是用户显式改布局：不参与自由浏览阅读锚点补偿
		noteUserLayoutChange();
		return sharedFold ? sharedFold.setCollapsed(!collapsed) : setLocalCollapsed((v) => !v);
	};
	const t = useT();
	const inner =
		children && typeof children === "object" && "props" in children
			? (children as { props?: { children?: ReactNode } }).props?.children
			: children;
	const lines = splitCodeLines(inner);
	const multi = lines.length > 1;
	const numWidth = multi ? `${String(lines.length).length + 1}ch` : undefined;
	const rawCode = codeText(children);
	const lang = fenceLanguage(children);
	const lineLabel = t("mdCodeLines", { count: lines.length });
	const metaText = lang ? `${lang} · ${lineLabel}` : lineLabel;
	const toggleTitle = collapsed ? t("mdExpandCodeBlock") : t("mdCollapseCodeBlock");
	return (
		<div className={collapsed ? "codeblock is-collapsed" : "codeblock"}>
			<div className="codeblock-actions">
				<button
					type="button"
					className="codeblock-fold-btn"
					data-disclosure=""
					aria-expanded={!collapsed}
					title={toggleTitle}
					onClick={toggleCollapsed}
				>
					{collapsed ? <FiChevronRight size={14} aria-hidden="true" /> : <FiChevronDown size={14} aria-hidden="true" />}
					<span className="codeblock-fold-meta">{metaText}</span>
				</button>
				<RunInTerminalButton code={rawCode} />
				<CopyButton text={rawCode} />
			</div>
			{!collapsed && (
				<pre {...props}>
					{lines.map((nodes, i) => (
						<div className="code-line" key={i}>
							{multi && (
								<span className="code-num" style={numWidth ? { width: numWidth } : undefined}>
									{i + 1}
								</span>
							)}
							<code className="code-line-body">
								{nodes.map((node, j) =>
									isValidElement(node) && node.key == null ? cloneElement(node, { key: j }) : node,
								)}
							</code>
						</div>
					))}
				</pre>
			)}
		</div>
	);
}

/**
 * 流式未闭合代码块的展示：复用正式代码块外壳（头部/行号/复制），
 * 只把开围栏那一行从代码内容里去掉，避免流式过程中闪出 ```js 字样。
 */
export function StreamingCodeBlock({ text }: { text: string }) {
	const newline = text.indexOf("\n");
	const firstLine = newline >= 0 ? text.slice(0, newline) : text;
	const match = /^ {0,3}(?:`{3,}|~{3,})\s*([^\s`]*)/.exec(firstLine);
	const lang = match?.[1] ?? "";
	const code = newline >= 0 ? text.slice(newline + 1) : "";
	return (
		<PlainCodeBlock>
			<code className={lang ? `language-${lang}` : undefined}>{code}</code>
		</PlainCodeBlock>
	);
}

function codeText(children: unknown): string {
	if (typeof children === "string") return children;
	if (Array.isArray(children)) return children.map(codeText).join("");
	if (children && typeof children === "object" && "props" in children) {
		const props = (children as { props?: { children?: unknown } }).props;
		return codeText(props?.children);
	}
	return "";
}

export function PluginWidgetBlock({ type, code, children }: { type: string; code: string; children: ReactNode }) {
	const holderRef = useRef<HTMLDivElement>(null);
	const [el, setEl] = useState<HTMLElement | null>(null);
	useEffect(() => {
		let cancelled = false;
		setEl(null);
		if (!hasMessageWidget(type)) return;
		void loadMessageWidget(type).then(async (renderer) => {
			if (cancelled || !renderer) return;
			try {
				const ctx: FenceRenderContext = {
					pluginId: widgetRegistry.get(type) ?? type,
					send: () => undefined,
					onData: () => () => undefined,
				};
				const result = await renderer(code, ctx);
				if (!cancelled && result instanceof HTMLElement) setEl(result);
			} catch (err) {
				console.error(`[plugin-widget:${type}] 渲染失败:`, err); // developer log, not UI text (guard: reason data)
			}
		});
		return () => {
			cancelled = true;
		};
	}, [type, code]);
	useEffect(() => {
		const holder = holderRef.current;
		if (holder) {
			holder.replaceChildren();
			if (el) holder.appendChild(el);
		}
	}, [el]);
	if (!el) return <>{children}</>;
	return <div className="plugin-widget" ref={holderRef} />;
}
