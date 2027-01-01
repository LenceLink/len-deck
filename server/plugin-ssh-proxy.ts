import { parseRemoteWorkspaceUri } from "./remote-ssh-service.js";

/** 插件侧 SSH 权限策略：默认只读，写入与执行必须显式放开。 */
export interface PluginSshPolicy {
	allowRead?: boolean;
	allowWrite?: boolean;
	allowExec?: boolean;
	/** 可选主机白名单（主机名、`user@host`、`host:port`、连接 id 或 profile 名）。 */
	allowedHostIds?: readonly string[];
}

/** 插件越权访问 SSH 时抛出的明确权限错误。 */
export class PluginSshPermissionError extends Error {
	readonly code = "PLUGIN_SSH_PERMISSION_DENIED";

	constructor(
		message: string,
		readonly method?: string,
		readonly hostId?: string,
	) {
		super(message);
		this.name = "PluginSshPermissionError";
	}
}

type SshAction = "read" | "write" | "exec";

/** 只读方法白名单（显式枚举，避免把 getOrConnect* 等暴露裸连接的入口放给插件）。 */
const READ_METHODS = new Set([
	"listHosts",
	"getHostStatus",
	"listProfiles",
	"listDir",
	"sftpStat",
	"sftpReaddir",
	"sftpReadDir",
	"sftpReadFile",
	"sftpCreateReadStream",
]);

/** 不绑定特定主机的全局只读列举方法；其余方法在启用 allowedHostIds 白名单时必须能解析出授权主机 */
const HOSTLESS_READ_METHODS = new Set(["listHosts", "listProfiles"]);

const WRITE_METHODS = new Set([
	"closeConnection",
	"saveProfile",
	"deleteProfile",
	"sftpWriteFile",
	"sftpMkdirRecursive",
	"sftpRename",
	"sftpRemove",
	"sftpCopy",
	"trustHostKey",
]);

const EXEC_METHODS = new Set([
	"exec",
	"execInWorkspace",
	"probe",
	"installTools",
	"openShell",
	"createCommandPty",
	"createVirtualPty",
]);

function classifyMethod(method: string): SshAction | undefined {
	if (EXEC_METHODS.has(method)) return "exec";
	if (WRITE_METHODS.has(method)) return "write";
	if (READ_METHODS.has(method)) return "read";
	return undefined;
}

/** 对象参数中可能指向主机/档案的候选字段名 */
const HOST_CANDIDATE_KEYS = ["id", "host", "hostId", "hostname", "uri", "connectionId", "name", "profileName"] as const;

/** 将单个字符串解析为等价主机标识别名集合（URI 展开为 host/host:port/user@host/hostKey） */
function hostAliases(raw: unknown): string[] {
	if (typeof raw !== "string") return [];
	const value = raw.trim();
	if (!value) return [];
	const parsed = parseRemoteWorkspaceUri(value);
	if (parsed) {
		return [parsed.host, `${parsed.host}:${parsed.port}`, `${parsed.username}@${parsed.host}`, parsed.hostKey];
	}
	return [value];
}

/** 收集对象参数里的主机候选字段，每个非空字段单独成组（字段内多个别名任命中原机即可） */
function collectObjectHostGroups(obj: object, groups: string[][]): void {
	const record = obj as Record<string, unknown>;
	for (const key of HOST_CANDIDATE_KEYS) {
		const aliases = hostAliases(record[key]);
		if (aliases.length > 0) groups.push(aliases);
	}
}

/**
 * 提取本次调用所有指向主机的候选组：
 * - 第一个位置参数若是字符串则只把它当目标（避免把路径/命令误判为主机）；
 * - 所有对象参数（如 saveProfile 的 params）都纳入校验，多个候选字段必须全部命中白名单。
 */
function hostCandidateGroups(args: unknown[]): string[][] {
	const groups: string[][] = [];
	const first = args[0];
	if (typeof first === "string") {
		const aliases = hostAliases(first);
		if (aliases.length > 0) groups.push(aliases);
	} else if (first && typeof first === "object" && !Array.isArray(first)) {
		collectObjectHostGroups(first, groups);
	}
	for (let i = 1; i < args.length; i++) {
		const arg = args[i];
		if (arg && typeof arg === "object" && !Array.isArray(arg)) collectObjectHostGroups(arg, groups);
	}
	return groups;
}

/** 所有允许暴露给插件的方法名（显式白名单门面，防止透出私有字段/连接对象/symbol） */
const ALL_ALLOWED_METHODS = [...READ_METHODS, ...WRITE_METHODS, ...EXEC_METHODS];

/**
 * 创建插件侧权限裁剪的 SSH 代理：按策略校验读/写/执行与主机白名单，
 * 越权时抛出 PluginSshPermissionError；不触碰全局 getGlobalRemoteSshService()。
 * 返回显式白名单方法门面：仅暴露允许方法，非白名单属性与 symbol 一律不可见。
 */
export function createScopedPluginSshProxy<T extends object>(service: T, policy: PluginSshPolicy = {}): T {
	const allowRead = policy.allowRead !== false;
	const allowWrite = policy.allowWrite === true;
	const allowExec = policy.allowExec === true;
	const whitelist =
		policy.allowedHostIds !== undefined
			? new Set(policy.allowedHostIds.map((id) => id.trim().toLowerCase()).filter(Boolean))
			: null;

	const facade: Record<string, unknown> = {};
	for (const method of ALL_ALLOWED_METHODS) {
		const action = classifyMethod(method);
		const target = (service as Record<string, unknown>)[method];
		if (!action || typeof target !== "function") continue;
		facade[method] = (...args: unknown[]) => {
			const allowed = action === "read" ? allowRead : action === "write" ? allowWrite : allowExec;
			if (!allowed) {
				throw new PluginSshPermissionError(`插件 SSH 权限不足：不允许 ${action} 操作（${method}）`, method);
			}
			if (whitelist && !HOSTLESS_READ_METHODS.has(method)) {
				const groups = hostCandidateGroups(args);
				// 所有非空候选字段都必须落在白名单内，避免多字段对象里夹带未授权主机绕过校验
				const allAllowed =
					groups.length > 0 && groups.every((aliases) => aliases.some((alias) => whitelist.has(alias.toLowerCase())));
				if (!allAllowed) {
					const candidates = groups.flat();
					throw new PluginSshPermissionError(
						`插件 SSH 主机未授权：${candidates.join(", ") || "<missing>"}（${method}）`,
						method,
						candidates[0],
					);
				}
			}
			return (target as (...a: unknown[]) => unknown).apply(service, args);
		};
	}
	return facade as unknown as T;
}
