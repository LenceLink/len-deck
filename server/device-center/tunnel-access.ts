/**
 * 托管隧道访问权限档位单源裁定模块（完整控制 `full` vs 只读旁观 `readonly`）。
 *
 * 公网中继（relay.ts）与本机 P2P 网关（browser-peer-gateway.ts）必须共同复用本模块，
 * 确保公网中转与局域网/P2P 直连拥有完全一致的 HTTP + WS 只读纵深防线，杜绝切 P2P 后绕过。
 */
import { randomBytes } from "node:crypto";
import { normalizeRelayPath, safePath, type RelayAccessScope } from "./relay-path.js";

/** 隧道链接权限档位：full 为完整控制，readonly 为只读旁观。 */
export type TunnelAccessMode = "full" | "readonly";

/** HTTP 只读允许方法集合（严禁 POST/PUT/PATCH/DELETE）。 */
const READONLY_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** 只读模式下额外禁止的远程桌面、宿主机日志、凭据/环境探测与写副作用路径前缀。 */
const READONLY_BLOCKED_PREFIXES = [
	"/desktop",
	"/desktop-preview",
	"/desktop-ws",
	"/desktop-clipboard-ws",
	"/api/device-desktop",
	"/api/bg-task-log",
	"/api/logs",
	"/api/native-cli",
	"/api/prompt-templates",
	"/api/quick-ask",
	"/api/engine",
	"/api/remote-ssh",
	"/api/settings",
	"/api/models",
	"/api/providers",
	"/api/plugins",
	"/api/mcp",
	"/api/schedules",
	"/api/tts",
	"/api/terminals",
	"/api/workspace",
];

/** 只读模式下禁止读取的敏感目录名（任意路径层级命中即拒绝，不区分大小写）。 */
const READONLY_SENSITIVE_DIR_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".kube", ".pi", ".pi-web"]);

/** 只读模式下禁止读取的高危凭据/密钥文件名（不区分大小写）。 */
const READONLY_SENSITIVE_FILE_PATTERN =
	/^(remote-tunnel\.json|auth\.json|provider-keys\.json|models\.json|credentials(?:\.[^/]+)?|\.env(?:\.[^/]+)?|\.netrc|\.npmrc|\.pypirc|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.[^/]+)?|.*\.(?:pem|key|p12|pfx|jks|keystore))$/i;

/**
 * 校验只读访客传入的文件/目录路径是否为工作区内的安全相对路径（fail-closed）：
 * - 拒绝绝对路径（Unix `/`、`~`、Windows `C:\`、UNC `\\`、`__machine__`、`file:`）；
 * - 拒绝控制字符、残余 `%`、任意 `..` 路径穿越段；
 * - 拒绝已知凭据/私钥/隧道配置文件与敏感隐藏目录。
 */
export function isSafeReadonlyRelativePath(raw: unknown, options: { allowEmpty?: boolean } = {}): raw is string {
	if (typeof raw !== "string") return false;
	const trimmed = raw.trim();
	if (!trimmed) return options.allowEmpty === true;
	let decoded = trimmed;
	try {
		for (let i = 0; i < 4; i++) {
			const next = decodeURIComponent(decoded);
			if (next === decoded) break;
			decoded = next;
		}
	} catch {
		return false;
	}
	if (/[\x00-\x1f]/.test(decoded)) return false;
	// 拒绝任意绝对路径、主目录展开、Windows 盘符、UNC 路径、机器根与协议前缀
	if (
		decoded === "__machine__" ||
		decoded.startsWith("/") ||
		decoded.startsWith("\\") ||
		decoded.startsWith("~") ||
		/^[a-zA-Z]:/.test(decoded) ||
		/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(decoded)
	) {
		return false;
	}
	const segments = decoded.split(/[\\/]+/).filter((seg) => seg.length > 0 && seg !== ".");
	if (segments.length === 0) return options.allowEmpty === true;
	for (let i = 0; i < segments.length; i++) {
		const seg = segments[i]!;
		const lower = seg.toLowerCase();
		if (seg === ".." || lower === "__abs__" || lower === "__machine__") return false;
		if (READONLY_SENSITIVE_DIR_SEGMENTS.has(lower)) return false;
		if (READONLY_SENSITIVE_FILE_PATTERN.test(seg)) return false;
	}
	return true;
}

