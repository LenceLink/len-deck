import { existsSync, readdirSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { QuestionAnswer, UiQuestion, UiQuestionOption } from "../../protocol.js";
type JsonlMessage = Record<string, unknown>;
export interface CodebuddyStepUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
}
export function resolveCodebuddyHistoryBaseDir(): string {
	return join(homedir(), ".codebuddy", "projects");
}
export function parseCredits(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const match = raw.match(/x\s*(\d+(?:\.\d+)?)/i);
	return match ? `${match[1]}x` : undefined;
}
export function resolveCodebuddyUsageMeta(
	update: Record<string, any> | undefined,
): Record<string, unknown> | undefined {
	const raw = update?._meta?.usage ?? update?._meta?.["codebuddy.ai/usage"];
	return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
}
export function extractCodebuddyCachedReadTokens(update: Record<string, any> | undefined): number | undefined {
	const meta = resolveCodebuddyUsageMeta(update);
	if (!meta) return undefined;
	const details = meta.prompt_tokens_details as Record<string, unknown> | undefined;
	const vals = [details?.cached_tokens, meta.prompt_cache_hit_tokens, meta.cached_tokens, meta.cache_read_input_tokens];
	return vals.find((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0);
}
export function extractCodebuddyStepUsage(update: Record<string, any> | undefined): CodebuddyStepUsage | undefined {
	const meta = resolveCodebuddyUsageMeta(update);
	if (!meta) return undefined;
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
	const promptTokens = num(meta.prompt_tokens);
	const outputTokens = num(meta.completion_tokens);
	const cacheReadTokens = extractCodebuddyCachedReadTokens(update) ?? 0;
	if (promptTokens === undefined && outputTokens === undefined && cacheReadTokens === 0) return undefined;
	const missRaw = num(meta.prompt_cache_miss_tokens);
	const missTokens = missRaw !== undefined ? Math.max(0, missRaw) : Math.max(0, (promptTokens ?? 0) - cacheReadTokens);
	return { inputTokens: missTokens, outputTokens: Math.max(0, outputTokens ?? 0), cacheReadTokens };
}
export function buildAskUserQuestions(rawList: unknown[]): UiQuestion[] {
	return rawList.map((raw, idx) => {
		const q = raw as any;
		const options: UiQuestionOption[] = (Array.isArray(q?.options) ? q.options : [])
			.filter((o: any) => typeof o?.label === "string" && o.label.trim().length > 0)
			.map((o: any) => ({
				label: String(o.label),
				...(o.description?.trim() ? { description: o.description.trim() } : {}),
			}));
		const question = typeof q?.question === "string" && q.question.trim() ? q.question : `问题 ${idx + 1}`;
		const header = typeof q?.header === "string" && q.header.trim() ? { header: q.header.trim() } : {};
		return { id: `q_${idx}`, question, ...header, ...(options.length ? { options } : {}) };
	});
}
const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);
export function buildElicitationQuestions(schemaProps: Record<string, any>) {
	const questions: UiQuestion[] = [];
	const labelToConst = new Map<string, Map<string, string>>();
	for (const [key, prop] of Object.entries(schemaProps)) {
		if (!prop || typeof prop !== "object") continue;
		if (key.endsWith("_other") && hasOwn(schemaProps, key.slice(0, -6))) continue;
		const isArray = prop.type === "array";
		const src = (isArray ? prop.items : prop) ?? {};
		const rawChoices = (isArray ? (src.anyOf ?? src.oneOf ?? src.enum) : (src.oneOf ?? src.anyOf ?? src.enum)) ?? [];
		const optMap = new Map<string, string>();
		const options: UiQuestionOption[] = [];
		for (const raw of rawChoices) {
			const c = raw && typeof raw === "object" ? raw : { const: raw, title: String(raw) };
			const val = c.const !== undefined ? String(c.const) : String(c.title ?? "");
			const title = typeof c.title === "string" && c.title.trim() ? c.title.trim() : val;
			if (!title) continue;
			const rec = /\(Recommended\)/i.test(title);
			const label = rec ? title.replace(/\s*\(Recommended\)\s*/gi, " ").trim() || title : title;
			optMap.set(label, val);
			const opt: UiQuestionOption = { label };
			if (c.description) opt.description = c.description;
			if (rec) opt.recommended = true;
			options.push(opt);
		}
		labelToConst.set(key, optMap);
		const q: UiQuestion = { id: key, question: (typeof prop.title === "string" && prop.title.trim()) || key };
		if (typeof prop.description === "string" && prop.description.trim()) q.detail = prop.description.trim();
		if (options.length) q.options = options;
		if (isArray) q.multiSelect = true;
		questions.push(q);
	}
	return { questions, labelToConst };
}
export interface CodebuddyHistoryLookupOptions {
	cwd?: string;
	historyBaseDir?: string;
}
export function buildElicitationContent(
	schemaProps: Record<string, any>,
	labelToConst: Map<string, Map<string, string>>,
	answers: QuestionAnswer[],
): Record<string, unknown> {
	const content: Record<string, unknown> = {};
	const map = new Map(answers.map((a) => [a.id, a]));
	for (const [key, prop] of Object.entries(schemaProps)) {
		if (key.endsWith("_other") && hasOwn(schemaProps, key.slice(0, -6))) continue;
		const ans = map.get(key);
		if (!ans) continue;
		const optMap = labelToConst.get(key);
		const selected = (ans.selected ?? []).filter((s): s is string => typeof s === "string" && !!s.trim());
		const mapped = selected.map((sel) => optMap?.get(sel) ?? sel);
		const custom = typeof ans.custom === "string" ? ans.custom.trim() : "";
		const hasOther = hasOwn(schemaProps, `${key}_other`);
		const isArray = (prop as any).type === "array";
		const val = isArray ? mapped : mapped[0];
		if (mapped.length) content[key] = val;
		else if (custom && !hasOther && !isArray) content[key] = custom;
		if (custom && hasOther) content[`${key}_other`] = custom;
	}
	return content;
}
export interface CodebuddyTurnPayloadInput {
	steps: CodebuddyStepUsage[];
	cachedReadTokens?: number;
	contextTokens?: number;
	contextWindow?: number;
	baseUsage?: Record<string, any>;
	model?: string;
	sessionId?: string;
	stopReason?: string;
}
function hasRealTokenUsage(u: Record<string, any> | undefined): boolean {
	if (!u || typeof u !== "object") return false;
	return (
		(typeof u.inputTokens === "number" && u.inputTokens > 0) ||
		(typeof u.outputTokens === "number" && u.outputTokens > 0) ||
		(typeof u.cacheReadTokens === "number" && u.cacheReadTokens > 0) ||
		(typeof u.cacheWriteTokens === "number" && u.cacheWriteTokens > 0)
	);
}
export function buildCodebuddyTurnPayload(input: CodebuddyTurnPayloadInput) {
	const steps = input.steps ?? [];
	// 严禁把仅含 contextWindow 的全零 usage 伪造为真实用量上报
	let usage: Record<string, any> | undefined = hasRealTokenUsage(input.baseUsage) ? input.baseUsage : undefined;
	if (steps.length) {
		usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
		for (const s of steps) {
			usage.inputTokens += s.inputTokens;
			usage.outputTokens += s.outputTokens;
			usage.cacheReadTokens += s.cacheReadTokens;
		}
	}
	if (!steps.length && !usage && input.cachedReadTokens !== undefined)
		usage = { cacheReadTokens: input.cachedReadTokens };
	const fallbackCtx = input.cachedReadTokens !== undefined ? input.cachedReadTokens : input.baseUsage?.contextTokens;
	const contextTokens = input.contextTokens || fallbackCtx;
	const contextWindow = (input.contextWindow || 0) > 0 ? input.contextWindow : input.baseUsage?.contextWindow;
	const { model, sessionId, stopReason } = input;
	return { usage, contextTokens, contextWindow, model, sessionId, stopReason };
}
/** 聚合 CodeBuddy 单轮步进用量与上下文占用，生成 onContextUsageUpdate 载荷。 */
export function buildCodebuddyContextUsagePayload(
	stepUsages: Map<string, CodebuddyStepUsage>,
	stepLabels: Map<string, string>,
	contextTokens: number,
	contextWindow: number,
	stepUsage?: CodebuddyStepUsage,
): Record<string, unknown> {
	const entries = [...stepUsages.entries()];
	const stepList = entries.map(([key, s], index) => ({
		label: stepLabels.get(key) ?? `Step ${index + 1}`,
		inputTokens: s.inputTokens,
		outputTokens: s.outputTokens,
		cacheReadTokens: s.cacheReadTokens,
		cacheWriteTokens: 0,
	}));
	const sum = entries.reduce(
		(acc, [, s]) => ({
			inputTokens: acc.inputTokens + s.inputTokens,
			outputTokens: acc.outputTokens + s.outputTokens,
			cacheReadTokens: acc.cacheReadTokens + s.cacheReadTokens,
		}),
		{ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
	);
	const payload: Record<string, unknown> = {
		contextTokens: contextTokens > 0 ? contextTokens : undefined,
		contextWindow: contextWindow > 0 ? contextWindow : undefined,
	};
	if (stepUsage) {
		payload.lastRequestUsage = {
			inputTokens: stepUsage.inputTokens,
			outputTokens: stepUsage.outputTokens,
			cacheReadTokens: stepUsage.cacheReadTokens,
			cacheWriteTokens: 0,
		};
	}
	if (stepList.length > 0) {
		payload.turnUsage = { ...sum, cacheWriteTokens: 0 };
		payload.stepUsages = stepList;
	}
	return payload;
}
/** 按阶段将 CodeBuddy ACP 底层报错归类为安装/登录、会话初始化、恢复历史或运行时错误。 */
export function formatCodebuddySessionError(msg: string, sessionReadyForTurn: boolean, sessionId: string): Error {
	if (sessionReadyForTurn) return new Error(`CodeBuddy ACP 执行失败: ${msg}`);
	if (/session\/new returned no sessionId/.test(msg))
		return new Error("CodeBuddy ACP 会话初始化失败: ACP session/new 未返回 sessionId");
	if (/initialize|protocol version|request timed out: initialize/i.test(msg))
		return new Error(`无法启动 CodeBuddy ACP: ${msg}。请确保已安装 codebuddy 并完成登录。`);
	if (/exited before completion/i.test(msg) && !sessionId && !/session\/(new|load|resume)/i.test(msg))
		return new Error(`无法启动 CodeBuddy ACP: ${msg}。请确保已安装 codebuddy 并完成登录。`);
	if (sessionId && !/session\/new/.test(msg))
		return new Error(`CodeBuddy ACP 会话初始化失败: 恢复历史会话失败（${sessionId}）：${msg}`);
	return new Error(`CodeBuddy ACP 会话初始化失败: ${msg}`);
}
const sessionFileCache = new Map<string, string>();
function rememberSessionFile(key: string, path: string): void {
	if (sessionFileCache.size >= 128) sessionFileCache.delete(sessionFileCache.keys().next().value!);
	sessionFileCache.set(key, path);
}
function findSessionJsonlPathSync(sessionId: string, options?: CodebuddyHistoryLookupOptions): string | null {
	if (!sessionId) return null;
	const baseDir = options?.historyBaseDir ?? resolveCodebuddyHistoryBaseDir();
	const cacheKey = `${baseDir}\0${sessionId}`;
	const cached = sessionFileCache.get(cacheKey);
	if (cached && existsSync(cached)) return cached;
	if (cached) sessionFileCache.delete(cacheKey);
	if (!existsSync(baseDir)) return null;
	const slug = options?.cwd?.replace(/^\/+/, "").replace(/[^a-zA-Z0-9._-]+/g, "-");
	if (slug) {
		const direct = join(baseDir, slug, `${sessionId}.jsonl`);
		if (existsSync(direct)) {
			rememberSessionFile(cacheKey, direct);
			return direct;
		}
	}
	try {
		for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const candidate = join(baseDir, entry.name, `${sessionId}.jsonl`);
			if (existsSync(candidate)) {
				rememberSessionFile(cacheKey, candidate);
				return candidate;
			}
		}
	} catch {
		return null;
	}
	return null;
}
export async function resolveCodebuddySessionFile(
	sessionId: string,
	options?: CodebuddyHistoryLookupOptions,
): Promise<string | null> {
	return findSessionJsonlPathSync(sessionId, options);
}
const historyParseCache = new Map<string, { mtimeMs: number; size: number; messages: JsonlMessage[] }>();
async function readJsonlMessages(path: string): Promise<Array<Record<string, unknown>>> {
	try {
		const st = await stat(path);
		const cached = historyParseCache.get(path);
		if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.messages;
		const content = await readFile(path, "utf8");
		const messages: JsonlMessage[] = [];
		for (const line of content.split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				messages.push(JSON.parse(line) as JsonlMessage);
			} catch {}
		}
		if (historyParseCache.size >= 64) historyParseCache.delete(historyParseCache.keys().next().value!);
		historyParseCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, messages });
		return messages;
	} catch {
		return [];
	}
}
function extractContentText(content: unknown): string {
	if (Array.isArray(content)) {
		return content
			.filter((b): b is { text?: unknown } => Boolean(b && typeof b === "object"))
			.map((b) => (typeof b.text === "string" ? b.text : ""))
			.join("\n")
			.trim();
	}
	return typeof content === "string" ? content.trim() : "";
}
export async function resolveCodebuddyUserMessageId(
	sessionId: string,
	userTurnIndex: number,
	fallbackUserText?: string,
	options?: CodebuddyHistoryLookupOptions,
): Promise<string | null> {
	const jsonlPath = await resolveCodebuddySessionFile(sessionId, options);
	if (!jsonlPath) return null;
	let raw = "";
	try {
		raw = await readFile(jsonlPath, "utf8");
	} catch {
		return null;
	}
	type UserEntry = { id: string; text: string; cleanText: string };
	const entries: UserEntry[] = [];
	for (const line of raw.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const obj = JSON.parse(line) as { id?: unknown; type?: unknown; role?: unknown; content?: unknown };
			if (obj.type !== "message" || obj.role !== "user" || typeof obj.id !== "string" || !obj.id) continue;
			const text = extractContentText(obj.content);
			const cleanText = text.replace(/<image_local_path>[\s\S]*?<\/image_local_path>/g, "").trim();
			entries.push({ id: obj.id, text, cleanText });
		} catch {}
	}
	if (entries.length === 0) return null;
	const target = typeof fallbackUserText === "string" ? fallbackUserText.trim() : "";
	if (!target) return entries[userTurnIndex]?.id ?? null;
	const exact = (u: UserEntry) => u.cleanText === target || u.text === target;
	const fuzzy = (u: UserEntry) => !!u.cleanText && (u.cleanText.includes(target) || target.includes(u.cleanText));
	const idxMatch = entries[userTurnIndex];
	if (idxMatch && (exact(idxMatch) || fuzzy(idxMatch))) return idxMatch.id;
	const pick = (pred: (u: UserEntry) => boolean): string | null => {
		let best: string | null = null;
		let bestDist = Infinity;
		for (let i = 0; i < entries.length; i++) {
			const dist = Math.abs(i - userTurnIndex);
			if (pred(entries[i]!) && dist <= bestDist) [best, bestDist] = [entries[i]!.id, dist];
		}
		return best;
	};
	return pick(exact) ?? pick(fuzzy);
}
export interface CodebuddyCompletedRecovery {
	text: string;
	thinking?: string;
	timestampMs?: number;
}
export interface CodebuddyRecoveryOptions extends CodebuddyHistoryLookupOptions {
	promptText?: string;
	streamedText?: string;
	timeoutMs?: number;
}
function userTextOf(msg: JsonlMessage): string {
	if (!Array.isArray(msg.content)) return "";
	return (msg.content as Array<unknown>)
		.filter((b): b is { text?: unknown } => Boolean(b && typeof b === "object"))
		.map((b) => (typeof b.text === "string" ? b.text : ""))
		.filter((text) => !text.startsWith("<image_local_path>"))
		.join("\n")
		.trim();
}
function assistantTextOf(msg: JsonlMessage): string {
	if (!Array.isArray(msg.content)) return "";
	return (msg.content as Array<unknown>)
		.filter((b): b is { text?: unknown } => Boolean(b && typeof b === "object"))
		.map((b) => (typeof b.text === "string" ? b.text : ""))
		.join("");
}
function requestIdOf(msg: JsonlMessage): string | null {
	const raw = (msg.providerData as { conversationRequestId?: unknown } | undefined)?.conversationRequestId;
	return typeof raw === "string" && raw ? raw : null;
}
function finalDelta(
	messages: JsonlMessage[],
	userMsg: JsonlMessage,
	streamedText: string,
): { text: string; timestampMs?: number } | null {
	const requestId = requestIdOf(userMsg);
	if (!requestId) return null;
	const answers = messages.filter(
		(msg) =>
			msg.type === "message" &&
			msg.role === "assistant" &&
			msg.status === "completed" &&
			requestIdOf(msg) === requestId,
	);
	const last = answers.at(-1);
	if (!last) return null;
	const lastStep = (last.providerData as { stepSeq?: unknown } | undefined)?.stepSeq;
	const hasLaterToolCall = messages.some((msg) => {
		if (msg.type !== "function_call" || requestIdOf(msg) !== requestId) return false;
		const step = (msg.providerData as { stepSeq?: unknown } | undefined)?.stepSeq;
		return typeof lastStep === "number" && typeof step === "number" && step > lastStep;
	});
	if (hasLaterToolCall) return null;
	const rawUsage = (last.providerData as any)?.rawUsage;
	if (rawUsage?.model_calls?.at(-1)?.finish_reason !== "stop") return null;
	const text = assistantTextOf(last);
	const timestampMs = typeof last.timestamp === "number" ? last.timestamp : undefined;
	if (!text || text === streamedText) return { text: "", ...(timestampMs !== undefined ? { timestampMs } : {}) };
	const delta = text.startsWith(streamedText) ? text.slice(streamedText.length) : text;
	return { text: delta, ...(timestampMs !== undefined ? { timestampMs } : {}) };
}
/**
 * 从本地落盘的 CLI 历史找回本轮已完成的最终回复（回包丢失时的完成对账）。
 * 先在本会话按「本轮原文 + 同 requestId」匹配；本会话无最终答案时按「原文 + 时间窗」跨会话查找。
 */
