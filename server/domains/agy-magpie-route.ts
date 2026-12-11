import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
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
 * 确保 `<home>/<geminiDir>` 目录、Enterprise Gateway 配置与 `antigravity-cli` 软链已就绪。
 * 仅在双路开关开启时调用；失败时静默降级不抛异常阻断主流程。
 */
export function ensureAgyMagpieGeminiDir(gatewayUrl = currentAgyMagpieGatewayUrl, homeDir = homedir()): string | null {
	try {
		const dirName = getAgyMagpieGeminiDirName();
		const targetDir = join(homeDir, dirName);
		const configDir = join(targetDir, "config");
		mkdirSync(configDir, { recursive: true });

		// 将 antigravity-cli 软链到默认 ~/.gemini/antigravity-cli，确保跨路 session/resume 读写同一份会话历史
		const realCliDir = join(homeDir, ".gemini", "antigravity-cli");
		const linkCliDir = join(targetDir, "antigravity-cli");
		let linkExists = false;
		try {
			lstatSync(linkCliDir);
			linkExists = true;
		} catch {}
		if (!linkExists && existsSync(realCliDir)) {
			symlinkSync(realCliDir, linkCliDir, process.platform === "win32" ? "junction" : "dir");
		}

		// 仅在内容变化时落盘，避免重复写文件
		const configFile = join(configDir, "config.json");
		const desired = `${JSON.stringify(
			{
				gateway: {
					enabled: true,
					url: normalizeAgyMagpieGatewayUrl(gatewayUrl),
					wireProtocol: "openai",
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
			writeFileSync(configFile, desired, "utf8");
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
