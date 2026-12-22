import { runProcess } from "../../run-process.js";
import { probeEngineCliVersion, resolveEngineCliLaunch } from "../../engine-cli.js";
import type { PromptAttachment } from "../../protocol.js";
import type { AgentEventSink } from "../driver-base.js";
import { withAgyHeadlessAuthEnv } from "../../domains/billion-context-proxy.js";
import { describeCliAttachment } from "../../domains/attachments.js";
import {
	fetchAgyMagpieModels,
	getAgyMagpieDualRoute,
	getAgyMagpieGatewayUrl,
	onAgyMagpieRouteChange,
} from "../../domains/agy-magpie-route.js";

export interface AgyModelOption {
	id: string;
	name: string;
}

/**
 * 解析 `agy models` 的输出：每行 `<id>\t<name>`。
 *
 * 接上网关（magpie）后 id 是目录引用 `provider/model:level`，自带 `/` 与 `:`，
 * 不能再按「字母数字开头」的 id 规则切（旧规则会把这类行整行丢掉，模型选择器里
 * 就只剩内置的 Gemini/Claude 条目）。表头 `Fetching available models...` 走
 * stderr，不进这里。
 */
export function parseAgyModelsOutput(stdout: string): AgyModelOption[] {
	const parsed: AgyModelOption[] = [];
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine
			.replace(/\r/g, "")
			.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
			.trim();
		if (!line) continue;
		// 正常是 tab 分隔（id\tname），网关目录的 name 里还带 "· provider (Level)"
		const tab = line.indexOf("\t");
		if (tab > 0) {
			const id = line.slice(0, tab).trim();
			const name = line.slice(tab + 1).trim();
			if (id && name) parsed.push({ id, name });
			continue;
		}
		// 兜底兼容空白分隔的旧输出：id 必须带数字，否则表头 "Fetching available models..."
		// 会被当成一个叫 Fetching 的模型
		const match = /^([a-z0-9][a-z0-9._:/-]*[0-9][a-z0-9._:/-]*)\s+(.+)$/i.exec(line);
		if (match) parsed.push({ id: match[1], name: match[2].trim() });
	}
	return parsed;
}

/**
 * 合并官方 `agy models` 输出与 Magpie 网关模型列表：
 * - 始终保留 `default`；
 * - 若 `official` 为空（如 CLI 失败或超时），回退使用 `AGY_DEFAULT_MODELS` 原生模型兜底，
 *   避免开启 Magpie 双路后原生模型整体从列表中消失。
 */
export function mergeAgyModels(
	official: readonly AgyModelOption[],
	magpieModels: readonly AgyModelOption[],
): AgyModelOption[] {
	const nativeModels = official.length > 0 ? official : AGY_DEFAULT_MODELS.slice(1);
	const merged: AgyModelOption[] = [AGY_DEFAULT_MODELS[0]];
	const seen = new Set<string>([AGY_DEFAULT_MODELS[0].id]);
	for (const item of [...nativeModels, ...magpieModels]) {
		if (!item.id || seen.has(item.id)) continue;
		seen.add(item.id);
		merged.push(item);
	}
	return merged;
}

/**
 * 给带 `/` 的模型 id 加引擎命名空间（`agy-acp/gemini-web/gemini-3.1-pro:high`）。
 *
 * 上层（universal-session）把 `<provider>/<id>` 的第一段当 provider、并把整串存成
 * 规范 id 回传给 driver；不加前缀的话，`gemini-web/...` 会被当成 provider，driver
 * 再按第一个 `/` 剥前缀时就把 provider 段切掉了。
 */
export function namespacedAgyModelId(engineId: string, id: string): string {
	if (!id.includes("/")) return id;
	return id.startsWith(`${engineId}/`) ? id : `${engineId}/${id}`;
}

