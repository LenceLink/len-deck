import { createHash } from "node:crypto";
import { createLogger } from "./logger.js";
import { runWithRawFetch } from "./raw-fetch.js";
import type { FreeTranslateMode } from "../shared/quick-ask-translate.js";

const log = createLogger("free-translate");

/** 免费机翻可选模式：auto 为 google-gtx 优先、edge 自动回退 */
export type { FreeTranslateMode };

/** 实际命中的免费翻译通道标识 */
export type FreeTranslateProvider = "free/google-gtx" | "free/edge";

export interface FreeTranslateResult {
	/** 翻译后的文本（已还原代码块与路径占位符） */
	text: string;
	/** 实际命中的免费通道 */
	provider: FreeTranslateProvider;
	/** 是否命中服务端内存缓存 */
	cached: boolean;
}

export interface FreeTranslateOptions {
	/** 目标语言码，如 zh-CN / zh-TW / en / ja / ko / auto */
	targetLang?: string;
	/** 渠道模式，默认 auto（google-gtx → edge） */
	mode?: FreeTranslateMode;
	/** 外部取消信号 */
	signal?: AbortSignal;
	/** 单通道超时（毫秒），默认 4500ms */
	timeoutMs?: number;
	/** 可注入 fetch（供单测使用） */
	fetcher?: typeof fetch;
}

export const MAX_FREE_TRANSLATE_LENGTH = 65_536;
const DEFAULT_PROVIDER_TIMEOUT_MS = 4_500;
const TOTAL_TRANSLATE_TIMEOUT_MS = 25_000;
const MAX_CHUNK_CHARS = 3_500;
const CACHE_MAX_ENTRIES = 500;
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const STICKY_MS = 10 * 60 * 1000;
const GOOGLE_GTX_URL = "https://translate.googleapis.com/translate_a/single";
const EDGE_TRANSLATE_URL = "https://edge.microsoft.com/translate/translatetext";
const DEFAULT_UA =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

export interface LangEntry {
	lang: string;
	google: string;
	edge: string;
}

const LANG_MAP: Record<string, LangEntry> = {
	"zh-CN": { lang: "zh-CN", google: "zh-CN", edge: "zh-Hans" },
	"zh-TW": { lang: "zh-TW", google: "zh-TW", edge: "zh-Hant" },
	en: { lang: "en", google: "en", edge: "en" },
	ja: { lang: "ja", google: "ja", edge: "ja" },
	ko: { lang: "ko", google: "ko", edge: "ko" },
	de: { lang: "de", google: "de", edge: "de" },
	fr: { lang: "fr", google: "fr", edge: "fr" },
	es: { lang: "es", google: "es", edge: "es" },
	ru: { lang: "ru", google: "ru", edge: "ru" },
	pt: { lang: "pt", google: "pt", edge: "pt" },
	"pt-BR": { lang: "pt-BR", google: "pt", edge: "pt" },
	it: { lang: "it", google: "it", edge: "it" },
	tr: { lang: "tr", google: "tr", edge: "tr" },
	vi: { lang: "vi", google: "vi", edge: "vi" },
	th: { lang: "th", google: "th", edge: "th" },
};

const VALID_MODES = new Set<FreeTranslateMode>(["auto", "google", "edge"]);

export function isValidFreeTranslateMode(value: unknown): value is FreeTranslateMode {
	return typeof value === "string" && VALID_MODES.has(value as FreeTranslateMode);
}

/** 归一化目标语言；auto 按文本是否以中文为主在 zh-CN 与 en 之间切换 */
export function resolveFreeTargetLang(targetLang: string | undefined, text: string): LangEntry {
	const raw = (targetLang ?? "").trim();
	if (raw && raw !== "auto") {
		if (Object.hasOwn(LANG_MAP, raw)) return LANG_MAP[raw];
		const lower = raw.replaceAll("_", "-").toLowerCase();
		for (const [key, entry] of Object.entries(LANG_MAP)) {
			if (key.toLowerCase() === lower) return entry;
		}
		// 前缀匹配（如 en-US -> en，zh-HK -> zh-TW）
		if (lower.startsWith("zh-tw") || lower.startsWith("zh-hk") || lower.startsWith("zh-hant")) {
			return LANG_MAP["zh-TW"];
		}
		if (lower.startsWith("zh")) return LANG_MAP["zh-CN"];
		const prefix = lower.split("-")[0];
		if (prefix && Object.hasOwn(LANG_MAP, prefix)) return LANG_MAP[prefix];
	}
	const cjkCount = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
	const latinCount = (text.match(/[A-Za-z]/g) ?? []).length;
	// 明显以中文为主时译为英文，其余情况默认译为简体中文（思考过程多为英文）。
	return cjkCount > 0 && cjkCount * 2 >= latinCount ? LANG_MAP.en : LANG_MAP["zh-CN"];
}

