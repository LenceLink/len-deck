import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmdirSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Antigravity (ACP) 双路模型路由配置单源：
 * - 关闭（默认 false）：100% 保持上游原版行为，不读取也不访问 magpie 网关。
 * - 开启（true）：官方模型（ID 不含 `/`）走默认 `.gemini`（原生 OAuth + bili 压缩）；
 *   magpie 网关模型（ID 含 `/`）走独立 `.gemini-magpie`（Enterprise Gateway），单进程按需切 `--gemini-dir`。
 */
export const DEFAULT_AGY_MAGPIE_DUAL_ROUTE = false;
export const DEFAULT_AGY_MAGPIE_GATEWAY_URL = "http://127.0.0.1:3425";
export const DEFAULT_AGY_MAGPIE_GEMINI_DIR = ".gemini-magpie";

let currentAgyMagpieDualRoute = DEFAULT_AGY_MAGPIE_DUAL_ROUTE;
let currentAgyMagpieGatewayUrl = DEFAULT_AGY_MAGPIE_GATEWAY_URL;
const changeListeners = new Set<() => void>();

/** 规范化双路路由开关。 */
export function normalizeAgyMagpieDualRoute(raw: unknown): boolean {
	return raw === true;
}

/** 规范化 Magpie 网关地址（仅接受 http/https，去除末尾斜杠；无效值回退默认地址）。 */
export function normalizeAgyMagpieGatewayUrl(raw: unknown): string {
	if (typeof raw !== "string") return DEFAULT_AGY_MAGPIE_GATEWAY_URL;
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed) return DEFAULT_AGY_MAGPIE_GATEWAY_URL;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return DEFAULT_AGY_MAGPIE_GATEWAY_URL;
		}
		return trimmed;
	} catch {
		return DEFAULT_AGY_MAGPIE_GATEWAY_URL;
	}
}

/** 获取独立 `--gemini-dir` 目录名（相对于用户家目录）。 */
export function getAgyMagpieGeminiDirName(): string {
	const envDir = process.env.PI_WEB_AGY_MAGPIE_GEMINI_DIR?.trim();
	return envDir || DEFAULT_AGY_MAGPIE_GEMINI_DIR;
}

/** 获取隔离目录对应的 `antigravity-cli` 数据目录路径。 */
export function getAgyMagpieCliDataDir(homeDir = homedir()): string {
	return join(homeDir, getAgyMagpieGeminiDirName(), "antigravity-cli");
}

/**
 * 获取所有可能存放 Antigravity CLI 会话与 transcript 的数据目录（官方 `.gemini` 优先，其次 Magpie 隔离目录）。
 * 拆开 `.gemini-magpie/antigravity-cli` 软链后，用于统一检索新老会话与 transcript。
 */
export function getAgyCliDataDirs(homeDir = homedir()): string[] {
	const official = join(homeDir, ".gemini", "antigravity-cli");
	const magpie = getAgyMagpieCliDataDir(homeDir);
	return magpie === official ? [official] : [official, magpie];
}

/** 根据已剥离引擎前缀的裸模型 ID 解析本轮应使用的 `antigravity-cli` 数据目录。 */
export function resolveAgyCliDataDirForModel(bareModel: string, homeDir = homedir()): string {
	if (currentAgyMagpieDualRoute && isMagpieGatewayModelId(bareModel)) {
		return getAgyMagpieCliDataDir(homeDir);
	}
	return join(homeDir, ".gemini", "antigravity-cli");
}

/** 在官方与 Magpie 两个 `antigravity-cli` 目录中定位指定会话的 transcript 文件路径；均不存在时优先回退至 preferredCliDataDir。 */
export function resolveAgyTranscriptPath(
	convId: string,
	filename: "transcript.jsonl" | "transcript_full.jsonl" = "transcript.jsonl",
	homeDir = homedir(),
	preferredCliDataDir?: string,
): string {
	if (typeof convId !== "string" || !convId) return "";
	const rawDirs = getAgyCliDataDirs(homeDir);
	const dirs = preferredCliDataDir
		? [preferredCliDataDir, ...rawDirs.filter((dir) => dir !== preferredCliDataDir)]
		: rawDirs;
	for (const dir of dirs) {
		const candidate = join(dir, "brain", convId, ".system_generated", "logs", filename);
		if (existsSync(candidate)) return candidate;
	}
	return join(preferredCliDataDir || dirs[0]!, "brain", convId, ".system_generated", "logs", filename);
}