export const AGY_DEFAULT_MODELS: AgyModelOption[] = [
	{ id: "default", name: "Default (Antigravity CLI config)" },
	{ id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
	{ id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
	{ id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
	{ id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
	{ id: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
	{ id: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
	{ id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
	{ id: "gemini-helium-low", name: "Gemini Helium (Low)" },
	{ id: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
	{ id: "gemini-helium-high", name: "Gemini Helium (High)" },
	{ id: "gemini-helium-xhigh", name: "Gemini Helium (XHigh)" },
	{ id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
	{ id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
	{ id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
	{ id: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
	{ id: "gemini-4-argon-low", name: "Gemini 4 Argon (Low)" },
	{ id: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)" },
	{ id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)" },
	{ id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
	{ id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
	{ id: "gemini-pro-orchestrator-g1-pro", name: "Orchestrator (Argon)" },
	{ id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
	{ id: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
	{ id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
	{ id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
	{ id: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
	{ id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
	{ id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
	{ id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
	{ id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
	{ id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
];

const AGY_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

export interface AgyUsageBucket {
	id?: string;
	name?: string;
	remaining_fraction?: number;
	reset_time?: string;
}

export interface AgyUsageGroup {
	name?: string;
	description?: string;
	buckets?: AgyUsageBucket[];
}

export interface AgyUsageData {
	groups?: AgyUsageGroup[];
	[key: string]: unknown;
}

export interface AgyUsageResult {
	ok: boolean;
	data?: AgyUsageData;
	text?: string;
	error?: string;
	fetchedAt?: number;
}

export interface AgyCompactResult {
	ok: boolean;
	summary?: string;
	checkpointSummary?: string;
	tokensBefore?: number;
	tokensAfter?: number;
	error?: string;
}

export interface AgyDriverOptions {
	executablePath?: string;
	extraArgs?: string[];
	/** 自定义 quick-ask 兜底配置目录（仅在当前工作目录不含 `.agents/agents/quick-ask/agent.md` 时通过 `--add-dir` 挂载） */
	quickAskDir?: string;
	agentDir?: string;
	dataDir?: string;
}

export interface AgySlashCommandContext {
	emitNotice?: (level: "info" | "warning" | "error", text: string, textEn?: string) => void;
	sink?: AgentEventSink;
	emitUsageCard?: (card: { text: string; usageData: AgyUsageData; fetchedAt?: number }) => void;
}

/**
 * 去掉 agy / agy-q / agy-acp / agy-quick 的引擎命名空间前缀。模型 id 本身可以含 `/`（网关目录的
 * `provider/model:level`），所以不能按第一个 `/` 硬切。
 */
export function stripAgyEnginePrefix(model: string | null | undefined): string {
	const raw = typeof model === "string" ? model : "";
	for (const prefix of ["agy-quick/", "agy-acp/", "agy-q/", "agy/"]) {
		if (raw.startsWith(prefix) && raw.length > prefix.length) return raw.slice(prefix.length);
	}
	return raw;
}

/**
 * 解析当前选中的模型名（只去掉本引擎的命名空间前缀）及需要传给 agy CLI 的思考档位。
 *
 * 网关模式（magpie）下模型 id 是目录引用 `provider/model`，magpie 还为一个模型的
 * 每个思考档位各列一条 `provider/model:level`：按第一个 `/` 硬切会把 provider 段一起
 * 切掉，所以先只剥 `<engineId>/`，不是本引擎前缀时才退回旧行为。档位已经写在模型名
 * 里时不再叠 `--effort`，否则 agy 会拿到两个档位。
 */
export function resolveAgyModelAndEffort(
	currentModel: string | undefined,
	currentThinkingLevel: string,
	engineId = "agy",
): { bareModel: string; effort: string } {
	const rawModel = typeof currentModel === "string" ? currentModel : "";
	const bareModel = rawModel.startsWith(`${engineId}/`)
		? rawModel.slice(engineId.length + 1)
		: rawModel.includes("/")
			? rawModel.slice(rawModel.indexOf("/") + 1)
			: rawModel;
	const modelHasEffortSuffix = /[-:](low|medium|high|xhigh|max)$/i.test(bareModel);
	const effort = !modelHasEffortSuffix && AGY_EFFORT_LEVELS.has(currentThinkingLevel) ? currentThinkingLevel : "";
	return { bareModel, effort };
}

export function cleanAgyToolOutput(text: string): string {
	if (typeof text !== "string") return text;
	return text.replace(/^(?:Created At: [^\n]+\r?\nCompleted At: [^\n]+\r?\n)+/, "");
}

const AGY_SHARED_CACHE_TTL_MS = 60_000;
const agyProbeCache = new Map<
	string,
	{ value: { installed: boolean; version?: string; error?: string }; at: number }
>();
const inFlightAgyProbes = new Map<string, Promise<{ installed: boolean; version?: string; error?: string }>>();
const agyModelsCache = new Map<string, { value: AgyModelOption[]; at: number }>();
const inFlightAgyModels = new Map<string, Promise<AgyModelOption[]>>();

onAgyMagpieRouteChange(() => {
	agyModelsCache.clear();
});

export async function probeAgy(
	executablePath?: string,
): Promise<{ installed: boolean; version?: string; error?: string }> {
	const key = executablePath ?? "";
	const cached = agyProbeCache.get(key);
	if (cached && Date.now() - cached.at < AGY_SHARED_CACHE_TTL_MS) {
		return { ...cached.value };
	}
	const existing = inFlightAgyProbes.get(key);
	if (existing) return existing;
	const task = (async () => {
		const { available, ...result } = await probeEngineCliVersion("agy", executablePath);
		const value = { installed: available, ...result };
		agyProbeCache.set(key, { value, at: Date.now() });
		return { ...value };
	})();
	inFlightAgyProbes.set(key, task);
	try {
		return await task;
	} finally {
		if (inFlightAgyProbes.get(key) === task) {
			inFlightAgyProbes.delete(key);
		}
	}
}

/**
 * 将 agy /usage 返回的 JSON 配额结构格式化为可读文本（用于卡片兜底展示与复制）
 */
export function formatAgyUsageText(data: AgyUsageData | null | undefined): string {
	const groups = Array.isArray(data?.groups) ? data.groups : [];
	const lines: string[] = [];
	for (const g of groups) {
		const gName = g?.name || "Unknown";
		lines.push(`### ${gName}`);
		if (g?.description) {
			lines.push(g.description);
		}
		const buckets = Array.isArray(g?.buckets) ? g.buckets : [];
		for (const b of buckets) {
			const pct =
				typeof b?.remaining_fraction === "number"
					? `${(Math.max(0, Math.min(1, b.remaining_fraction)) * 100).toFixed(2)}%`
					: "—";
			const reset = b?.reset_time ? `（重置：${b.reset_time}）` : "";
			lines.push(`- **${b?.name || b?.id || "Quota"}**: ${pct} ${reset}`.trim());
		}
		lines.push("");
	}
	return lines.join("\n").trim();
}

let inFlightUsagePromise: Promise<AgyUsageResult> | null = null;

/**
 * 通过 `agy -p /usage --output-format json` 只读查询当前账号模型配额（0 turn，不消耗对话 token，并发单飞去重）
 */
export async function fetchAgyUsage(executablePath?: string, cwd?: string): Promise<AgyUsageResult> {
	if (inFlightUsagePromise) {
		return inFlightUsagePromise;
	}
	const launch = resolveEngineCliLaunch("agy", {
		executablePath,
		cwd,
	});
	inFlightUsagePromise = (async (): Promise<AgyUsageResult> => {
		const res = await runProcess({
			cmd: launch.file,
			args: [...launch.args, "-p", "/usage", "--output-format", "json"],
			cwd: cwd || process.cwd(),
			inheritEnv: withAgyHeadlessAuthEnv(),
			timeoutMs: 15000,
			maxBytes: 512 * 1024,
		});
		const rawOut = String(res.stdout || "").trim();
		const rawErr = String(res.stderr || "").trim();
		if (rawOut) {
			try {
				const parsed = JSON.parse(rawOut) as {
					status?: string;
					response?: unknown;
					error?: { message?: string } | string;
					command?: { name?: string; data?: AgyUsageData };
				};
				if (parsed?.command?.name === "usage" && parsed?.command?.data) {
					return {
						ok: true,
						data: parsed.command.data,
						text: formatAgyUsageText(parsed.command.data) || String(parsed.response || "").trim(),
						fetchedAt: Date.now(),
					};
				}
				const jsonErr =
					(typeof parsed?.error === "object" && parsed.error !== null ? parsed.error.message : parsed?.error) ||
					parsed?.response;
				if (typeof jsonErr === "string" && jsonErr.trim()) {
					return {
						ok: parsed.status === "SUCCESS",
						error: parsed.status === "SUCCESS" ? undefined : jsonErr.trim(),
						text: jsonErr.trim(),
						fetchedAt: Date.now(),
					};
				}
			} catch {}
		}
		const msg = rawErr || rawOut || res.spawnError || "查询 Antigravity 配额失败";
		return { ok: false, error: msg };
	})().finally(() => {
		inFlightUsagePromise = null;
	});
	return inFlightUsagePromise;
}

/**
 * 列出 Antigravity 可用模型：官方 `agy models` 输出与 Magpie 网关目录合并，
 * 返回带引擎命名空间前缀的模型列表。两个驱动（agy / agy-acp）共用同一个可执行文件缓存。
 */
export async function listAgyModels(opts: {
	id: string;
	executablePath?: string;
}): Promise<Array<{ id: string; name: string }>> {
	const routeTag = getAgyMagpieDualRoute() ? `magpie:${getAgyMagpieGatewayUrl()}` : "off";
	const key = `${opts.executablePath ?? ""}|${routeTag}`;
	// 缓存里存 agy 原样的 id；引擎命名空间只在返回时加，两个驱动（agy / agy-acp）
	// 共用同一个可执行文件缓存
	const namespaced = (list: AgyModelOption[]) => list.map((m) => ({ ...m, id: namespacedAgyModelId(opts.id, m.id) }));
	const cached = agyModelsCache.get(key);
	if (cached && Date.now() - cached.at < AGY_SHARED_CACHE_TTL_MS) {
		return namespaced(cached.value);
	}
	const existing = inFlightAgyModels.get(key);
	if (existing) {
		return namespaced(await existing);
	}
	const task = (async (): Promise<AgyModelOption[]> => {
		const magpiePromise = fetchAgyMagpieModels();
		let official: AgyModelOption[] = [];
		try {
			const launch = resolveEngineCliLaunch("agy", {
				executablePath: opts.executablePath,
				args: ["models"],
			});
			const res = await runProcess({
				cmd: launch.file,
				args: launch.args,
				inheritEnv: withAgyHeadlessAuthEnv(),
				timeoutMs: 8000,
				maxBytes: 64 * 1024,
			});
			if (res.spawnError || res.timedOut || res.code !== 0) {
				throw new Error(res.spawnError || res.stderr || `agy models exited with ${res.code}`);
			}
			official = parseAgyModelsOutput(res.stdout);
		} catch {
			// CLI 探测失败时忽略异常，保持 official=[] 由下方合并兜底列表
		}

		const magpieModels = await magpiePromise;
		const merged = mergeAgyModels(official, magpieModels);
		// 仅当真正拉取到官方模型时写入缓存，避免 CLI 偶发失败把兜底列表锁死 60 秒
		if (official.length > 0) {
			agyModelsCache.set(key, { value: merged, at: Date.now() });
		}
		return merged;
	})();
	inFlightAgyModels.set(key, task);
	try {
		return namespaced(await task);
	} finally {
		if (inFlightAgyModels.get(key) === task) {
			inFlightAgyModels.delete(key);
		}
	}
}

/**
 * 执行 Antigravity 驱动专属斜杠命令（目前仅支持本地快速查询 /usage）。
 * 返回 true 表示命令已处理，false 表示交由上层继续分派。
 */
export async function execAgySlashCommand(
	opts: { executablePath?: string; cwd: string },
	name: string,
	_args: string,
	context?: AgySlashCommandContext,
): Promise<boolean> {
	if (name !== "usage") {
		return false;
	}
	context?.emitNotice?.("info", "正在查询模型配额，请稍候…", "Fetching model quota...");
	const res = await fetchAgyUsage(opts.executablePath, opts.cwd);
	if (!res.ok) {
		const errMsg = res.error || "当前账号暂不支持查询配额或查询失败";
		context?.emitNotice?.("warning", errMsg, errMsg);
		return true;
	}
	const text = res.text || "暂无可用配额数据";
	if (typeof context?.emitUsageCard === "function" && res.data) {
		context.emitUsageCard({
			text,
			usageData: res.data,
			fetchedAt: res.fetchedAt,
		});
	} else {
		context?.emitNotice?.("info", text, text);
	}
	return true;
}

/**
 * 将附件说明拼接到提示词末尾（CLI 文本附件通道）。
 */
export function buildAgyPrompt(prompt: string, attachments?: PromptAttachment[]): string {
	if (!Array.isArray(attachments) || attachments.length === 0) return prompt;
	const notes = attachments
		.map((att) => describeCliAttachment(att))
		.filter((line): line is string => typeof line === "string" && line.length > 0);
	if (notes.length === 0) return prompt;
	return `${prompt}\n\n[Attachments]\n${notes.join("\n")}`;
}