/**
 * 只读模式下放行的纯查询 WS 客户端消息白名单（fail-closed）。
 *
 * 刻意排除：
 * - 任何写入/执行/修改类消息（prompt / terminal_* / run_command / write_file / set_* / save_* / delete_* / abort* 等）
 * - 含副作用的查询（switch_session / switch_conversation / set_locale / scm_commitmsg / list_models / get_settings / preset_catalog）
 * - 含敏感凭据/授权流或可能枚举宿主机全局目录的消息（complete_path / engine_rule_* / list_projects / list_provider_* / remote_ssh_*）
 */
const READONLY_WS_ALLOWED_TYPES = new Set<string>([
	"hello",
	"ping",
	"pong",
	"get_state",
	"get_commands",
	"list_commands",
	"list_bg_servers",
	"project_scripts",
	"search_files",
	"search_sessions",
	"load_earlier_messages",
	"scm_status",
	"scm_history",
	"scm_filediff",
	"get_tool_info",
	"get_tool_prompt",
	"list_sessions",
	"list_files",
	"read_file",
	"canvas_list",
	"canvas_load",
	"canvas_cards",
	"canvas_get_log",
	"extension_inventory",
	"dsh_patches_list",
	"dsh_preset_list",
	"schedule_list",
	"get_compacted_messages",
	"get_turn_diff",
	"diff_sandbox",
]);

/**
 * 前端初始化或页面切换时会自动发出的背景消息：只读态下静默拦截，避免反复弹出吵人的拒绝警告。
 */
const READONLY_WS_SILENT_DROP_TYPES = new Set<string>([
	"check_update",
	"check_updates_all",
	"check_plugin_updates",
	"set_locale",
	"set_cwd",
	"mark_session_read",
	"draft_update",
	"get_settings",
	"list_models",
	"preset_catalog",
	"refresh_worktrees",
	"list_provider_oauth_flows",
	"list_provider_keys",
]);

/** 解析只读 WS 消息的最大字节上限（防止恶意超大文本帧拖慢 JSON.parse）。 */
const READONLY_WS_MAX_PARSE_BYTES = 64 * 1024;

/** 拒绝只读访客写指令时回发给浏览器的友好告警帧（与前端 notice 协议一致）。 */
export const READONLY_WS_REFUSAL_NOTICE = JSON.stringify({
	type: "notice",
	level: "warning",
	text: "当前为只读旁观链接，无法执行发送或修改操作。",
	textEn: "Read-only viewer link: sending and editing actions are disabled.",
});

/** HTTP 只读拦截统一响应体。 */
export const READONLY_HTTP_ERROR_BODY = JSON.stringify({
	error: "tunnel_readonly",
	code: "tunnel_readonly",
	message: "当前为只读旁观链接，仅支持查看。",
});

/** 严格解析外部传入的 accessMode；非法值返回 null 供接口层拒绝（400）。 */
export function parseTunnelAccessMode(value: unknown): TunnelAccessMode | null {
	if (value === undefined || value === null || value === "") return "full";
	if (value === "full" || value === "readonly") return value;
	return null;
}

/** 宽容归一化持久层/内部默认 accessMode（缺省回退 "full"）。 */
export function normalizeTunnelAccessMode(value: unknown): TunnelAccessMode {
	return value === "readonly" ? "readonly" : "full";
}

/** 为每条只读访客 WS 连接生成隔离的 clientId，防止伪造机主 clientId 接管会话。 */
export function createReadonlyVisitorClientId(): string {
	return `ro-${randomBytes(10).toString("hex")}`;
}

/** 校验隧道 HTTP 请求路径与方法是否被当前权限档位允许（内含防绕过解码归一化与只读文件边界收敛）。 */
export function isTunnelHttpAllowed(
	path: unknown,
	method: string,
	accessMode: TunnelAccessMode,
	scope: RelayAccessScope = "tunnel",
): path is string {
	const upperMethod = String(method || "GET").toUpperCase();
	if (!safePath(path, upperMethod, scope)) return false;
	if (accessMode !== "readonly") return true;
	if (!READONLY_HTTP_METHODS.has(upperMethod)) return false;
	const normalized = normalizeRelayPath(path);
	if (!normalized) return false;
	// 去除尾斜杠，防止 /api/file/、/api/office-media/ 等等价变体绕过 Express 非严格路由校验
	const trimmed = normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
	if (READONLY_BLOCKED_PREFIXES.some((prefix) => trimmed === prefix || trimmed.startsWith(prefix + "/"))) {
		return false;
	}
	// 只读文件下载/Office 媒体预览：严禁绝对路径、敏感文件以及伪造 clientId 越界到机主其他工作区
	if (trimmed === "/api/file" || trimmed === "/api/office-media") {
		try {
			const parsed = new URL(path, "http://local");
			if (parsed.searchParams.has("clientId") && parsed.searchParams.get("clientId")?.trim()) {
				return false;
			}
			const rawTarget = parsed.searchParams.get("path");
			if (!isSafeReadonlyRelativePath(rawTarget, { allowEmpty: false })) return false;
		} catch {
			return false;
		}
	}
	// 只读沙箱预览：严禁 __abs__ 绝对路径模式、敏感路径与伪造 clientId
	if (trimmed === "/api/preview" || trimmed.startsWith("/api/preview/")) {
		try {
			const parsed = new URL(path, "http://local");
			if (parsed.searchParams.has("clientId") && parsed.searchParams.get("clientId")?.trim()) {
				return false;
			}
		} catch {
			return false;
		}
		const previewRel = trimmed.slice("/api/preview/".length);
		if (!isSafeReadonlyRelativePath(previewRel, { allowEmpty: false })) return false;
	}
	return true;
}

