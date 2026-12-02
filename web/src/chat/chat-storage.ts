import { withToken } from "../auth-token";
import { appWsUrl } from "../base-url";
import { randomUuid } from "../uuid";
import type { ProjectSummary, SessionSummary } from "../types";

const CLIENT_ID_KEY = "pi-web-client-id";
const LAST_CLIENT_ID_KEY = "pi-web-last-client-id";
const WINDOW_NAME_PREFIX = "pi-web-client-id:";
const WINDOW_NAME_PI_CID = "__PI_CID__:";

const UNKNOWN_SERVER_LOG_INTERVAL_MS = 60_000;
const unknownServerCounts = new Map<string, number>();
const unknownServerLastLogged = new Map<string, number>();

/**
 * 未处理的服务端消息类型（拼错字段 / 对端新增类型）：每个类型最多每 60s 一条 debug，
 * 不静默丢弃，也不刷屏（issue #980）。
 */
export function logUnknownServerMessage(type: string, now: number = Date.now()): void {
	const count = (unknownServerCounts.get(type) ?? 0) + 1;
	unknownServerCounts.set(type, count);
	const last = unknownServerLastLogged.get(type) ?? Number.NEGATIVE_INFINITY;
	if (now - last < UNKNOWN_SERVER_LOG_INTERVAL_MS) return;
	unknownServerLastLogged.set(type, now);
	console.debug(`[ws] 未处理的服务端消息类型「${type}」（累计 ${count} 条）`);
}

let cachedClientId: string | null = null;
// 新标签页/新会话若 sessionStorage 与 window.name 均无 clientId，尝试携带上次的 clientId 以便服务端恢复
let resumeClientId: string | null = null;

function readStoredClientId(): string | null {
	try {
		if (typeof window !== "undefined" && typeof window.name === "string" && window.name) {
			const name = window.name;
			if (name.startsWith(WINDOW_NAME_PREFIX)) {
				const id = name.slice(WINDOW_NAME_PREFIX.length).trim();
				if (id) return id;
			}
			const idx = name.indexOf(WINDOW_NAME_PI_CID);
			if (idx !== -1) {
				const id = name.slice(idx + WINDOW_NAME_PI_CID.length).trim();
				if (id) return id;
			}
		}
	} catch {}

	try {
		if (typeof sessionStorage !== "undefined") {
			const id = sessionStorage.getItem(CLIENT_ID_KEY);
			if (id) return id;
		}
	} catch {}

	return null;
}

function persistClientId(id: string): void {
	try {
		if (typeof window !== "undefined") {
			const current = typeof window.name === "string" ? window.name : "";
			if (!current || current.startsWith(WINDOW_NAME_PREFIX)) {
				window.name = `${WINDOW_NAME_PREFIX}${id}`;
			} else {
				const idx = current.indexOf(WINDOW_NAME_PI_CID);
				const base = idx !== -1 ? current.slice(0, idx) : current;
				window.name = `${base}${WINDOW_NAME_PI_CID}${id}`;
			}
		}
	} catch {}

	try {
		if (typeof sessionStorage !== "undefined") {
			sessionStorage.setItem(CLIENT_ID_KEY, id);
		}
	} catch {}

	try {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(LAST_CLIENT_ID_KEY, id);
		}
	} catch {}
}

export function getResumeClientId(): string | null {
	return resumeClientId;
}

export function clearResumeClientId(): void {
	resumeClientId = null;
}

/** 采纳服务端 ready 返回的 clientId，写回 sessionStorage 与 localStorage 并清空一次性 resumeClientId */
export function adoptClientId(id: unknown): void {
	if (typeof id === "string" && id) {
		cachedClientId = id;
		persistClientId(id);
	}
	resumeClientId = null;
}

