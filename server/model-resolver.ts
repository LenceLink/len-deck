import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createSerializedJsonWriter, type SerializedJsonWriter } from "./serialized-json-writer.js";

function defaultAgentDir(agentDir?: string): string {
	return agentDir && agentDir.trim()
		? agentDir.trim()
		: (process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
}

export interface ResolvedProviderCredential {
	providerId: string;
	baseUrl?: string;
	apiKey?: string;
	api?: string;
	headers?: Record<string, string>;
}

export interface CustomModelEntry {
	providerId: string;
	providerName?: string;
	modelId: string;
	name: string;
	api?: string;
	baseUrl?: string;
	reasoning?: boolean;
	vision?: boolean;
	credits?: string;
}

import { stripJsonComments, parseJsonWithComments } from "./json-utils.js";
export { stripJsonComments, parseJsonWithComments };

export function readModelsJson(agentDir?: string): { providers: Record<string, Record<string, unknown>> } {
	const dir = defaultAgentDir(agentDir);
	const filePath = join(dir, "models.json");
	if (!existsSync(filePath)) return { providers: {} };
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed = JSON.parse(stripJsonComments(raw)) as {
			providers?: Record<string, Record<string, unknown>>;
		};
		return { providers: parsed?.providers ?? {} };
	} catch {
		return { providers: {} };
	}
}

/** 判断 models.json 中的服务商条目是否处于启用状态（未显式设为 false 即视为启用）。 */
export function isProviderEnabledEntry(entry: unknown): boolean {
	if (!entry || typeof entry !== "object") return true;
	return (entry as { enabled?: unknown }).enabled !== false;
}

/** 收集 models.json 中被显式关闭（enabled === false）的自定义服务商 ID。 */
export function getDisabledProviderIds(agentDir?: string): Set<string> {
	const { providers } = readModelsJson(agentDir);
	const disabled = new Set<string>();
	for (const [providerId, entry] of Object.entries(providers)) {
		if (!isProviderEnabledEntry(entry)) {
			disabled.add(providerId);
		}
	}
	return disabled;
}

/** 判断指定服务商在 models.json 中是否处于禁用状态。 */
export function isProviderDisabled(providerId: string, agentDir?: string): boolean {
	const pid = providerId.trim();
	if (!pid) return false;
	return getDisabledProviderIds(agentDir).has(pid);
}

/** 若服务商已被关闭则抛出错误，阻止切换或使用。 */
export function assertProviderEnabled(providerId: string, agentDir?: string): void {
	if (isProviderDisabled(providerId, agentDir)) {
		throw new Error(`服务商 ${providerId} 已关闭`);
	}
}

/** 过滤掉来自已禁用服务商的模型列表。 */
export function filterEnabledModels<T extends { provider?: string; id?: string }>(
	models: readonly T[],
	agentDir?: string,
): T[] {
	const disabled = getDisabledProviderIds(agentDir);
	if (disabled.size === 0) return [...models];
	return models.filter((m) => {
		const provider =
			typeof m.provider === "string" && m.provider.trim()
				? m.provider.trim()
				: typeof m.id === "string" && m.id.includes("/")
					? m.id.slice(0, m.id.indexOf("/")).trim()
					: "";
		return !provider || !disabled.has(provider);
	});
}

export function readAuthJson(agentDir?: string): Record<string, unknown> {
	const dir = defaultAgentDir(agentDir);
	const filePath = join(dir, "auth.json");
	if (!existsSync(filePath)) return {};
	try {
		const raw = readFileSync(filePath, "utf8");
		return (JSON.parse(raw) as Record<string, unknown>) ?? {};
	} catch {
		return {};
	}
}

export function readProviderKeysJson(agentDir?: string): Record<
	string,
	{
		activeKeyName: string | null;
		keys: Array<{ name: string; apiKey: string }>;
	}
> {
	const dir = defaultAgentDir(agentDir);
	const filePath = join(dir, "provider-keys.json");
	if (!existsSync(filePath)) return {};
	try {
		const raw = readFileSync(filePath, "utf8");
		return JSON.parse(raw) as Record<
			string,
			{
				activeKeyName: string | null;
				keys: Array<{ name: string; apiKey: string }>;
			}
		>;
	} catch {
		return {};
	}
}