/** 校验隧道 WebSocket 升级路径是否被当前权限档位允许（内含防绕过解码归一化）。 */
export function isTunnelWsPathAllowed(
	path: unknown,
	accessMode: TunnelAccessMode,
	scope: RelayAccessScope = "tunnel",
): path is string {
	if (!safePath(path, "WS", scope)) return false;
	if (accessMode !== "readonly") return true;
	const normalized = normalizeRelayPath(path);
	return normalized === "/ws";
}

export type ReadonlyWsInspectionResult =
	{ allowed: true; text: string } | { allowed: false; silent: boolean; msgType?: string };

/**
 * 校验并按需脱敏只读访客发往本机的 WS 文本帧（fail-closed）：
 * - 放行纯只读白名单；
 * - 对 `hello` 强制重写隔离 `clientId` 并剥离 `resumeClientId`/`locale`/`abortOnDisconnectMs`；
 * - 背景探活/设置拉取类静默丢弃（不刷屏警告）；
 * - 其余写/控制操作拒绝并触发友好 notice 提示。
 */
export function inspectReadonlyWsClientMessage(rawText: string, isolatedClientId: string): ReadonlyWsInspectionResult {
	if (
		typeof rawText !== "string" ||
		rawText.length === 0 ||
		Buffer.byteLength(rawText, "utf8") > READONLY_WS_MAX_PARSE_BYTES
	) {
		return { allowed: false, silent: false };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		return { allowed: false, silent: false };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { allowed: false, silent: false };
	}
	const record = parsed as Record<string, unknown>;
	const msgType = typeof record.type === "string" ? record.type : "";
	if (!msgType) return { allowed: false, silent: false };

	if (msgType === "hello") {
		const sanitized: Record<string, unknown> = {
			type: "hello",
			clientId: isolatedClientId,
		};
		if (typeof record.protocolVersion === "number" && Number.isFinite(record.protocolVersion)) {
			sanitized.protocolVersion = record.protocolVersion;
		}
		if (
			typeof record.viewportWidth === "number" &&
			Number.isFinite(record.viewportWidth) &&
			record.viewportWidth > 0 &&
			record.viewportWidth <= 16384
		) {
			sanitized.viewportWidth = Math.round(record.viewportWidth);
		}
		return { allowed: true, text: JSON.stringify(sanitized) };
	}

	if (READONLY_WS_ALLOWED_TYPES.has(msgType)) {
		// 对所有携带文件/目录路径的只读查询强制收口为工作区内安全相对路径，彻底阻断绝对路径/敏感凭据读取
		if (msgType === "read_file" || msgType === "scm_filediff") {
			if (!isSafeReadonlyRelativePath(record.path, { allowEmpty: false })) {
				return { allowed: false, silent: false, msgType };
			}
		} else if (msgType === "list_files" || msgType === "diff_sandbox") {
			if (record.path !== undefined && !isSafeReadonlyRelativePath(record.path, { allowEmpty: true })) {
				return { allowed: false, silent: false, msgType };
			}
		} else if (msgType === "search_files") {
			if (record.scope !== undefined && !isSafeReadonlyRelativePath(record.scope, { allowEmpty: true })) {
				return { allowed: false, silent: false, msgType };
			}
		}
		return { allowed: true, text: rawText };
	}

	if (READONLY_WS_SILENT_DROP_TYPES.has(msgType)) {
		return { allowed: false, silent: true, msgType };
	}

	return { allowed: false, silent: false, msgType };
}