export interface MaskedToken {
	index: number;
	placeholder: string;
	value: string;
	kind: "fenced-code" | "hr" | "inline-code" | "url" | "file-path";
}

const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})/;
const HR_LINE_RE = /^[ \t]*(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})\r?$/;
const INLINE_CODE_RE = /(`+)([^`\n]+?)\1/g;
const URL_RE = /https?:\/\/[^\s<>()]+/gi;
const WIN_PATH_RE = /\b[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n\s]+\\)*[^\\/:*?"<>|\r\n\s]+/g;
// 匹配绝对/相对或带目录的项目路径，但避开占位符与纯数字比值（如 1/2）。
const POSIX_PATH_RE =
	/(?<![A-Za-z0-9_:/.-])(?:\.{0,2}\/|[A-Za-z0-9_.-]+\/)(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+(?:\.[A-Za-z0-9]{1,12}|\/)?(?![A-Za-z0-9_/.-])/g;
const UNMASK_RE = /[｛{]{2}\s*(\d+)\s*[｝}]{2}/g;

function trimUrlTrailingPunctuation(raw: string): { url: string; suffix: string } {
	let end = raw.length;
	while (end > 0 && /[.,;:!?'")\]>}，。；：！？）》】]/.test(raw[end - 1])) {
		end -= 1;
	}
	return { url: raw.slice(0, end), suffix: raw.slice(end) };
}

/** 保护 Markdown 代码块、分隔线、行内代码、URL 与文件路径，避免被机翻破坏 */
export function maskTechnicalMarkdown(text: string): { masked: string; tokens: MaskedToken[] } {
	const input = String(text ?? "");
	if (!input) return { masked: "", tokens: [] };

	const usedIndices = new Set<number>();
	for (const match of input.matchAll(UNMASK_RE)) {
		usedIndices.add(Number(match[1]));
	}

	let nextIdx = 0;
	const tokens: MaskedToken[] = [];
	const register = (value: string, kind: MaskedToken["kind"]): string => {
		while (usedIndices.has(nextIdx)) nextIdx += 1;
		const index = nextIdx;
		usedIndices.add(index);
		nextIdx += 1;
		const placeholder = `{{${index}}}`;
		tokens.push({ index, placeholder, value, kind });
		return placeholder;
	};

	// Pass 1：逐行状态机提取围栏代码块与分隔线，避免跨行正则误匹配。
	const lines = input.split("\n");
	const outLines: string[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		const openMatch = FENCE_OPEN_RE.exec(line);
		if (openMatch) {
			const fenceChar = openMatch[2][0];
			const fenceLen = openMatch[2].length;
			const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*\\r?$`);
			const blockLines = [line];
			i += 1;
			while (i < lines.length) {
				blockLines.push(lines[i]);
				if (closeRe.test(lines[i])) {
					i += 1;
					break;
				}
				i += 1;
			}
			outLines.push(register(blockLines.join("\n"), "fenced-code"));
			continue;
		}
		if (HR_LINE_RE.test(line)) {
			outLines.push(register(line, "hr"));
			i += 1;
			continue;
		}
		outLines.push(line);
		i += 1;
	}

	let masked = outLines.join("\n");

	// Pass 2：行内代码。
	masked = masked.replace(INLINE_CODE_RE, (match) => register(match, "inline-code"));

	// Pass 3：URL（保留紧贴末尾的标点符号）。
	masked = masked.replace(URL_RE, (match) => {
		const { url, suffix } = trimUrlTrailingPunctuation(match);
		if (!url) return match;
		return `${register(url, "url")}${suffix}`;
	});

	// Pass 4：Windows / POSIX 文件路径。
	masked = masked.replace(WIN_PATH_RE, (match) => register(match, "file-path"));
	masked = masked.replace(POSIX_PATH_RE, (match) => {
		// 跳过明显不是文件路径的占位符、纯数字斜杠（如 2026/12/25）或常见英文斜杠词组（如 read/write/execute）。
		if (/^\d+(?:\/\d+)+$/.test(match)) return match;
		if (match.includes("{{") || match.includes("}}")) return match;
		const hasPathPrefix = match.startsWith("/") || match.startsWith("./") || match.startsWith("../");
		const hasExtension = /\.[A-Za-z0-9]{1,12}$/.test(match);
		const looksLikeMultiDirPath =
			(match.match(/\//g) ?? []).length >= 2 &&
			(match.includes(".") || match.includes("_") || match.includes("-") || match.endsWith("/"));
		const looksLikePath = hasPathPrefix || hasExtension || looksLikeMultiDirPath;
		if (!looksLikePath) return match;
		return register(match, "file-path");
	});

	return { masked, tokens };
}

/** 将机翻结果中的占位符按容错规则还原为原始内容（兼容空格与全角大括号） */
export function unmaskTechnicalMarkdown(text: string, tokens: MaskedToken[]): string {
	if (!tokens.length || !text) return text;
	const byIndex = new Map<number, string>();
	for (const token of tokens) byIndex.set(token.index, token.value);
	return text.replace(UNMASK_RE, (full, rawIndex: string) => {
		const idx = Number(rawIndex);
		return byIndex.has(idx) ? byIndex.get(idx)! : full;
	});
}

interface TranslateChunk {
	text: string;
	/** 拼接到上一块之后使用的原始分隔符（首块为空串） */
	sep: string;
}

/** 硬切单行时避开 {{n}} 占位符边界，防止还原失败 */
function safeHardSplit(line: string, maxChars: number): string[] {
	const parts: string[] = [];
	let start = 0;
	while (start < line.length) {
		if (line.length - start <= maxChars) {
			parts.push(line.slice(start));
			break;
		}
		let end = start + maxChars;
		const openIdx = line.lastIndexOf("{{", end - 1);
		if (openIdx > start) {
			const closeIdx = line.indexOf("}}", openIdx);
			// closeIdx 是 `}}` 的首个 `}` 下标，占位符实际结束于 closeIdx + 2；必须覆盖切在两枚 `}` 之间的边界。
			if (closeIdx >= 0 && closeIdx + 2 > end && closeIdx - openIdx <= 16) {
				end = openIdx;
			}
		}
		if (end <= start) end = start + maxChars;
		parts.push(line.slice(start, end));
		start = end;
	}
	return parts;
}

/** 按段落/换行将超长文本切分为不超过 maxChars 的块，并保留原始分隔符语义 */
function splitIntoChunks(text: string, maxChars = MAX_CHUNK_CHARS): TranslateChunk[] {
	if (text.length <= maxChars) return [{ text, sep: "" }];
	const chunks: TranslateChunk[] = [];
	const pushChunk = (chunkText: string, sep: string) => {
		chunks.push({ text: chunkText, sep: chunks.length === 0 ? "" : sep });
	};
	const paragraphs = text.split("\n\n");
	let current = "";
	let currentSep = "";
	for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
		const para = paragraphs[pIdx];
		const paraSep = pIdx === 0 ? "" : "\n\n";
		const candidate = current ? `${current}\n\n${para}` : para;
		if (candidate.length <= maxChars) {
			if (!current) currentSep = paraSep;
			current = candidate;
			continue;
		}
		if (current) {
			pushChunk(current, currentSep);
			current = "";
		}
		if (para.length <= maxChars) {
			current = para;
			currentSep = paraSep;
			continue;
		}
		// 单段仍超长时再按单行切分。
		const lines = para.split("\n");
		for (let lIdx = 0; lIdx < lines.length; lIdx += 1) {
			const line = lines[lIdx];
			const lineSep = lIdx === 0 ? paraSep : "\n";
			const lineCand = current ? `${current}\n${line}` : line;
			if (lineCand.length <= maxChars) {
				if (!current) currentSep = lineSep;
				current = lineCand;
			} else {
				if (current) {
					pushChunk(current, currentSep);
					current = "";
				}
				if (line.length <= maxChars) {
					current = line;
					currentSep = lineSep;
				} else {
					const hardParts = safeHardSplit(line, maxChars);
					for (let hIdx = 0; hIdx < hardParts.length; hIdx += 1) {
						pushChunk(hardParts[hIdx], hIdx === 0 ? lineSep : "");
					}
				}
			}
		}
	}
	if (current) pushChunk(current, currentSep);
	return chunks;
}

function createScopedSignal(
	parent: AbortSignal | undefined,
	timeoutMs: number,
): {
	signal: AbortSignal;
	cleanup: () => void;
} {
	const controller = new AbortController();
	const timer = setTimeout(() => {
		const err = new Error(`Translate provider timed out after ${timeoutMs}ms`);
		err.name = "TimeoutError";
		controller.abort(err);
	}, timeoutMs);
	timer.unref();
	const onParentAbort = () => controller.abort(parent?.reason);
	if (parent) {
		if (parent.aborted) onParentAbort();
		else parent.addEventListener("abort", onParentAbort, { once: true });
	}
	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timer);
			parent?.removeEventListener("abort", onParentAbort);
		},
	};
}

function createAbortError(reason?: unknown): Error {
	// 保留上游 QuickAskError（如 499/504）或 AbortError，避免路由误映射为 502。
	if (reason instanceof Error) return reason;
	const err = new Error("Aborted");
	err.name = "AbortError";
	return err;
}

async function translateGoogleGtx(
	text: string,
	lang: LangEntry,
	customFetcher: typeof fetch | undefined,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<string> {
	const scoped = createScopedSignal(signal, timeoutMs);
	const url = `${GOOGLE_GTX_URL}?client=gtx&sl=auto&tl=${encodeURIComponent(lang.google)}&dt=t`;
	try {
		if (scoped.signal.aborted) throw createAbortError(scoped.signal.reason);
		const res = await runWithRawFetch(() =>
			(customFetcher ?? fetch)(url, {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
					"User-Agent": DEFAULT_UA,
				},
				body: `q=${encodeURIComponent(text)}`,
				signal: scoped.signal,
			}),
		);
		if (!res.ok) throw new Error(`Google GTX failed with HTTP ${res.status}`);
		const data = (await res.json()) as unknown;
		if (!Array.isArray(data) || !Array.isArray(data[0])) {
			throw new Error("Google GTX returned an unexpected payload");
		}
		const parts: string[] = [];
		for (const item of data[0]) {
			if (Array.isArray(item) && typeof item[0] === "string") parts.push(item[0]);
		}
		const out = parts.join("");
		if (!out.trim()) throw new Error("Google GTX returned empty translation");
		return out;
	} finally {
		scoped.cleanup();
	}
}

async function translateEdge(
	text: string,
	lang: LangEntry,
	customFetcher: typeof fetch | undefined,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<string> {
	const scoped = createScopedSignal(signal, timeoutMs);
	const url = `${EDGE_TRANSLATE_URL}?from=&to=${encodeURIComponent(lang.edge)}&isEnterpriseClient=false`;
	try {
		if (scoped.signal.aborted) throw createAbortError(scoped.signal.reason);
		const res = await runWithRawFetch(() =>
			(customFetcher ?? fetch)(url, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"User-Agent": DEFAULT_UA,
				},
				body: JSON.stringify([text]),
				signal: scoped.signal,
			}),
		);
		if (!res.ok) throw new Error(`Edge translate failed with HTTP ${res.status}`);
		const data = (await res.json()) as unknown;
		const out = Array.isArray(data) ? data[0]?.translations?.[0]?.text : undefined;
		if (typeof out !== "string" || !out.trim()) {
			throw new Error("Edge translate returned empty translation");
		}
		return out;
	} finally {
		scoped.cleanup();
	}
}

interface CacheEntry {
	text: string;
	provider: FreeTranslateProvider;
	expiresAt: number;
}

interface PendingEntry {
	promise: Promise<{ text: string; provider: FreeTranslateProvider }>;
	controller: AbortController;
	waiters: number;
}

const cache = new Map<string, CacheEntry>();
const pending = new Map<string, PendingEntry>();
/** Google 失败且 Edge 成功后记录的冷却截止时间；到期后自动恢复尝试 Google，不随 Edge 成功续期 */
let googleCooldownUntil = 0;

/** 仅用于单测清空内部缓存与冷却状态 */
export function resetFreeTranslateState(): void {
	cache.clear();
	pending.clear();
	googleCooldownUntil = 0;
}

function cacheKey(mode: FreeTranslateMode, targetLang: string, normalizedText: string): string {
	return createHash("sha256").update(`${mode}\0${targetLang}\0${normalizedText}`).digest("hex");
}

function getCached(key: string): CacheEntry | null {
	const entry = cache.get(key);
	if (!entry) return null;
	if (entry.expiresAt <= Date.now()) {
		cache.delete(key);
		return null;
	}
	// LRU：命中后移到队尾。
	cache.delete(key);
	cache.set(key, entry);
	return entry;
}

function setCached(key: string, text: string, provider: FreeTranslateProvider): void {
	if (cache.size >= CACHE_MAX_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, { text, provider, expiresAt: Date.now() + CACHE_TTL_MS });
}

function providerOrder(mode: FreeTranslateMode): Array<"google" | "edge"> {
	if (mode === "google") return ["google"];
	if (mode === "edge") return ["edge"];
	// 默认 google-gtx 优先（编程术语与代码保真更优）；仅在冷却期内先走 edge。
	return googleCooldownUntil > Date.now() ? ["edge", "google"] : ["google", "edge"];
}

async function runWithProvider(
	providerId: "google" | "edge",
	chunks: TranslateChunk[],
	lang: LangEntry,
	customFetcher: typeof fetch | undefined,
	signal: AbortSignal | undefined,
	timeoutMs: number,
	deadlineAt: number,
): Promise<{ text: string; provider: FreeTranslateProvider }> {
	const parts: string[] = [];
	for (const chunk of chunks) {
		if (signal?.aborted) throw createAbortError(signal.reason);
		const remaining = deadlineAt - Date.now();
		if (remaining <= 0) {
			const err = new Error("Free translate timed out");
			err.name = "TimeoutError";
			throw err;
		}
		const chunkTimeout = Math.min(timeoutMs, remaining);
		if (!chunk.text.trim()) {
			parts.push(chunk.sep, chunk.text);
			continue;
		}
		const out =
			providerId === "google"
				? await translateGoogleGtx(chunk.text, lang, customFetcher, signal, chunkTimeout)
				: await translateEdge(chunk.text, lang, customFetcher, signal, chunkTimeout);
		parts.push(chunk.sep, out);
	}
	return {
		text: parts.join(""),
		provider: providerId === "google" ? "free/google-gtx" : "free/edge",
	};
}

/**
 * 免费机器翻译入口：带 Markdown/代码遮罩、超长分片、内存 LRU 缓存、并发去重与通道回退。
 * 供思考块与随手问免费翻译使用；不会与 AI 模型翻译共享缓存。
 */
export async function freeTranslate(text: string, options: FreeTranslateOptions = {}): Promise<FreeTranslateResult> {
	const normalized = String(text ?? "")
		.replace(/\r\n/g, "\n")
		.trim();
	if (!normalized) {
		throw new Error("Text is required");
	}
	if (normalized.length > MAX_FREE_TRANSLATE_LENGTH) {
		throw new Error("Text is too long");
	}
	if (options.signal?.aborted) throw createAbortError(options.signal.reason);

	const mode: FreeTranslateMode = options.mode && isValidFreeTranslateMode(options.mode) ? options.mode : "auto";
	// 先做遮罩，使 auto 语种检测不受代码块/URL/路径里的拉丁字符干扰。
	const { masked, tokens } = maskTechnicalMarkdown(normalized);
	const strippedPlaceholders = masked.replace(UNMASK_RE, "").trim();
	const lang = resolveFreeTargetLang(options.targetLang, strippedPlaceholders || normalized);
	const key = cacheKey(mode, lang.lang, normalized);
	const hit = getCached(key);
	if (hit) {
		return { text: hit.text, provider: hit.provider, cached: true };
	}

	const customFetcher = options.fetcher;
	const timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
	const usePending = !customFetcher;
	const deadlineAt = Date.now() + Math.max(timeoutMs * 2, TOTAL_TRANSLATE_TIMEOUT_MS);

	let entry = usePending ? pending.get(key) : undefined;
	if (!entry) {
		const controller = new AbortController();
		const run = async (): Promise<{ text: string; provider: FreeTranslateProvider }> => {
			// 若整段都是代码块/路径/URL（无任何自然语言），直接原样返回避免浪费请求。
			if (!strippedPlaceholders) {
				const fallbackProvider: FreeTranslateProvider = mode === "edge" ? "free/edge" : "free/google-gtx";
				setCached(key, normalized, fallbackProvider);
				return { text: normalized, provider: fallbackProvider };
			}
			const chunks = splitIntoChunks(masked);
			const order = providerOrder(mode);
			const errors: string[] = [];
			let googleFailed = false;
			for (const providerId of order) {
				if (controller.signal.aborted) throw createAbortError(controller.signal.reason);
				try {
					const raw = await runWithProvider(
						providerId,
						chunks,
						lang,
						customFetcher,
						controller.signal,
						timeoutMs,
						deadlineAt,
					);
					const restored = unmaskTechnicalMarkdown(raw.text, tokens).trim();
					if (!restored) throw new Error(`${raw.provider} returned empty text after unmask`);
					if (mode === "auto") {
						if (providerId === "google") {
							googleCooldownUntil = 0;
						} else if (googleFailed) {
							// 仅在本次尝试中 Google 失败后由 Edge 兜底成功时设置冷却，Edge 命中不续期。
							googleCooldownUntil = Date.now() + STICKY_MS;
						}
					}
					setCached(key, restored, raw.provider);
					return { text: restored, provider: raw.provider };
				} catch (err) {
					if (controller.signal.aborted) throw createAbortError(controller.signal.reason);
					if (providerId === "google") googleFailed = true;
					const msg = err instanceof Error ? err.message : String(err);
					errors.push(`${providerId}: ${msg.slice(0, 200)}`);
					log.warn("free_translate_provider_failed", {
						provider: providerId,
						targetLang: lang.lang,
						error: msg.slice(0, 200),
					});
				}
			}
			throw new Error(`Free translate failed (${errors.join("; ")})`);
		};
		const promise = run().finally(() => {
			if (usePending && pending.get(key) === created) pending.delete(key);
		});
		const created: PendingEntry = { promise, controller, waiters: 0 };
		entry = created;
		if (usePending) pending.set(key, created);
	}

	entry.waiters += 1;
	const pendingEntry = entry;
	const callerSignal = options.signal;
	const result = await new Promise<{ text: string; provider: FreeTranslateProvider }>((resolve, reject) => {
		let settled = false;
		const onAbort = () => {
			if (settled) return;
			settled = true;
			callerSignal?.removeEventListener("abort", onAbort);
			pendingEntry.waiters -= 1;
			if (pendingEntry.waiters <= 0) {
				if (usePending && pending.get(key) === pendingEntry) pending.delete(key);
				pendingEntry.controller.abort(callerSignal?.reason);
			}
			reject(createAbortError(callerSignal?.reason));
		};
		if (callerSignal) {
			if (callerSignal.aborted) {
				onAbort();
				return;
			}
			callerSignal.addEventListener("abort", onAbort, { once: true });
		}
		pendingEntry.promise.then(
			(value) => {
				if (settled) return;
				settled = true;
				callerSignal?.removeEventListener("abort", onAbort);
				pendingEntry.waiters -= 1;
				resolve(value);
			},
			(err) => {
				if (settled) return;
				settled = true;
				callerSignal?.removeEventListener("abort", onAbort);
				pendingEntry.waiters -= 1;
				reject(err);
			},
		);
	});

	return { ...result, cached: false };
}