/** 判断指定 `antigravity-cli` 数据目录下是否存在对应会话的底层 `.db` 文件。 */
export function hasAgyConversationDb(convId: string, cliDataDir: string): boolean {
	if (!convId || !cliDataDir) return false;
	return existsSync(join(cliDataDir, "conversations", `${convId}.db`));
}

/** 获取当前双路开关状态。 */
export function getAgyMagpieDualRoute(): boolean {
	return currentAgyMagpieDualRoute;
}

/** 获取当前 Magpie 网关地址。 */
export function getAgyMagpieGatewayUrl(): string {
	return currentAgyMagpieGatewayUrl;
}

/** 订阅双路路由配置变更（如驱动层模型缓存失效）。 */
export function onAgyMagpieRouteChange(listener: () => void): () => void {
	changeListeners.add(listener);
	return () => {
		changeListeners.delete(listener);
	};
}

function notifyChangeListeners(): void {
	for (const fn of changeListeners) {
		try {
			fn();
		} catch {}
	}
}

/** 更新双路开关状态；开启时确保独立 `.gemini-magpie` 目录与配置已同步。 */
export function setAgyMagpieDualRoute(raw: unknown): boolean {
	const next = normalizeAgyMagpieDualRoute(raw);
	const changed = next !== currentAgyMagpieDualRoute;
	currentAgyMagpieDualRoute = next;
	if (next) {
		ensureAgyMagpieGeminiDir(currentAgyMagpieGatewayUrl);
	}
	if (changed) notifyChangeListeners();
	return currentAgyMagpieDualRoute;
}

/** 更新 Magpie 网关地址；若当前开关已启用，同步更新 `.gemini-magpie/config/config.json`。 */
export function setAgyMagpieGatewayUrl(raw: unknown): string {
	const next = normalizeAgyMagpieGatewayUrl(raw);
	const changed = next !== currentAgyMagpieGatewayUrl;
	currentAgyMagpieGatewayUrl = next;
	if (currentAgyMagpieDualRoute) {
		ensureAgyMagpieGeminiDir(currentAgyMagpieGatewayUrl);
	}
	if (changed) notifyChangeListeners();
	return currentAgyMagpieGatewayUrl;
}

/**
 * 将源目录中除 `skipNames` 外的所有条目同步为目标目录的符号链接。
 * 若目标已存在且为 0 字节占位文件或空目录（例如 agy 首次启动时自动初始化的空 mcp_config.json / projects），
 * 则安全替换为指向源条目的符号链接；非空真实文件/目录保持不动。
 */
function syncDirSymlinks(sourceDir: string, targetDir: string, skipNames: ReadonlySet<string>): void {
	if (!existsSync(sourceDir)) return;
	let entries: string[];
	try {
		entries = readdirSync(sourceDir);
	} catch {
		return;
	}
	for (const name of entries) {
		if (skipNames.has(name)) continue;
		const srcPath = join(sourceDir, name);
		const dstPath = join(targetDir, name);

		// 判定源条目真实类型（跟随软链），以兼容 Windows 下 dir=junction / file=file
		let isDir = false;
		try {
			isDir = statSync(srcPath).isDirectory();
		} catch {
			// 悬空软链：按文件类型创建或跳过
			try {
				if (!lstatSync(srcPath).isSymbolicLink()) continue;
			} catch {
				continue;
			}
		}

		let shouldCreate = true;
		try {
			const dstStat = lstatSync(dstPath);
			if (dstStat.isSymbolicLink()) {
				if (readlinkSync(dstPath) === srcPath) {
					shouldCreate = false;
				} else {
					unlinkSync(dstPath);
				}
			} else if (dstStat.isFile() && dstStat.size === 0) {
				unlinkSync(dstPath);
			} else if (dstStat.isDirectory() && readdirSync(dstPath).length === 0) {
				rmdirSync(dstPath);
			} else {
				// 目标是非空真实文件或目录，不覆盖用户数据
				shouldCreate = false;
			}
		} catch {
			// 目标不存在，直接创建
		}

		if (shouldCreate) {
			try {
				const linkType = process.platform === "win32" ? (isDir ? "junction" : "file") : isDir ? "dir" : "file";
				symlinkSync(srcPath, dstPath, linkType);
			} catch {
				// 单个条目软链失败不阻断其余条目同步
			}
		}
	}
}