export function resolveProviderCredential(
	agentDir: string | undefined,
	providerId: string,
): ResolvedProviderCredential {
	const dir = defaultAgentDir(agentDir);
	const pid = providerId.trim();
	const { providers } = readModelsJson(dir);
	const prov = providers[pid];

	let baseUrl: string | undefined = typeof prov?.baseUrl === "string" ? prov.baseUrl.trim() : undefined;
	let apiKey: string | undefined = typeof prov?.apiKey === "string" ? prov.apiKey.trim() : undefined;
	const api: string | undefined = typeof prov?.api === "string" ? prov.api.trim() : undefined;
	const headers: Record<string, string> | undefined =
		prov?.headers && typeof prov.headers === "object" && !Array.isArray(prov.headers)
			? (prov.headers as Record<string, string>)
			: undefined;

	if (!apiKey) {
		const multiKeys = readProviderKeysJson(dir);
		const entry = multiKeys[pid];
		if (entry?.keys && entry.keys.length > 0) {
			const active = entry.keys.find((k) => k.name === entry.activeKeyName);
			apiKey = active?.apiKey ?? entry.keys[0]?.apiKey;
		}
	}

	if (!apiKey) {
		const auth = readAuthJson(dir);
		const authEntry = auth[pid];
		if (authEntry && typeof authEntry === "object" && "key" in authEntry) {
			const k = (authEntry as { key?: unknown }).key;
			if (typeof k === "string" && k.trim()) apiKey = k.trim();
		} else if (typeof authEntry === "string" && authEntry.trim()) {
			apiKey = authEntry.trim();
		}
	}

	if (!apiKey) {
		const normPid = pid.toLowerCase();
		if (normPid === "anthropic" || normPid.includes("claude")) {
			apiKey = process.env.ANTHROPIC_API_KEY?.trim();
		} else if (normPid === "deepseek") {
			apiKey = process.env.DEEPSEEK_API_KEY?.trim();
		} else if (normPid === "openai") {
			apiKey = process.env.OPENAI_API_KEY?.trim();
		} else if (normPid === "openrouter") {
			apiKey = process.env.OPENROUTER_API_KEY?.trim();
		} else if (normPid === "google" || normPid.includes("gemini")) {
			apiKey = process.env.GEMINI_API_KEY?.trim() ?? process.env.GOOGLE_API_KEY?.trim();
		}
	}

	if (!baseUrl) {
		const normPid = pid.toLowerCase();
		if (normPid === "anthropic" || normPid.includes("claude")) {
			baseUrl = process.env.ANTHROPIC_BASE_URL?.trim();
		} else if (normPid === "deepseek") {
			baseUrl = process.env.DEEPSEEK_BASE_URL?.trim();
		} else if (normPid === "openai") {
			baseUrl = process.env.OPENAI_BASE_URL?.trim();
		}
	}

	return {
		providerId: pid,
		baseUrl: baseUrl || undefined,
		apiKey: apiKey || undefined,
		api: api || undefined,
		headers,
	};
}

export function listCustomModelsFromConfig(
	agentDir?: string,
	filter?: (entry: { providerId: string; api?: string; baseUrl?: string; modelId?: string }) => boolean,
): CustomModelEntry[] {
	const dir = defaultAgentDir(agentDir);
	const { providers } = readModelsJson(dir);
	const results: CustomModelEntry[] = [];

	for (const [providerId, p] of Object.entries(providers)) {
		if (!isProviderEnabledEntry(p)) continue;
		const api = typeof p.api === "string" ? p.api.trim() : undefined;
		const baseUrl = typeof p.baseUrl === "string" ? p.baseUrl.trim() : undefined;
		const providerName = typeof p.name === "string" ? p.name.trim() : undefined;

		if (Array.isArray(p.models)) {
			for (const m of p.models) {
				if (!m || typeof m !== "object") continue;
				const row = m as Record<string, unknown>;
				const modelId = typeof row.id === "string" ? row.id.trim() : "";
				if (!modelId) continue;

				if (filter && !filter({ providerId, api, baseUrl, modelId })) {
					continue;
				}

				const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : modelId;
				const credits = typeof row.credits === "string" && row.credits.trim() ? row.credits.trim() : undefined;
				results.push({
					providerId,
					providerName,
					modelId,
					name,
					api,
					baseUrl,
					reasoning: Boolean(row.reasoning),
					vision: Array.isArray(row.input) ? row.input.includes("image") : undefined,
					...(credits ? { credits } : {}),
				});
			}
		}
	}

	return results;
}

export type KnownModelProtocol =
	| "openai-completions"
	| "openai-responses"
	| "anthropic-messages"
	| "google-generative-ai"
	| "ollama"
	| "bedrock"
	| string;

