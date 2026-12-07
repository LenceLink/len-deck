/**
 * 会话身份键单源（服务端共享域，纯函数、零副作用）。
 *
 * 同一条会话在服务端有三副面孔：对话 id（`c1`）、引擎会话 id（UUID / `uconv-*`）、
 * 会话转录文件路径（Linux `/a/b.jsonl`、Windows `E:\a\b.jsonl` / UNC）。按会话查找时
 * 三副面孔都会出现，所以**先判形态、再归一化**：UUID 之类的非路径键若被 `path.resolve`
 * 拼上工作目录，会变成永远匹配不上的假绝对路径（还会随进程 cwd 漂移）。
 *
 * 本模块只做字符串归一与集合匹配，不读文件系统、不碰任何运行态。
 */
import { resolve, win32 } from "node:path";

/** 会话身份实体：只取参与匹配的四个字段，任何子集都可用。 */
export interface SessionIdentityEntity {
	id?: string;
	sessionId?: string;
	sessionFile?: string;
	path?: string;
}

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
/** UNC：`\\server\share...`（反斜杠开头且第二段不是分隔符） */
const WINDOWS_UNC_RE = /^\\\\[^\\/]/;
/** `ssh://host/path` 一类远程地址：有路径形状，但没有本地绝对路径语义。 */
const URL_LIKE_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/**
 * 是否为路径形态（可安全交给 `path.resolve`）。
 * 覆盖 Unix 绝对路径、Windows 盘符/UNC、含 `/` 或 `\` 的相对路径与 `ssh://` 远程地址；
 * UUID / `uconv-*` / `cN` 这类纯 sessionId 一律返回 false。
 */
export function isPathLikeSessionKey(raw: string): boolean {
	const value = raw.trim();
	if (!value) return false;
	if (WINDOWS_DRIVE_RE.test(value) || WINDOWS_UNC_RE.test(value)) return true;
	if (value.startsWith("/") || value.startsWith("\\")) return true;
	if (URL_LIKE_RE.test(value)) return true;
	return value.includes("/") || value.includes("\\");
}

/** Windows 盘符/UNC 路径按 win32 语义归一（消 `.`/`..`、补分隔符），再统一成小写正斜杠。 */
function normalizeWindowsPathKey(value: string): string {
	return win32.resolve(value).replace(/\\/g, "/").toLowerCase();
}

/**
 * 跨平台归一化会话键：
 * - 路径形态：trim → resolve →（Windows 语义下）小写化；
 * - 非路径形态（UUID / `uconv-*` / `cN`）：只 trim，**绝不拼工作目录**；
 * - `ssh://` 等远程地址：原样保留（远端路径大小写敏感，也不能本地 resolve）。
 */
export function normalizeSessionKey(raw: string): string {
	const value = raw.trim();
	if (!value) return "";
	if (!isPathLikeSessionKey(value)) return value;
	if (URL_LIKE_RE.test(value)) return value;
	const key =
		WINDOWS_DRIVE_RE.test(value) || WINDOWS_UNC_RE.test(value) ? normalizeWindowsPathKey(value) : resolve(value);
	// 盘符/UNC 已在上面统一小写；其余路径仅在 Windows 宿主上按大小写不敏感处理
	return process.platform === "win32" ? key.toLowerCase() : key;
}

/**
 * 生成查找键集合：保留原始值与小写值，路径形态额外加入归一化值及其小写版。
 * 两侧都用本函数展开后再求交集，即可同时命中「原样 id」与「不同写法的同一路径」。
 */
export function expandSessionKeys(keys: Iterable<string | undefined | null>): Set<string> {
	const out = new Set<string>();
	for (const raw of keys) {
		const value = raw?.trim();
		if (!value) continue;
		out.add(value);
		out.add(value.toLowerCase());
		if (!isPathLikeSessionKey(value)) continue;
		const norm = normalizeSessionKey(value);
		if (!norm) continue;
		out.add(norm);
		out.add(norm.toLowerCase());
	}
	return out;
}

/** 去重提取实体全部非空键（保留原样写法，不做归一化）。 */
export function collectSessionEntityKeys(entity: SessionIdentityEntity): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of [entity.id, entity.sessionId, entity.sessionFile, entity.path]) {
		const value = raw?.trim();
		if (!value || seen.has(value)) continue;
		seen.add(value);
		out.push(value);
	}
	return out;
}

/** 实体是否命中查找键集合（实体侧同样展开，路径与 id 一视同仁）。 */
export function sessionEntityMatchesLookup(entity: SessionIdentityEntity, lookup: ReadonlySet<string>): boolean {
	if (lookup.size === 0) return false;
	for (const key of expandSessionKeys(collectSessionEntityKeys(entity))) {
		if (lookup.has(key)) return true;
	}
	return false;
}

/** 两个会话身份实体是否指向同一会话（任一侧没有任何键时返回 false）。 */
export function sessionEntitiesMatch(a: SessionIdentityEntity, b: SessionIdentityEntity): boolean {
	const lookup = expandSessionKeys(collectSessionEntityKeys(a));
	if (lookup.size === 0) return false;
	return sessionEntityMatchesLookup(b, lookup);
}