export function getClientId(): string {
	if (cachedClientId) return cachedClientId;
	let id = readStoredClientId();
	if (!id) {
		try {
			if (typeof localStorage !== "undefined") {
				resumeClientId = localStorage.getItem(LAST_CLIENT_ID_KEY) || null;
			}
		} catch {}
		id = randomUuid();
	}
	persistClientId(id);
	cachedClientId = id;
	return id;
}

export function _resetClientIdCacheForTest(): void {
	cachedClientId = null;
	resumeClientId = null;
}

const LAST_CWD_KEY = "pi-web-last-cwd";

export function readLastCwd(): string | null {
	try {
		return localStorage.getItem(LAST_CWD_KEY);
	} catch {
		return null;
	}
}

export function writeLastCwd(cwd: string): void {
	try {
		localStorage.setItem(LAST_CWD_KEY, cwd);
	} catch {}
}

export function clearLastCwdIfMatches(path: string): void {
	try {
		const current = localStorage.getItem(LAST_CWD_KEY);
		if (!current) return;
		const norm = (s: string) =>
			s
				.trim()
				.replace(/[\\/]+$/, "")
				.toLowerCase();
		if (current === path || norm(current) === norm(path)) {
			localStorage.removeItem(LAST_CWD_KEY);
		}
	} catch {}
}

const RECENT_PROJECTS_KEY = "pi-web-recent-projects";

