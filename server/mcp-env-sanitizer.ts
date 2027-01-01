/**
 * MCP 子进程环境变量安全净化与展开白名单。
 * 目的：防止默认继承宿主环境时把敏感凭据（API Key / Token / 密码等）透传给 MCP 子进程。
 * 需要显式放行敏感键时用 PI_MCP_ENV_ALLOW（逗号分隔键名）；灰度回退用 PI_MCP_ENV_PASSTHROUGH=1。
 */

/** 敏感环境变量键名模式：按后缀匹配（前缀边界为字符串开头或下划线） */
const SENSITIVE_ENV_KEY_RE =
	/(?:^|_)(?:API_?KEY|SECRET(?:_?KEY)?|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_?KEY|ACCESS_?KEY(?:_?ID)?|AUTH_?TOKEN|AUTHORIZATION|COOKIE|BEARER|PAT|(?:ENCRYPTION|SIGNING|MASTER)_?KEY)$/i;

/** 是否属于敏感环境变量键名（如 OPENAI_API_KEY / AWS_SECRET_ACCESS_KEY / PI_WEB_TOKEN） */
export function isSensitiveEnvKey(key: string): boolean {
	const trimmed = key.trim();
	if (!trimmed) return false;
	if (trimmed.toUpperCase() === "PI_WEB_TOKEN") return true;
	return SENSITIVE_ENV_KEY_RE.test(trimmed);
}

/** 解析 PI_MCP_ENV_ALLOW 逗号分隔白名单（大小写不敏感，忽略空项） */
function parseAllowList(env: Record<string, string | undefined>): Set<string> {
	const raw = env.PI_MCP_ENV_ALLOW;
	if (!raw) return new Set();
	return new Set(
		raw
			.split(",")
			.map((s) => s.trim().toUpperCase())
			.filter((s) => s.length > 0),
	);
}

/**
 * 构造可传给 MCP 子进程的基础环境：
 * - 默认保留所有非敏感变量（含 PATH / HOME / 代理 / Windows 系统变量等），剔除命中 isSensitiveEnvKey 的键；
 * - PI_MCP_ENV_ALLOW 白名单显式放行指定敏感键；
 * - PI_MCP_ENV_PASSTHROUGH=1 时原样透传（保守灰度回退开关）。
 */
export function buildAllowedBaseEnv(baseEnv: Record<string, string | undefined> = process.env): Record<string, string> {
	const out: Record<string, string> = {};
	const passthrough = baseEnv.PI_MCP_ENV_PASSTHROUGH === "1";
	const allowList = passthrough ? null : parseAllowList(baseEnv);
	for (const [key, value] of Object.entries(baseEnv)) {
		if (typeof value !== "string") continue;
		if (!passthrough && isSensitiveEnvKey(key) && !allowList?.has(key.toUpperCase())) continue;
		out[key] = value;
	}
	return out;
}

/** 从已净化的允许集合展开 ${VAR}；未在允许集合中的变量（含未放行的敏感键）展开为空串 */
export function expandEnvVarsFrom(val: string, allowedEnv: Record<string, string | undefined>): string {
	return val.replace(/\$\{([^}]+)\}/g, (_, key: string) => allowedEnv[key] ?? "");
}

/** 组装 MCP stdio 子进程环境：先净化基础环境，再合并 spec.env（value 只按允许集合展开） */
export function buildMcpSpawnEnv(
	specEnv?: Record<string, string>,
	baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
	const allowedBase = buildAllowedBaseEnv(baseEnv);
	const out: Record<string, string> = { ...allowedBase };
	if (specEnv) {
		for (const [key, value] of Object.entries(specEnv)) {
			out[key] = expandEnvVarsFrom(value, allowedBase);
		}
	}
	return out;
}