export function resolveModelProtocol(api?: string, providerId?: string, modelId?: string): KnownModelProtocol {
	const rawApi = (api ?? "").trim().toLowerCase();
	if (rawApi) {
		if (rawApi === "anthropic-messages" || rawApi === "anthropic") return "anthropic-messages";
		if (rawApi === "openai-completions" || rawApi === "openai") return "openai-completions";
		if (rawApi === "openai-responses") return "openai-responses";
		if (rawApi === "google-generative-ai" || rawApi === "gemini" || rawApi === "google") {
			return "google-generative-ai";
		}
		return rawApi;
	}

	const pid = (providerId ?? "").trim().toLowerCase();
	const mid = (modelId ?? "").trim().toLowerCase();

	if (
		pid.includes("openai") ||
		pid.includes("deepseek") ||
		pid.includes("groq") ||
		pid.includes("mistral") ||
		pid.includes("openrouter")
	) {
		return "openai-completions";
	}
	if (pid === "anthropic" || pid.includes("claude") || pid.includes("anthropic")) {
		return "anthropic-messages";
	}
	if (pid === "google-vertex") return "google-vertex";
	if (pid === "google" || pid === "gemini") {
		return "google-generative-ai";
	}
	if (pid === "ollama") return "ollama";
	if (pid === "bedrock") return "bedrock";

	if (mid.startsWith("claude")) {
		return "anthropic-messages";
	}
	if (mid.startsWith("gemini")) {
		return "google-generative-ai";
	}

	return "openai-completions";
}

/** 回环主机名（`URL.hostname` 对 IPv6 保留方括号，故只列 `[::1]`）。 */
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "host.docker.internal"]);

/** 本机回环网关（Magpie / oneapi 等普遍在单端口上做协议转换，Anthropic 端点同源可用）。 */
export function isLoopbackGatewayUrl(baseUrl?: string): boolean {
	const raw = (baseUrl ?? "").trim().toLowerCase();
	if (!raw) return false;
	try {
		return LOOPBACK_HOSTNAMES.has(new URL(raw).hostname);
	} catch {
		return false;
	}
}

/** 本机网关也接不住的协议：这些条目没有 Anthropic 端点，放进 Claude Code 只会多一个选不动的模型项。 */
const CLAUDE_GATEWAY_UNSUPPORTED = new Set(["ollama", "bedrock", "google-generative-ai", "google-vertex"]);

/** OpenAI 风格基地址（`…/v1`）换算成 Anthropic 基地址：剥掉尾部 `/v1`，其余原样返回。 */
export function anthropicBaseUrlFromOpenAi(baseUrl: string): string {
	const trimmed = baseUrl.trim();
	return trimmed.replace(/\/v1\/?$/i, "").replace(/\/+$/, "") || trimmed;
}

export function isProtocolSupportedByEngine(
	engine: string,
	api?: string,
	providerId?: string,
	modelId?: string,
	gatewayBaseUrl?: string,
): boolean {
	const normEngine = engine.toLowerCase().trim();
	const protocol = resolveModelProtocol(api, providerId, modelId);

	if (normEngine === "pi") {
		return true;
	}

	if (normEngine === "dsh") {
		return protocol === "openai-completions" || protocol === "openai-responses";
	}

	if (normEngine === "claude") {
		// 回环网关的 OpenAI 条目由调用方改投 claude-gateway；此处只认原生 Anthropic 协议。
		return protocol === "anthropic-messages";
	}

	if (normEngine === "claude-gateway") {
		return isLoopbackGatewayUrl(gatewayBaseUrl) && !CLAUDE_GATEWAY_UNSUPPORTED.has(protocol);
	}

	if (normEngine === "durable") {
		return (
			protocol === "openai-completions" ||
			protocol === "openai-responses" ||
			protocol === "anthropic-messages" ||
			protocol === "google-generative-ai" ||
			protocol === "google-vertex"
		);
	}

	if (normEngine === "codex") {
		// Codex 只说 Responses：CLI 直接拒绝 `wire_api = "chat"`（openai/codex 讨论 7782），
		// codex-acp 的网关白名单也只有 { openai: "responses" }，其他协议列出来也必然连不上。
		return protocol === "openai-responses";
	}

	return true;
}

export interface GlobalAgentSettings {
	defaultThinkingLevel?: string;
	modelThinkingLevels?: Record<string, string>;
	[key: string]: unknown;
}

/**
 * 全局思考档位记忆的进程内待落盘缓存与串行写入器（按 settings.json 路径隔离）。
 *
 * `saveModelThinkingLevelToSettings` 改为异步落盘后（#966），`setThinking()` 之后立刻 `newChat()`
 * 会经 `getModelThinkingLevelFromSettings` 读磁盘，拿到落盘前的旧档位。这里同步登记内存值并叠加到
 * 读取结果上，落盘成功后清除，既保证「读到自己刚写入的值」，也不会长期遮蔽外部进程的修改。
 */
const pendingThinkingLevels = new Map<string, Map<string, string>>();
const settingsWriters = new Map<string, SerializedJsonWriter>();

function settingsWriterFor(filePath: string): SerializedJsonWriter {
	let writer = settingsWriters.get(filePath);
	if (!writer) {
		writer = createSerializedJsonWriter(filePath, { label: "settings.json" });
		settingsWriters.set(filePath, writer);
	}
	return writer;
}

