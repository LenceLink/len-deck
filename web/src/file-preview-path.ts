/**
 * 将文件路径归一化为统一的前端预览匹配键，用于比对前端请求路径与服务端返回的 wire path。
 * - 统一把反斜杠转为正斜杠
 * - 折叠冗余斜杠、`.` 与 `..` 段（保留 UNC `//` 前缀与驱动器盘符）
 * - Windows 盘符统一小写，避免 `e:/...` 与 `E:/...` 不匹配
 */
export function normalizePreviewPath(rawPath: string): string {
	const trimmed = String(rawPath ?? "").trim();
	if (!trimmed) return "";

	const slash = trimmed.replace(/\\/g, "/");
	const isUnc = slash.startsWith("//");
	const driveMatch = /^([A-Za-z]):(\/|$)/.exec(slash);

	let prefix = "";
	let rest = slash;
	if (isUnc) {
		prefix = "//";
		rest = slash.replace(/^\/+/, "");
	} else if (driveMatch) {
		prefix = `${driveMatch[1].toLowerCase()}:/`;
		rest = slash.slice(driveMatch[0].length);
	} else if (slash.startsWith("/")) {
		prefix = "/";
		rest = slash.replace(/^\/+/, "");
	}

	const isAbs = prefix !== "";
	const segments: string[] = [];
	for (const part of rest.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (segments.length > 0 && segments[segments.length - 1] !== "..") {
				segments.pop();
			} else if (!isAbs) {
				segments.push("..");
			}
			continue;
		}
		segments.push(part);
	}

	if (isUnc) return `//${segments.join("/")}`;
	if (driveMatch) return segments.length > 0 ? `${prefix}${segments.join("/")}` : prefix;
	if (prefix === "/") return `/${segments.join("/")}`;
	return segments.join("/");
}

/**
 * 判断两个预览路径是否指向同一目标（兼容 Windows 反斜杠、盘符大小写与相对路径规范化）。
 */
export function samePreviewPath(a: string, b: string): boolean {
	if (a === b) return true;
	const na = normalizePreviewPath(a);
	const nb = normalizePreviewPath(b);
	return na !== "" && na === nb;
}

/**
 * 将路径转换为 URL 友好的正斜杠形式，供 `/api/preview` 逐段编码使用。
 */
export function toPreviewWirePath(rawPath: string): string {
	return String(rawPath ?? "").replace(/\\/g, "/");
}

const REMOTE_SSH_URI_RE = /^ssh:\/\/([^@]+)@([^:]+):(\d+)(\/.*)$/;

/**
 * 将工作区相对路径解析为绝对 wire 路径（统一正斜杠）：
 * - 已是本地绝对路径（`C:/...`、`/...`、`//...`）或 `ssh://...` URI 时仅规范分隔符后原样返回；
 * - 远程 SSH 工作区（`ssh://user@host:port/root`）按远端 POSIX 根路径拼接为远端绝对路径；
 * - `cwd` 为空时原样返回。
 */
export function resolveWorkspaceAbsolutePath(rawPath: string, cwd?: string | null): string {
	const trimmed = String(rawPath ?? "").trim();
	if (!trimmed) return "";
	if (trimmed.startsWith("ssh://")) return trimmed;

	const normalized = trimmed.replace(/\\/g, "/");
	if (/^[A-Za-z]:$/.test(normalized)) return `${normalized}/`;
	if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) return normalized;

	const rawCwd = String(cwd ?? "").trim();
	if (!rawCwd) return normalized;

	const remoteMatch = REMOTE_SSH_URI_RE.exec(rawCwd);
	if (remoteMatch) {
		const remoteRoot = remoteMatch[4].replace(/\/+$/, "") || "/";
		const cleanRel = normalized.replace(/^\.\/+/, "");
		if (!cleanRel || cleanRel === ".") return remoteRoot;
		return remoteRoot === "/" ? `/${cleanRel}` : `${remoteRoot}/${cleanRel}`;
	}

	const root = rawCwd.replace(/\\/g, "/").replace(/\/+$/, "");
	const cleanRel = normalized.replace(/^\.\/+/, "");
	if (!root) return cleanRel;
	if (!cleanRel || cleanRel === ".") return root;
	return `${root}/${cleanRel}`;
}

const DEFAULT_WRAP_EXTS = new Set(["md", "markdown", "mdx", "txt", "text", "log", "rst", "adoc"]);

/**
 * 判断文件预览是否默认开启自动换行：
 * 仅 md / txt 等纯文本及文档类文件默认开启，代码与配置文件默认关闭。
 */
export function shouldDefaultWrap(fileName: string): boolean {
	const base =
		String(fileName ?? "")
			.trim()
			.split(/[\\/]/)
			.pop() ?? "";
	const dotIdx = base.lastIndexOf(".");
	if (dotIdx <= 0 || dotIdx === base.length - 1) return false;
	const ext = base.slice(dotIdx + 1).toLowerCase();
	return DEFAULT_WRAP_EXTS.has(ext);
}
