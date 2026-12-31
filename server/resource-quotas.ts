/**
 * 全局可配置资源配额解析：集中读取环境变量并钳制到安全区间，避免巨型模块继续膨胀。
 */

/** 读取整型环境变量并钳制到 [min, max]，缺失或非法时回退默认值 */
function resolveClampedInt(raw: string | undefined, defaultValue: number, min: number, max: number): number {
	if (raw === undefined || raw.trim() === "") return defaultValue;
	const parsed = Number(raw.trim());
	if (!Number.isFinite(parsed)) return defaultValue;
	return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

/** 用户终端数量上限（PI_MAX_TERMINALS，默认 16，钳制 [2, 128]） */
export function resolveMaxTerminals(env: Record<string, string | undefined> = process.env): number {
	return resolveClampedInt(env.PI_MAX_TERMINALS, 16, 2, 128);
}

/** 单个 MCP Bridge 的客户端上限（PI_MAX_MCP_CLIENTS，默认 32，钳制 [4, 256]） */
export function resolveMaxMcpClients(env: Record<string, string | undefined> = process.env): number {
	return resolveClampedInt(env.PI_MAX_MCP_CLIENTS, 32, 4, 256);
}
