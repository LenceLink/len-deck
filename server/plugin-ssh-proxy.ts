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

/** 提取本次调用指向的主机标识候选；只读取目标参数，避免把文件内容/路径误当主机。 */
function hostCandidates(method: string, args: unknown[]): string[] {
	const out = new Set<string>();
	const add = (raw: unknown) => {
		if (typeof raw !== "string") return;
		const value = raw.trim();
		if (!value) return;
		const parsed = parseRemoteWorkspaceUri(value);
		if (parsed) {
			out.add(parsed.host);
			out.add(`${parsed.host}:${parsed.port}`);
			out.add(`${parsed.username}@${parsed.host}`);
			out.add(parsed.hostKey);
			return;
		}
		out.add(value);
	};
	const first = args[0];
	if (typeof first === "string") {
		add(first);
		if (method === "getOrConnectHost") {
			const port = typeof args[1] === "number" ? args[1] : 22;
			const user = typeof args[2] === "string" ? args[2] : "";
			if (user) out.add(`${user}@${first}`);
			out.add(`${first}:${port}`);
			if (user) out.add(`${user}@${first}:${port}`);
		}
	} else if (first && typeof first === "object") {
		const record = first as Record<string, unknown>;
		for (const key of ["host", "hostId", "hostname", "uri", "connectionId", "name"]) add(record[key]);
	}
	return [...out];
}

/**
 * 创建插件侧权限裁剪的 SSH 代理：按策略校验读/写/执行与主机白名单，
 * 越权时抛出 PluginSshPermissionError；不触碰全局 getGlobalRemoteSshService()。
 */
export function createScopedPluginSshProxy<T extends object>(service: T, policy: PluginSshPolicy = {}): T {
	const allowRead = policy.allowRead !== false;
	const allowWrite = policy.allowWrite === true;
	const allowExec = policy.allowExec === true;
	const whitelist = policy.allowedHostIds?.length
		? new Set(policy.allowedHostIds.map((id) => id.trim().toLowerCase()).filter(Boolean))
		: null;

	return new Proxy(service, {
		get(target, prop, receiver) {
			const value = Reflect.get(target, prop, receiver);
			if (typeof prop !== "string" || typeof value !== "function") return value;
			const action = classifyMethod(prop);
			if (!action) {
				return () => {
					throw new PluginSshPermissionError(`插件无权调用 SSH 方法：${prop}`, prop);
				};
			}
			return (...args: unknown[]) => {
				const allowed = action === "read" ? allowRead : action === "write" ? allowWrite : allowExec;
				if (!allowed) {
					throw new PluginSshPermissionError(`插件 SSH 权限不足：不允许 ${action} 操作（${prop}）`, prop);
				}
				if (whitelist && !HOSTLESS_READ_METHODS.has(prop)) {
					const candidates = hostCandidates(prop, args);
					if (candidates.length === 0 || !candidates.some((id) => whitelist.has(id.toLowerCase()))) {
						throw new PluginSshPermissionError(
							`插件 SSH 主机未授权：${candidates.join(", ") || "<missing>"}（${prop}）`,
							prop,
							candidates[0],
						);
					}
				}
				return value.apply(target, args);
			};
		},
	});
}