/** 读取源 `~/.gemini/config/config.json` 的非 gateway 配置作为合并底板。 */
function readBaseGeminiConfig(sourceConfigFile: string): Record<string, unknown> {
	if (!existsSync(sourceConfigFile)) return {};
	try {
		const parsed = JSON.parse(readFileSync(sourceConfigFile, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {}
	return {};
}

/**
 * 确保 `<home>/<geminiDir>` 目录、Enterprise Gateway 配置与共享软链已就绪：
 * - 除 `config` 与 `antigravity-cli` 外，自动将 `~/.gemini` 顶层（如 `GEMINI.md`、`antigravity`）
 *   以及 `~/.gemini/config` 下全部条目（如 `hooks.json`、`rules`、`skills`、`mcp_config.json`、`plugins`、`projects`）
 *   软链至隔离目录，保证双路切换时 hooks / rules / skills / MCP 完全一致；
 * - `antigravity-cli` 保持独立真实目录（若历史版本曾建过指向 `~/.gemini/antigravity-cli` 的软链则自动拆开），
 *   彻底隔离官方 `cli-server` 与 Magpie `agy-acp` 的会话状态库与运行态，避免 `cli-server` 冷启动抢跑 Magpie 会话；
 * - `config/config.json` 以 `~/.gemini/config/config.json` 为底板合并，保留 `plugins`/`userSettings` 等字段并覆写 `gateway`。
 * 仅在双路开关开启时调用；失败时静默降级不抛异常阻断主流程。
 */
export function ensureAgyMagpieGeminiDir(gatewayUrl = currentAgyMagpieGatewayUrl, homeDir = homedir()): string | null {
	try {
		const dirName = getAgyMagpieGeminiDirName();
		const sourceRoot = join(homeDir, ".gemini");
		const sourceConfigDir = join(sourceRoot, "config");
		const targetDir = join(homeDir, dirName);
		const configDir = join(targetDir, "config");
		mkdirSync(configDir, { recursive: true });

		// 0. 若旧版曾把 antigravity-cli 整目录软链至 ~/.gemini/antigravity-cli，自动拆开为独立真实目录，
		//    防止原生 cli-server 冷启动扫描共享 conversation_summaries.db 抢跑 Magpie 会话。
		const targetCliDir = join(targetDir, "antigravity-cli");
		try {
			const cliStat = lstatSync(targetCliDir);
			if (cliStat.isSymbolicLink()) {
				unlinkSync(targetCliDir);
			}
		} catch {
			// 目标不存在，直接创建独立目录
		}
		mkdirSync(targetCliDir, { recursive: true });

		// 1. 顶层除 config 与 antigravity-cli 外全量软链（涵盖 GEMINI.md、antigravity 等）
		syncDirSymlinks(sourceRoot, targetDir, new Set(["config", "antigravity-cli"]));
		// 2. config/ 下除 config.json 外全量软链（涵盖 hooks.json、rules、skills、mcp_config.json、plugins、projects 等）
		syncDirSymlinks(sourceConfigDir, configDir, new Set(["config.json"]));

		// 3. 以源 config.json 为底板合并写入 gateway 与 models.listSource，仅在内容变化时落盘
		const baseConfig = readBaseGeminiConfig(join(sourceConfigDir, "config.json"));
		const normalizedUrl = normalizeAgyMagpieGatewayUrl(gatewayUrl);
		const baseModels =
			baseConfig.models && typeof baseConfig.models === "object" && !Array.isArray(baseConfig.models)
				? (baseConfig.models as Record<string, unknown>)
				: {};
		const configFile = join(configDir, "config.json");
		const desired = `${JSON.stringify(
			{
				...baseConfig,
				gateway: {
					enabled: true,
					url: normalizedUrl,
					wireProtocol: "openai",
				},
				models: {
					...baseModels,
					listSource: `${normalizedUrl}/v1/models?format=antigravity`,
				},
			},
			null,
			2,
		)}\n`;
		let prev = "";
		try {
			prev = readFileSync(configFile, "utf8");
		} catch {}
		if (prev !== desired) {
			writeFileSync(configFile, desired, { encoding: "utf8", mode: 0o600 });
		}
		return dirName;
	} catch {
		return null;
	}
}

/**
 * 判断已剥离引擎前缀（`agy-acp/` 或 `agy/`）的裸模型 ID 是否属于 magpie 网关目录模型。
 * 官方模型为扁平 ID（如 `gemini-4-neon-high`、`claude-opus-5-5-high`、`default`）；
 * magpie 网关目录模型均带 `<provider>/` 段（如 `wb2api/deepseek-v4.1-flash-merge`）。
 */
export function isMagpieGatewayModelId(bareModel: string): boolean {
	const trimmed = bareModel.trim();
	if (!trimmed || trimmed === "default") return false;
	return trimmed.includes("/");
}

/**
 * 计算当前模型对应的 `--gemini-dir` 路由结果：
 * - 返回 `{ geminiDir, routeKey }`：
 *   - 官方模型或开关关闭时：`geminiDir = null, routeKey = ""`（100% 走原版默认 `.gemini`）；
 *   - 开关开启且选中 magpie 模型时：确保目录已同步并返回 `{ geminiDir: ".gemini-magpie", routeKey: ".gemini-magpie@<url>" }`。
 */
export function resolveAgyGeminiRoute(
	bareModel: string,
	homeDir = homedir(),
): { geminiDir: string | null; routeKey: string } {
	if (!currentAgyMagpieDualRoute || !isMagpieGatewayModelId(bareModel)) {
		return { geminiDir: null, routeKey: "" };
	}
	const dirName = ensureAgyMagpieGeminiDir(currentAgyMagpieGatewayUrl, homeDir);
	if (!dirName) {
		return { geminiDir: null, routeKey: "" };
	}
	return {
		geminiDir: dirName,
		routeKey: `${dirName}@${currentAgyMagpieGatewayUrl}`,
	};
}

/**
 * 解析 magpie `/v1/models?format=antigravity` 响应体为 `{ id, name }[]`。
 */
export function parseMagpieAntigravityModels(payload: unknown): Array<{ id: string; name: string }> {
	if (!payload || typeof payload !== "object") return [];
	const list = (payload as { list?: unknown }).list;
	if (!Array.isArray(list)) return [];
	const out: Array<{ id: string; name: string }> = [];
	const seen = new Set<string>();
	for (const item of list) {
		if (!item || typeof item !== "object") continue;
		const id =
			typeof (item as { modelId?: unknown }).modelId === "string" ? (item as { modelId: string }).modelId.trim() : "";
		if (!id || seen.has(id)) continue;
		seen.add(id);
		const displayName =
			typeof (item as { displayName?: unknown }).displayName === "string"
				? (item as { displayName: string }).displayName.trim()
				: "";
		out.push({ id, name: displayName || id });
	}
	return out;
}

/**
 * 当双路开关开启时，从已配置的 Magpie 网关拉取 Antigravity 目录模型（上限 32 条，超时静默降级）。
 */
export async function fetchAgyMagpieModels(timeoutMs = 3000): Promise<Array<{ id: string; name: string }>> {
	if (!currentAgyMagpieDualRoute) return [];
	const url = `${currentAgyMagpieGatewayUrl}/v1/models?format=antigravity`;
	try {
		const res = await fetch(url, {
			method: "GET",
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) return [];
		const data = (await res.json()) as unknown;
		return parseMagpieAntigravityModels(data);
	} catch {
		return [];
	}
}
