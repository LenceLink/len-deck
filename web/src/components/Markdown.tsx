import {
	createContext,
	memo,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	type ReactNode,
} from "react";
import type { JSX } from "react";
import ReactMarkdown from "react-markdown";
import type { PluggableList } from "unified";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import remarkMath from "remark-math";
import remarkBackslashMath from "../remark-backslash-math";
import { useSingleTildeStrikethrough } from "../markdown-settings";
import { getHighlightPlugin, loadHighlightPlugin, subscribeHighlightPlugin } from "../markdown-highlight-loader";
import { getMathRenderer, loadMathRenderer, subscribeMathRenderer } from "../markdown-math-loader";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import { FiChevronDown, FiChevronRight } from "react-icons/fi";
import { CopyButton } from "./copy-button";
import { RunInTerminalButton } from "./terminal-run-button";
import { splitCodeLines } from "../code-lines";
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
import { useI18n, useT } from "../i18n";
import { PluginFenceBlock } from "./PluginFenceBlock";
import { openFilePreview } from "../file-preview-bridge";
import { openImageLightbox } from "../image-lightbox-bridge";
import { appResourceCrossOrigin, appResourceUrl } from "../base-url";
import { isMobileRuntime } from "../mobile-runtime";
import { appSend, useAppField } from "../app-globals";
import {
	isExternalOrProtocolLink,
	resolveWorkspaceFileUrl,
	normalizeTargetFilePath,
	markdownFileUrlTransform,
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
 * 判断行内代码文本是否为可打开的文件或目录路径。
 * 显式前缀路径允许包含空格（如 `/Users/foo/My Docs/a.md`），排除 URL、命令片段与过长文本。
 */
export function isOpenablePathText(raw: string): boolean {
	if (!raw || raw.length > 260 || /[\r\n\t]/.test(raw)) return false;
	if (/^(https?:|mailto:|tel:|data:|blob:|javascript:)/i.test(raw)) return false;
	if (/[<>|&;`$*()[\]{}'"]/.test(raw)) return false;
	const trimmed = raw.trim();
	if (!trimmed || trimmed !== raw) return false;
	// 排除包含命令行参数标志的片段（如 `ls -l /root/...` 或 `/bin/sh -c`）
	if (/\s-[A-Za-z-]/.test(trimmed)) return false;
	// 明确前缀：~/、/、./、../、Windows 盘符
	if (
		trimmed.startsWith("~/") ||
		trimmed.startsWith("./") ||
		trimmed.startsWith("../") ||
		/^[A-Za-z]:[\\/]/.test(trimmed)
	) {
		return trimmed.length >= 3;
	}
	if (trimmed.startsWith("/")) {
		// 排除单个 / 或纯双斜杠注释
		if (trimmed.length < 2 || trimmed.startsWith("//")) return false;
		// 至少包含一个字母/数字/中文字符
		return /[\p{L}\p{N}]/u.test(trimmed);
	}
	// 无显式前缀的相对路径（必须含 `/` 且不含空白字符，像 `dir/file.ts` 或 `foo/bar/`）
	if (trimmed.includes("/") && !trimmed.includes("//") && !/\s/.test(trimmed)) {
		// 要求末段像文件名（含扩展名）或目录（以 `/` 结尾）
		return /(?:\/|\.[a-zA-Z0-9]{1,10})$/.test(trimmed);
	}
	return false;
}

/** Shared markdown pipeline + codeblock chrome (copy button). Exported so
 *  StreamMarkdown's per-segment renderers reuse the exact same configuration
 *  as this full-document renderer — streaming preview and final render must
 *  be visually identical. */
const remarkGfmNoSingleTilde: PluggableList[number] = [remarkGfm, { singleTilde: false }];
const remarkPlugins: PluggableList = [remarkGfm, remarkMath, remarkBackslashMath];
const remarkPluginsNoMath: PluggableList = [remarkGfm];
const remarkPluginsHardBreaks: PluggableList = [remarkGfm, remarkBreaks, remarkMath, remarkBackslashMath];
const remarkPluginsHardBreaksNoMath: PluggableList = [remarkGfm, remarkBreaks];
const remarkPluginsNoSingleTilde: PluggableList = [remarkGfmNoSingleTilde, remarkMath, remarkBackslashMath];
const remarkPluginsNoMathNoSingleTilde: PluggableList = [remarkGfmNoSingleTilde];
const remarkPluginsHardBreaksNoSingleTilde: PluggableList = [
	remarkGfmNoSingleTilde,
	remarkBreaks,
	remarkMath,
	remarkBackslashMath,
];
const remarkPluginsHardBreaksNoMathNoSingleTilde: PluggableList = [remarkGfmNoSingleTilde, remarkBreaks];

export function linkifyFileMentions(text: string): string {
	if (!text) return text;
	const hasAt = text.includes("@");
	const hasSlash = text.includes("/");
	if (!hasAt && !hasSlash) return text;
	// 跳过代码块、行内代码与已有的 Markdown 链接，避免破坏已有语法
	const segments = text.split(/(```[\s\S]*?```|`[^`\r\n]+`|\[[^\]\r\n]*\]\([^)\r\n]+\))/g);
	const fileRegex = /(^|[\s(（“"'[])@((?:[\w.-]+\/)*[\w.-]+\.(?:[a-zA-Z0-9]{1,10}))(?=[)\s\],.;:!?，。！？’”"']|$)/g;
	// 匹配裸文本路径：支持隐藏目录（如 .lbrain）、行号后缀，以及含空格且带扩展名的文件/目录路径（不跨越独立路径、中文连接词或已结束的 .ext 边界）
	const pathRegex =
		/(^|[\s(（“"'[：:])((?:~\/|\.{1,2}\/|\/)(?:(?:[^\s`"'<>()\[\]，。！？；：、]+(?<!\.[a-zA-Z0-9]{1,10}))(?: (?![~.]?\/|[\u4e00-\u9fff])(?:[^\s`"'<>()\[\]，。！？；：、]+(?<!\.[a-zA-Z0-9]{1,10})))* (?![~.]?\/|[\u4e00-\u9fff])[^\s`"'<>()\[\]，。！？；：、]+\.[a-zA-Z0-9]{1,10}(?::\d+(?:-\d+)?)?|[^\s`"'<>()\[\]，。！？；：、]+))/g;
	for (let i = 0; i < segments.length; i += 2) {
		if (!segments[i]) continue;
		if (hasAt) {
			segments[i] = segments[i].replace(fileRegex, (_match, prefix, path) => {
				return prefix + "[" + "@" + path + "](pi-file://" + encodeURIComponent(path) + ")";
			});
		}
		if (hasSlash) {
			segments[i] = segments[i].replace(pathRegex, (match, prefix, rawPath) => {
				const clean = rawPath.replace(/[.,;:!?]+$/, "");
				const tail = rawPath.slice(clean.length);
				if (!isOpenablePathText(clean)) return match;
				return prefix + "[" + clean + "](pi-path://" + encodeURIComponent(clean) + ")" + tail;
			});
		}
	}
	return segments.join("");
}

/**
 * 转义非数学公式的单 `$`（如 `$1.25`、`${1.2566}` 等货币金额与跨中文段落的误配对），
 * 保留合法行内公式（`$x^2$`、`$\text{...}$`）、块级公式（`$$...$$`）与代码段内的 `$`。
 */
export function escapeNonMathDollars(text: string): string {
	if (!text || !text.includes("$")) return text;
	const segments = text.split(/(```[\s\S]*?```|`[^`\r\n]+`|\[[^\]\r\n]*\]\([^)\r\n]+\))/g);
	for (let sIdx = 0; sIdx < segments.length; sIdx += 2) {
		const seg = segments[sIdx];
		if (!seg || !seg.includes("$")) continue;
		// 按空行分段，CommonMark 单 `$` 行内公式不跨段落
		const parts = seg.split(/(\r?\n[ \t]*\r?\n)/g);
		for (let pIdx = 0; pIdx < parts.length; pIdx += 2) {
			const para = parts[pIdx];
			if (!para || !para.includes("$")) continue;
			// 收集当前段落内所有未转义的单 `$`（跳过 `\$` 与 `$$`）
			const positions: number[] = [];
			for (let i = 0; i < para.length; i++) {
				if (para[i] === "\\") {
					i++;
					continue;
				}
				if (para[i] === "$") {
					if (para[i + 1] === "$") {
						while (i + 1 < para.length && para[i + 1] === "$") i++;
						continue;
					}
					positions.push(i);
				}
			}
			if (positions.length < 2) continue;
			const escapeSet = new Set<number>();
			let idx = 0;
			while (idx < positions.length - 1) {
				const open = positions[idx];
				let matched = false;
				for (let j = idx + 1; j < positions.length; j++) {
					const close = positions[j];
					// Pandoc/GitHub 规则：闭 `$` 后紧跟数字时属于货币符号（如 `$1.3025`），不能闭合公式
					if (close + 1 < para.length && /[0-9]/.test(para[close + 1])) {
						escapeSet.add(open);
						idx++;
						matched = true;
						break;
					}
					const inner = para.slice(open + 1, close);
					// 若候选区间内含中文字符/全角标点且不含 TeX 反斜杠命令，视为普通文本误配对
					if (/[\u4e00-\u9fff，。！？；：（）【】]/.test(inner) && !inner.includes("\\")) {
						escapeSet.add(open);
						idx++;
						matched = true;
						break;
					}
					// 合法行内公式配对
					idx = j + 1;
					matched = true;
					break;
				}
				if (!matched) break;
			}
			if (escapeSet.size > 0) {
				let out = "";
				let last = 0;
				for (const pos of Array.from(escapeSet).sort((a, b) => a - b)) {
					out += para.slice(last, pos) + "\\$";
					last = pos + 1;
				}
				parts[pIdx] = out + para.slice(last);
			}
		}
		segments[sIdx] = parts.join("");
	}
	return segments.join("");
}

export function MarkdownBody({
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
	const highlight = useSyncExternalStore(subscribeHighlightPlugin, getHighlightPlugin, getHighlightPlugin);
	const mathRenderer = useSyncExternalStore(subscribeMathRenderer, getMathRenderer, getMathRenderer);
	// 仅当文本包含代码块时才异步加载 rehype-highlight，加载完成前正常渲染不高亮
	const codeCandidate = text.includes("```") || text.includes("~~~");
	useEffect(() => {
		if (codeCandidate && !highlight) void loadHighlightPlugin();
	}, [codeCandidate, highlight]);
	const mathCandidate = !disableMath && (rawHtml || /[$\\\\]|math/i.test(text));
	useEffect(() => {
		if (mathCandidate && !mathRenderer) void loadMathRenderer();
	}, [mathCandidate, mathRenderer]);
	const highlightPlugins: PluggableList = highlight ? [[highlight, { detect: false, ignoreMissing: true }]] : [];
	const baseRehype: PluggableList =
		!disableMath && mathRenderer
			? [[mathRenderer, { strict: false, throwOnError: false }], ...highlightPlugins]
			: highlightPlugins;
	const rh: PluggableList = rawHtml ? [rehypeRaw, rehypeSanitize, ...baseRehype] : baseRehype;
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
			components={{ pre: PreWithCopy, code: MdCode, a: MdLink, img: MdImage }}
		>
			{processedText}
		</ReactMarkdown>
	);
	return resolvedBaseDir ? <MdBaseDirContext.Provider value={resolvedBaseDir}>{body}</MdBaseDirContext.Provider> : body;
}

export const Markdown = memo(function Markdown({
	text,
	rawHtml = false,
	hardBreaks = false,
	disableMath = false,
	basePath,
	baseDir,
}: MarkdownProps) {
	return (
		<div className="md">
			<MarkdownBody
				text={text}
				rawHtml={rawHtml}
				hardBreaks={hardBreaks}
				disableMath={disableMath}
				basePath={basePath}
				baseDir={baseDir}
			/>
		</div>
	);
});

/** 行内代码识别可打开路径（支持含空格的文件/目录路径） */
function MdCode({ node: _node, className, children, ...rest }: JSX.IntrinsicElements["code"] & { node?: unknown }) {
	const { locale } = useI18n();
	const isZh = locale.startsWith("zh");
	if (!className) {
		const raw =
			typeof children === "string"
				? children
				: Array.isArray(children) && children.every((c) => typeof c === "string")
					? children.join("")
					: "";
		if (raw && !raw.includes("\n")) {
			const clean = raw.replace(/:(\d+)(?::\d+)?$/, "");
			if (isOpenablePathText(clean)) {
				return (
					<a
						href={`pi-path://${encodeURIComponent(clean)}`}
						className="path-pill-code"
						title={(isZh ? "点击打开文件或目录: " : "Click to open file or folder: ") + clean}
						onClick={(e) => {
							e.preventDefault();
							e.stopPropagation();
							appSend({ type: "open_path", path: clean });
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
	const { locale } = useI18n();
	const isZh = locale.startsWith("zh");
	const cwd = useAppField("cwd");
	const baseDir = useContext(MdBaseDirContext);
	if (target.startsWith("pi-path://")) {
		const rawPath = target.slice("pi-path://".length);
		let path = rawPath;
		try {
			path = decodeURIComponent(rawPath);
		} catch {
			path = rawPath;
		}
		return (
			<a
				href={`pi-path://${encodeURIComponent(path)}`}
				className="path-pill"
				title={(isZh ? "点击打开: " : "Click to open: ") + path}
				onClick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					appSend({ type: "open_path", path });
				}}
			>
				{children}
			</a>
		);
	}
	if (target.startsWith("pi-file://")) {
		const rawPath = target.slice("pi-file://".length);
		let filePath = rawPath;
		try {
			filePath = decodeURIComponent(rawPath);
		} catch {
			filePath = rawPath;
		}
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
					openFilePreview({ path: filePath, name: fileName.replace(/^@/, "") });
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
		const effectiveTarget = baseDir ? joinRelativePath(baseDir, target) : target;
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
						if (!appSend({ type: "open_path", path: cleanPath })) {
							openFilePreview({ path: cleanPath, name: fileName });
						}
					}
				}}
				target="_blank"
				rel="noreferrer noopener"
				title={t("markdownPreviewTip", { path: cleanPath })}
			>
				{children}
			</a>
		);
	}
	if (!/^(https?:|mailto:|tel:)/i.test(target)) {
		return (
			<a href={href} {...rest}>
				{children}
			</a>
		);
	}
	return (
		<a {...rest} href={href} target="_blank" rel="noreferrer noopener">
			{children}
		</a>
	);
}

function MdImage({ node: _node, src, alt, ...rest }: JSX.IntrinsicElements["img"] & { node?: unknown }) {
	const rawSrc = String(src ?? "");
	const cwd = useAppField("cwd");
	const baseDir = useContext(MdBaseDirContext);
	let effectiveSrc = rawSrc;
	if (isMobileRuntime() && rawSrc.startsWith("/api/")) {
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

function PreWithCopy({ children, ...props }: JSX.IntrinsicElements["pre"]) {
	useSyncExternalStore(subscribeFenceRegistry, getFenceRegistryVersion, getFenceRegistryVersion);
	const lang = fenceLanguage(children);
	if (lang && hasFenceRenderer(lang)) {
		return <PluginFenceBlock lang={lang} code={childrenText(children)} />;
	}
	return <PlainCodeBlock children={children} {...props} />;
}

function PlainCodeBlock({ children, ...props }: JSX.IntrinsicElements["pre"]) {
	const [collapsed, setCollapsed] = useState(false);
	const { locale } = useI18n();
	const isZh = locale.startsWith("zh");
	const inner =
		children && typeof children === "object" && "props" in children
			? (children as { props?: { children?: ReactNode } }).props?.children
			: children;
	const lines = splitCodeLines(inner);
	const multi = lines.length > 1;
	const numWidth = multi ? `${String(lines.length).length + 1}ch` : undefined;
	const rawCode = codeText(children);
	const lang = fenceLanguage(children);
	const lineLabel = isZh ? `${lines.length} 行` : `${lines.length} ${lines.length === 1 ? "line" : "lines"}`;
	const metaText = lang ? `${lang} · ${lineLabel}` : lineLabel;
	const toggleTitle = collapsed
		? isZh
			? "展开代码块"
			: "Expand code block"
		: isZh
			? "折叠代码块"
			: "Collapse code block";
	return (
		<div className={collapsed ? "codeblock is-collapsed" : "codeblock"}>
			<div className="codeblock-actions">
				<button
					type="button"
					className="codeblock-fold-btn"
					aria-expanded={!collapsed}
					title={toggleTitle}
					onClick={() => setCollapsed((v) => !v)}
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
							<code className="code-line-body">{nodes}</code>
						</div>
					))}
				</pre>
			)}
		</div>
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
