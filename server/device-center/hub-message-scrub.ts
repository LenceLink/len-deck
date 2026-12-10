/**
 * Hub 错误消息脱敏的纯工具模块。
 *
 * 独立为叶子模块以打断 `local.ts` <-> `shared-rooms.ts` 的运行时循环；
 * 两侧共用同一份脱敏规则，保持原有行为不变。
 */

/**
 * Hub 失败信息会直接展示给用户，但原始消息可能回显配置的凭据或令牌。
 * 这里先替换已知密钥，再按 token 形态做兜底脱敏，保持原有截断长度。
 */
export function scrubHubMessage(message: string, secrets: (string | undefined)[]): string {
	let safe = message;
	for (const secret of secrets) if (secret && secret.length >= 6) safe = safe.split(secret).join("[REDACTED]");
	safe = safe
		.replace(
			/((?:bearer|token|api[-_]?key|secret|password|passwd|credential|authorization)[\s:="']{1,4})[A-Za-z0-9_\-./+=]{8,}/gi,
			"$1[REDACTED]",
		)
		.replace(/[A-Za-z0-9_\-./+=]{32,}/g, (token) =>
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token) ? token : "[REDACTED]",
		);
	return safe.trim().slice(0, 300);
}