/** 同步读取并校验 settings.json：仅文件不存在时按空对象初始化，损坏/不可读直接抛错拒绝覆盖。 */
function readSettingsForWrite(filePath: string): Record<string, unknown> {
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed = JSON.parse(stripJsonComments(raw));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("settings.json 根节点不是有效 JSON 对象");
		}
		return parsed as Record<string, unknown>;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT") return {};
		const msg = err instanceof Error ? err.message : String(err);
		throw new Error(`无法读取或解析 ${filePath}，已拒绝覆盖：${msg}`);
	}
}

export function readGlobalSettings(agentDir?: string): GlobalAgentSettings {
	const dir = defaultAgentDir(agentDir);
	const filePath = join(dir, "settings.json");
	let settings: GlobalAgentSettings = {};
	if (existsSync(filePath)) {
		try {
			const raw = readFileSync(filePath, "utf8");
			const parsed = JSON.parse(stripJsonComments(raw)) as unknown;
			settings = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as GlobalAgentSettings) : {};
		} catch {
			settings = {};
		}
	}
	const pending = pendingThinkingLevels.get(filePath);
	if (pending && pending.size > 0) {
		const diskLevels =
			settings.modelThinkingLevels &&
			typeof settings.modelThinkingLevels === "object" &&
			!Array.isArray(settings.modelThinkingLevels)
				? settings.modelThinkingLevels
				: {};
		settings = { ...settings, modelThinkingLevels: { ...diskLevels, ...Object.fromEntries(pending) } };
	}
	return settings;
}

export function getModelThinkingLevelFromSettings(modelId?: string, agentDir?: string): string | undefined {
	if (!modelId) return undefined;
	const settings = readGlobalSettings(agentDir);
	const levels = settings.modelThinkingLevels;
	if (levels && typeof levels === "object") {
		if (levels[modelId]) return levels[modelId];
		const slashIdx = modelId.indexOf("/");
		const bareId = slashIdx >= 0 ? modelId.slice(slashIdx + 1) : modelId;
		for (const [k, v] of Object.entries(levels)) {
			if (k === bareId || k.endsWith(`/${bareId}`)) {
				return v;
			}
		}
	}
	return settings.defaultThinkingLevel;
}

/**
 * 写入全局思考档位记忆：读/校验仍同步（settings.json 损坏时必须同步抛错拒绝覆盖），
 * 落盘走串行写入器（非阻塞、同文件有序、并发读-改-写不互相覆盖，见 #966）。
 * 同步登记 pending 内存值，保证异步落盘完成前读到的也是最新档位。
 */
export function saveModelThinkingLevelToSettings(modelId: string, level: string, agentDir?: string): Promise<void> {
	if (!modelId || !level) return Promise.resolve();
	const dir = defaultAgentDir(agentDir);
	const filePath = join(dir, "settings.json");
	// 同步读/校验：文件损坏时立刻抛错拒绝覆盖，既不进异步队列也不污染内存待落盘缓存
	readSettingsForWrite(filePath);
	let pending = pendingThinkingLevels.get(filePath);
	if (!pending) {
		pending = new Map<string, string>();
		pendingThinkingLevels.set(filePath, pending);
	}
	pending.set(modelId, level);
	return settingsWriterFor(filePath).update(async (writeNow) => {
		// 串行链内重新读盘再合并全部待落盘档位：并发/连续保存不会互相覆盖，也不丢外部改动
		const current = readSettingsForWrite(filePath);
		const diskLevels = (
			current.modelThinkingLevels &&
			typeof current.modelThinkingLevels === "object" &&
			!Array.isArray(current.modelThinkingLevels)
				? { ...(current.modelThinkingLevels as Record<string, string>) }
				: {}
		) as Record<string, string>;
		const merged: Record<string, string> = { ...diskLevels };
		for (const [id, value] of pending) merged[id] = value;
		await writeNow({ ...current, modelThinkingLevels: merged });
		// 仅清理已落盘且期间未被新写入覆盖的键（更新的值留给下一笔排队写入）
		for (const [id, value] of [...pending]) {
			if (merged[id] === value) pending.delete(id);
		}
	});
}

/** 等所有思考档位落盘完成（关停与需要「已持久化」事实的测试用）。 */
export async function flushModelThinkingLevelWrites(): Promise<void> {
	await Promise.all([...settingsWriters.values()].map((writer) => writer.flush()));
}

export function isModelProtocolSupportedByEngine(
	engine: string,
	meta: {
		api?: string;
		providerId: string;
		modelId?: string;
		baseUrl?: string;
	},
	gatewayBaseUrl?: string,
): boolean {
	return isProtocolSupportedByEngine(engine, meta.api, meta.providerId, meta.modelId, gatewayBaseUrl ?? meta.baseUrl);
}