export function readCachedProjects(): ProjectSummary[] {
	try {
		const raw = localStorage.getItem(RECENT_PROJECTS_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

export function writeCachedProjects(projects: ProjectSummary[]): void {
	try {
		localStorage.setItem(RECENT_PROJECTS_KEY, JSON.stringify(projects.slice(0, 20)));
	} catch {}
}

export function clearCachedProject(path: string): void {
	try {
		const current = readCachedProjects();
		const norm = (s: string) =>
			s
				.trim()
				.replace(/[\\/]+$/, "")
				.toLowerCase();
		const target = norm(path);
		const filtered = current.filter((p) => norm(p.path) !== target);
		writeCachedProjects(filtered);
	} catch {}
}

export const normalizeSessionPathKey = (p?: string | null): string => {
	if (!p) return "";
	return p.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
};

const RECENT_SESSIONS_PREFIX = "pi-web-recent-sessions:";

export function sessionsStorageKey(cwd?: string | null, _engine?: string): string {
	const eng = "all";
	if (!cwd) return `pi-web-recent-sessions:${eng}:default`;
	return `${RECENT_SESSIONS_PREFIX}${eng}:${normalizeSessionPathKey(cwd)}`;
}

export function readCachedSessions(cwd?: string | null, engine?: string): SessionSummary[] {
	try {
		const targetCwd = cwd ?? readLastCwd();
		const primaryKey = sessionsStorageKey(targetCwd, engine);
		const raw = localStorage.getItem(primaryKey);
		if (raw) {
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) {
				// 明确指定引擎时，空数组也代表该引擎当前目录无历史会话，禁止跨引擎兜底导致切换闪现
				if (engine && engine !== "default") return parsed;
				if (parsed.length > 0) return parsed;
			}
		}

		// 仅在未指定引擎或使用默认占位引擎时，才兼容历史缓存键回退；明确引擎严禁借用其他引擎会话
		if (targetCwd && (!engine || engine === "default")) {
			for (const fallbackEng of ["pi", "default"]) {
				if (fallbackEng === (engine ?? "pi")) continue;
				const fbKey = sessionsStorageKey(targetCwd, fallbackEng);
				const fbRaw = localStorage.getItem(fbKey);
				if (fbRaw) {
					const parsed = JSON.parse(fbRaw);
					if (Array.isArray(parsed) && parsed.length > 0) return parsed;
				}
			}

			const normCwd = normalizeSessionPathKey(targetCwd);
			const suffix = `:${normCwd}`;
			for (let i = 0; i < localStorage.length; i++) {
				const k = localStorage.key(i);
				if (k && k.startsWith(RECENT_SESSIONS_PREFIX) && k.endsWith(suffix)) {
					const anyRaw = localStorage.getItem(k);
					if (anyRaw) {
						const parsed = JSON.parse(anyRaw);
						if (Array.isArray(parsed) && parsed.length > 0) return parsed;
					}
				}
			}
		}

		return [];
	} catch {
		return [];
	}
}

interface ProjectMatcher {
	normP: string;
	sdkSlug1: string;
	sdkSlugRoot: string;
	sdkSlug2: string;
}

const projectMatcherCache = new Map<string, ProjectMatcher>();
function projectMatcher(projectPath: string): ProjectMatcher {
	let m = projectMatcherCache.get(projectPath);
	if (m) return m;
	const normP = projectPath.toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
	const cleanP = normP.replace(/^\/+/, "");
	const sdkSlug1 = `--${cleanP.replace(/[/:]/g, "-")}--`;
	const sdkSlugRoot = cleanP.endsWith(":") ? `--${cleanP.replace(/[/:]/g, "-")}----` : "";
	const sdkSlug2 = `--${cleanP.replace(/[^a-zA-Z0-9]/g, "-")}--`;
	m = { normP, sdkSlug1, sdkSlugRoot, sdkSlug2 };
	if (projectMatcherCache.size >= 256) projectMatcherCache.clear();
	projectMatcherCache.set(projectPath, m);
	return m;
}

export function isSessionMatchingProject(
	sessionOrPath?: SessionSummary | string | null,
	projectPath?: string | null,
): boolean {
	if (!sessionOrPath || !projectPath) return true;

	if (typeof sessionOrPath === "object" && sessionOrPath.cwd) {
		return normalizeSessionPathKey(sessionOrPath.cwd) === normalizeSessionPathKey(projectPath);
	}

	const sessionPath = typeof sessionOrPath === "object" ? sessionOrPath.path : sessionOrPath;
	if (!sessionPath) return true;
	if (sessionPath.startsWith("conv:") || sessionPath.startsWith("virtual:")) return true;

	const normS = sessionPath.toLowerCase().replace(/\\/g, "/");
	const { sdkSlug1, sdkSlugRoot, sdkSlug2 } = projectMatcher(projectPath);

	if (!normS.includes("/")) return true;

	// The per-project slug dir is authoritative. Check it before the path-prefix rule: the agent's
	// sessions dir usually lives under the home directory, so a project opened at `~` would otherwise
	// claim every project's transcripts.
	const segments = normS.split("/").filter(Boolean);
	const dirSegments = segments.slice(0, -1);
	const sessionSlugSeg = dirSegments.find((seg) => seg.startsWith("--") && seg.endsWith("--"));

	if (sessionSlugSeg) {
		return (
			sessionSlugSeg === sdkSlug1 ||
			(Boolean(sdkSlugRoot) && sessionSlugSeg === sdkSlugRoot) ||
			sessionSlugSeg === sdkSlug2
		);
	}

	// No slug dir (custom session dir): there is no reliable owner signal in the path; keep it.
	return true;
}

export function writeCachedSessions(cwd: string | undefined | null, sessions: SessionSummary[], engine?: string): void {
	try {
		const safeCwd = cwd ?? readLastCwd();
		const valid = safeCwd ? sessions.filter((s) => isSessionMatchingProject(s, safeCwd)) : sessions;
		const key = sessionsStorageKey(safeCwd, engine);
		localStorage.setItem(key, JSON.stringify(valid.slice(0, 50)));
	} catch {}
}

export function clearCachedSession(path: string, cwd?: string | null, engine?: string): void {
	try {
		const current = readCachedSessions(cwd, engine);
		const norm = (s: string) =>
			s
				.trim()
				.replace(/[\\/]+$/, "")
				.toLowerCase();
		const target = norm(path);
		const filtered = current.filter((s) => norm(s.path) !== target);
		writeCachedSessions(cwd, filtered, engine);
	} catch {}
}

export function wsUrl(): string {
	return withToken(appWsUrl());
}