export async function readCodebuddyCompletedRecovery(
	sessionId: string,
	minTimestampMs: number,
	options: CodebuddyRecoveryOptions = {},
): Promise<CodebuddyCompletedRecovery | null> {
	const historyBaseDir = options.historyBaseDir ?? resolveCodebuddyHistoryBaseDir();
	const lookupOptions: CodebuddyHistoryLookupOptions = { cwd: options.cwd, historyBaseDir };
	const promptText = typeof options.promptText === "string" ? options.promptText.trim() : "";
	const streamedText = options.streamedText ?? "";
	const ownPath = await resolveCodebuddySessionFile(sessionId, lookupOptions);
	if (!promptText) {
		if (!ownPath) return null;
		const messages = await readJsonlMessages(ownPath);
		const msg = messages.findLast((m) => {
			if (m.type !== "message" || m.role !== "assistant" || m.status !== "completed") return false;
			if (typeof m.timestamp === "number" && m.timestamp < minTimestampMs) return false;
			const calls = (m.providerData as any)?.rawUsage?.model_calls;
			return !calls || calls.at(-1)?.finish_reason === "stop";
		});
		const ts = typeof msg?.timestamp === "number" ? msg.timestamp : undefined;
		const text = msg ? assistantTextOf(msg) : "";
		if (!text) return null;
		const delta = text === streamedText ? "" : text.startsWith(streamedText) ? text.slice(streamedText.length) : text;
		return { text: delta, ...(ts !== undefined ? { timestampMs: ts } : {}) };
	}
	const ownMessages = ownPath ? await readJsonlMessages(ownPath) : [];
	const lastUser = ownMessages.findLast((m) => m.type === "message" && m.role === "user");
	const ownTurnUser = lastUser && userTextOf(lastUser) === promptText ? lastUser : null;
	if (ownTurnUser) {
		const found = finalDelta(ownMessages, ownTurnUser, streamedText);
		if (found !== null) return found;
	}
	const ownRequestId = ownTurnUser ? requestIdOf(ownTurnUser) : null;
	const ownHasAssistant = Boolean(
		ownRequestId &&
		ownMessages.some((m) => m.type === "message" && m.role === "assistant" && requestIdOf(m) === ownRequestId),
	);
	const timeoutMs = options.timeoutMs ?? 90_000;
	const windowStart = minTimestampMs - 60_000;
	const windowEnd = minTimestampMs + timeoutMs;
	const candidates: Array<{ result: { text: string; timestampMs?: number }; ts: number; reqId: string | null }> = [];
	try {
		for (const entry of await readdir(historyBaseDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const dir = join(historyBaseDir, entry.name);
			for (const file of await readdir(dir)) {
				if (!file.endsWith(".jsonl")) continue;
				const path = join(dir, file);
				if (path === ownPath) continue;
				const mtime = await stat(path)
					.then((s) => s.mtimeMs)
					.catch(() => 0);
				if (mtime < windowStart) continue;
				const messages = await readJsonlMessages(path);
				for (const msg of messages) {
					if (msg.type !== "message" || msg.role !== "user" || userTextOf(msg) !== promptText) continue;
					if (ownRequestId && ownHasAssistant && requestIdOf(msg) !== ownRequestId) continue;
					const ts = typeof msg.timestamp === "number" ? msg.timestamp : 0;
					if (ts < windowStart || ts > windowEnd) continue;
					const found = finalDelta(messages, msg, streamedText);
					if (found !== null) candidates.push({ result: found, ts, reqId: requestIdOf(msg) });
				}
			}
		}
	} catch {
		return null;
	}
	if (candidates.length === 0) return null;
	// 若本会话已知 requestId 且无 assistant，仅在跨会话候选唯一时放行，避免多并发短 prompt 串话
	if (ownRequestId && !ownHasAssistant && candidates.length > 1) {
		const exact = candidates.filter((c) => c.reqId === ownRequestId);
		if (exact.length === 0) return null;
		exact.sort((a, b) => Math.abs(a.ts - minTimestampMs) - Math.abs(b.ts - minTimestampMs));
		return exact[0]!.result;
	}
	candidates.sort((a, b) => Math.abs(a.ts - minTimestampMs) - Math.abs(b.ts - minTimestampMs));
	return candidates[0]!.result;
}
