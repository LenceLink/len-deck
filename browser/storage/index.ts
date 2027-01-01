import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { BrowserMode } from "../contracts.js";
import { readPageScripts, type PageScript } from "../runtime/scripts.js";
import { normalizeOrigin, normalizeTotpEntries, sortTotpEntries, type TotpEntry } from "../runtime/totp.js";
import { normalizePasskeys, type StoredPasskey } from "../runtime/passkeys.js";
import {
	DEFAULT_TRANSLATE_ENGINE,
	DEFAULT_TRANSLATE_TARGET,
	normalizeTranslateEngine,
	normalizeTranslateTarget,
	type TranslateEngine,
	type TranslateTarget,
} from "../runtime/translate-engines.js";
import { isWebUrl } from "../runtime/urls.js";

export interface Bookmark {
	name: string;
	type: "folder" | "link";
	url?: string;
	children?: Bookmark[];
	bg?: string;
	char?: string;
}
export interface HistoryEntry {
	url: string;
	title: string;
	visitedAt: number;
}
export interface PasswordEntry {
	id: string;
	name: string;
	url: string;
	username: string;
	password: string;
	createdAt: string;
}
export interface BrowserSettings {
	searchEngine: string;
	theme: string;
	newTabOpenMode: string;
	/** 网页翻译引擎：tencent（腾讯翻译，国内可直连）/ google（谷歌手页翻译）；下线的 edge 已在 normalize 里迁到默认 */
	translateEngine: TranslateEngine;
	/** 网页翻译目标语言（zh-CN 为默认），取自 `TRANSLATE_TARGETS` 白名单 */
	translateTarget: TranslateTarget;
	/** 页面语言与目标语言不同时，自动弹「要翻译吗？」胶囊（Edge 同款行为，可关） */
	translateAutoPrompt: boolean;
	/** 历史字段：悬浮圆钮已下线（工具全在外壳工具行），读写保留只为不让旧 settings.json 报错 */
	smartDock: boolean;
	customScrollbar: boolean;
	officeEnabled: boolean;
	shortcuts: Record<string, string>;
	/** 启动时使用的界面模式（agent / browser / split）；运行期切换不写回这里 */
	defaultMode: BrowserMode;
	splitRatio: number;
	agentUrl: string;
	aiControl: boolean;
	allowShot: boolean;
	allowEval: boolean;
	/** Agent 页面脚本注入总开关（脚本本身不做能力/体积/条数限制） */
	allowScripts: boolean;
	sitePermissions: Record<string, boolean>;
}
export interface SavedTabs {
	urls: string[];
	activeIndex: number;
}
export interface CredentialEncryption {
	isEncryptionAvailable(): boolean;
	encryptString(value: string): Buffer;
	decryptString(value: Buffer): string;
	getSelectedStorageBackend?(): string;
}
const DEFAULT_SETTINGS: BrowserSettings = {
	searchEngine: "bing",
	theme: "dark",
	newTabOpenMode: "current",
	translateEngine: DEFAULT_TRANSLATE_ENGINE,
	translateTarget: DEFAULT_TRANSLATE_TARGET,
	translateAutoPrompt: true,
	smartDock: true,
	customScrollbar: true,
	officeEnabled: true,
	shortcuts: {},
	defaultMode: "agent",
	splitRatio: 0.5,
	agentUrl: "",
	aiControl: true,
	allowShot: true,
	allowEval: false,
	allowScripts: true,
	sitePermissions: {},
};
const emptyBookmarks = (): Bookmark => ({ name: "全部收藏", type: "folder", children: [] });
const object = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);

function bookmarks(value: unknown, depth = 0): Bookmark {
	if (!object(value) || typeof value.name !== "string" || depth > 30) throw new Error("Invalid bookmark tree");
	if (value.type === "folder") {
		if (!Array.isArray(value.children)) throw new Error("Invalid bookmark folder");
		return { name: value.name, type: "folder", children: value.children.map((item) => bookmarks(item, depth + 1)) };
	}
	if (value.type !== "link" || typeof value.url !== "string" || !isWebUrl(value.url))
		throw new Error("Invalid bookmark URL");
	return {
		name: value.name,
		type: "link",
		url: value.url,
		...(typeof value.bg === "string" ? { bg: value.bg } : {}),
		...(typeof value.char === "string" ? { char: value.char } : {}),
	};
}
function settings(value: unknown, base = DEFAULT_SETTINGS): BrowserSettings {
	if (!object(value)) throw new Error("Invalid browser settings");
	const next = { ...base, shortcuts: { ...base.shortcuts }, sitePermissions: { ...base.sitePermissions } };
	for (const key of ["searchEngine", "theme", "newTabOpenMode"] as const)
		if (typeof value[key] === "string") next[key] = value[key];
	// 翻译：引擎与目标语言都只收白名单值（非法值退回默认、下线的 edge 迁到当前默认，不让设置文件决定行为）
	next.translateEngine = normalizeTranslateEngine(value.translateEngine ?? base.translateEngine);
	next.translateTarget = normalizeTranslateTarget(value.translateTarget ?? base.translateTarget);
	for (const key of [
		"smartDock",
		"customScrollbar",
		"officeEnabled",
		"aiControl",
		"allowShot",
		"allowEval",
		"allowScripts",
		"translateAutoPrompt",
	] as const)
		if (typeof value[key] === "boolean") next[key] = value[key];
	if (["browser", "agent", "split"].includes(String(value.defaultMode)))
		next.defaultMode = value.defaultMode as BrowserMode;
	// 旧版本把「上次使用的模式」存进 mode；迁移成启动默认模式，老用户升级后启动行为不变
	else if (["browser", "agent", "split"].includes(String(value.mode))) next.defaultMode = value.mode as BrowserMode;
	if (typeof value.splitRatio === "number" && Number.isFinite(value.splitRatio))
		next.splitRatio = Math.max(0.15, Math.min(0.85, value.splitRatio));
	if (typeof value.agentUrl === "string" && (!value.agentUrl || isWebUrl(value.agentUrl)))
		next.agentUrl = value.agentUrl;
	if (object(value.shortcuts))
		next.shortcuts = Object.fromEntries(
			Object.entries(value.shortcuts).filter(([, item]) => typeof item === "string"),
		) as Record<string, string>;
	if (object(value.sitePermissions))
		next.sitePermissions = Object.fromEntries(
			Object.entries(value.sitePermissions).filter(
				([key, item]) =>
					typeof item === "boolean" && key.length <= 2048 && !["__proto__", "constructor", "prototype"].includes(key),
			),
		) as Record<string, boolean>;
	return next;
}
function history(value: unknown): HistoryEntry[] {
	if (!Array.isArray(value)) throw new Error("Invalid browser history");
	return value
		.filter(object)
		.filter((item) => typeof item.url === "string" && isWebUrl(item.url))
		.map((item) => {
			const timestamp = item.visitedAt ?? item.timestamp ?? item.time;
			const visitedAt =
				typeof timestamp === "number" ? timestamp : typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
			return { url: item.url as string, title: typeof item.title === "string" ? item.title : "", visitedAt };
		})
		.filter((item) => Number.isFinite(item.visitedAt))
		.slice(0, 5000);
}

/** 单文件 JSON 读取缓存：文件指纹（mtime/大小/inode）变化即失效，写入时主动失效 */
interface JsonCacheEntry {
	signature: string;
	value: unknown;
}

export class BrowserStorage {
	constructor(
		readonly dataDir: string,
		private readonly encryption: CredentialEncryption,
	) {
		fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
	}
	private filename(name: string): string {
		return path.join(this.dataDir, `${name}.json`);
	}
	/**
	 * 高频读的 JSON 文件（设置 / 密码 / 权限等）按文件指纹缓存解析结果：
	 * 每次只付一次 `statSync`，文件没变就不再重复读盘 + 反序列化。
	 */
	private readonly jsonCache = new Map<string, JsonCacheEntry>();
	/** 历史记录单文件/追加日志双态缓存（B-03）：避免每次导航全量重写 5000 条 history.json */
	private historyCache: {
		entries: HistoryEntry[];
		jsonSig: string | null;
		journalSig: string | null;
		journalLines: number;
	} | null = null;
	private historyJournalPath(): string {
		return path.join(this.dataDir, "history.jsonl");
	}
	private fileSignatureAt(filePath: string): string | null {
		try {
			const stat = fs.statSync(filePath, { bigint: true });
			return `${stat.mtimeNs}:${stat.size}:${stat.ino}`;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
	}
	/** 文件指纹（mtimeNs + size + ino）；文件不存在返回 null */
	private fileSignature(name: string): string | null {
		return this.fileSignatureAt(this.filename(name));
	}
	private read(name: string): unknown {
		const signature = this.fileSignature(name);
		if (signature === null) {
			this.jsonCache.delete(name);
			return undefined;
		}
		const cached = this.jsonCache.get(name);
		// 缓存的是「已解析的原始 JSON」：调用方只读不改，派生结构由各自 normalize 函数新建
		if (cached && cached.signature === signature) return cached.value;
		try {
			const value: unknown = JSON.parse(fs.readFileSync(this.filename(name), "utf8"));
			this.jsonCache.set(name, { signature, value });
			return value;
		} catch (error) {
			this.jsonCache.delete(name);
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	}
	private write(name: string, value: unknown): void {
		const temp = `${this.filename(name)}.${randomUUID()}.tmp`;
		try {
			fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
			fs.renameSync(temp, this.filename(name));
			// 写入后立即失效：下一次 read 重新读盘，不会命中旧指纹下的旧值
			this.jsonCache.delete(name);
		} finally {
			fs.rmSync(temp, { force: true });
		}
	}
	listBookmarks(): Bookmark {
		const value = this.read("bookmarks");
		return value === undefined ? emptyBookmarks() : bookmarks(value);
	}
	saveBookmarks(value: unknown): boolean {
		this.write("bookmarks", bookmarks(value));
		return true;
	}
	listScripts(): PageScript[] {
		const value = this.read("scripts");
		return value === undefined ? [] : readPageScripts(value);
	}
	saveScripts(value: unknown): PageScript[] {
		const scripts = readPageScripts(value);
		this.write("scripts", scripts);
		return scripts;
	}
	private loadHistoryState(): {
		entries: HistoryEntry[];
		jsonSig: string | null;
		journalSig: string | null;
		journalLines: number;
	} {
		const jsonSig = this.fileSignature("history");
		const journalPath = this.historyJournalPath();
		const journalSig = this.fileSignatureAt(journalPath);
		if (this.historyCache && this.historyCache.jsonSig === jsonSig && this.historyCache.journalSig === journalSig) {
			return this.historyCache;
		}
		const baseValue = this.read("history");
		const baseEntries = baseValue === undefined ? [] : history(baseValue);
		// 记录基础快照中已存在的 (url, visitedAt, title)，防止压实写完 history.json 后删除 journal 前崩溃导致重复回放
		const seenBase = new Set<string>(baseEntries.map((item) => `${item.url}\0${item.visitedAt}\0${item.title}`));
		let journalLines = 0;
		const merged = baseEntries.slice();
		if (journalSig !== null) {
			try {
				const raw = fs.readFileSync(journalPath, "utf8");
				for (const line of raw.split("\n")) {
					const trimmed = line.trim();
					if (!trimmed) continue;
					journalLines += 1;
					let parsed: unknown;
					try {
						parsed = JSON.parse(trimmed);
					} catch {
						continue;
					}
					if (!object(parsed) || typeof parsed.url !== "string" || !isWebUrl(parsed.url)) continue;
					const visitedAt =
						typeof parsed.visitedAt === "number" && Number.isFinite(parsed.visitedAt) ? parsed.visitedAt : NaN;
					if (!Number.isFinite(visitedAt)) continue;
					const title = typeof parsed.title === "string" ? parsed.title : "";
					if (seenBase.has(`${parsed.url}\0${visitedAt}\0${title}`)) continue;
					if (merged[0]?.url === parsed.url) merged.shift();
					merged.unshift({ url: parsed.url, title, visitedAt });
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		const entries = merged.slice(0, 5000);
		this.historyCache = { entries, jsonSig, journalSig, journalLines };
		return this.historyCache;
	}
	/** 将 history.jsonl 与 history.json 压实合并为最多 5000 条并清理 journal（B-03）。 */
	compactHistory(): void {
		const state = this.loadHistoryState();
		const compacted = state.entries.slice(0, 5000);
		this.write("history", compacted);
		fs.rmSync(this.historyJournalPath(), { force: true });
		this.historyCache = {
			entries: compacted,
			jsonSig: this.fileSignature("history"),
			journalSig: null,
			journalLines: 0,
		};
	}
	listHistory(): HistoryEntry[] {
		return this.loadHistoryState().entries.slice();
	}
	addHistory(url: string, title: string, compactThreshold = 6000): void {
		if (!isWebUrl(url)) return;
		const state = this.loadHistoryState();
		const entry: HistoryEntry = { url, title, visitedAt: Date.now() };
		// 仅追加单行到 history.jsonl，避免每次导航全量重写 5000 条 history.json（B-03）
		const journalPath = this.historyJournalPath();
		fs.appendFileSync(journalPath, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
		if (state.entries[0]?.url === url) state.entries.shift();
		state.entries.unshift(entry);
		if (state.entries.length > 5000) state.entries.length = 5000;
		state.journalLines += 1;
		state.journalSig = this.fileSignatureAt(journalPath);
		if (state.journalLines >= compactThreshold) {
			this.compactHistory();
		}
	}
	getSettings(): BrowserSettings {
		return settings(this.read("settings") ?? {});
	}
	saveSettings(value: unknown): boolean {
		this.write("settings", settings(value, this.getSettings()));
		return true;
	}
	loadTabs(): SavedTabs | undefined {
		const value = this.read("tabs");
		if (!object(value) || !Array.isArray(value.urls)) return undefined;
		return {
			urls: value.urls.filter((url): url is string => typeof url === "string").slice(0, 100),
			activeIndex: Number.isInteger(value.activeIndex) ? (value.activeIndex as number) : 0,
		};
	}
	saveTabs(value: SavedTabs): void {
		this.write("tabs", value);
	}
	isEncryptionAvailable(): boolean {
		return this.encryption.isEncryptionAvailable() && this.encryption.getSelectedStorageBackend?.() !== "basic_text";
	}
	private requireEncryption(): void {
		if (!this.isEncryptionAvailable()) throw new Error("OS credential encryption is unavailable");
	}
	private decodePasswords(value: unknown): PasswordEntry[] {
		if (!Array.isArray(value)) throw new Error("Invalid password data");
		this.requireEncryption();
		return value.map((item) => {
			if (!object(item) || typeof item.password !== "string" || typeof item.url !== "string" || !isWebUrl(item.url))
				throw new Error("Invalid password entry");
			return {
				id: typeof item.id === "string" ? item.id : randomUUID(),
				name: typeof item.name === "string" ? item.name : "",
				url: item.url,
				username: typeof item.username === "string" ? item.username : "",
				createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
				password: item.password.startsWith("enc:")
					? this.encryption.decryptString(Buffer.from(item.password.slice(4), "base64"))
					: item.password,
			};
		});
	}
	listPasswords(): PasswordEntry[] {
		const value = this.read("passwords");
		if (value === undefined) return [];
		const decoded = this.decodePasswords(value);
		if ((value as PasswordEntry[]).some((item) => !item.password.startsWith("enc:"))) this.savePasswords(decoded);
		return decoded;
	}
	savePasswords(value: unknown): boolean {
		this.requireEncryption();
		if (!Array.isArray(value)) throw new Error("Invalid password data");
		const encoded = value.map((item) => {
			if (!object(item) || typeof item.password !== "string" || typeof item.url !== "string" || !isWebUrl(item.url))
				throw new Error("Invalid password entry");
			return {
				id: typeof item.id === "string" ? item.id : randomUUID(),
				name: typeof item.name === "string" ? item.name : "",
				url: item.url,
				username: typeof item.username === "string" ? item.username : "",
				createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date().toISOString(),
				password: `enc:${this.encryption.encryptString(item.password).toString("base64")}`,
			};
		});
		this.write("passwords", encoded);
		return true;
	}
	/** TOTP 保管库：与密码同一条加密口径（safeStorage，`enc:` 前缀），不可用则拒绝保存。 */
	private decodeTotp(value: unknown): TotpEntry[] {
		if (!Array.isArray(value)) throw new Error("Invalid TOTP data");
		this.requireEncryption();
		return normalizeTotpEntries(
			value.map((item) => {
				if (!object(item) || typeof item.secret !== "string") throw new Error("Invalid TOTP entry");
				return {
					...item,
					secret: item.secret.startsWith("enc:")
						? this.encryption.decryptString(Buffer.from(item.secret.slice(4), "base64"))
						: item.secret,
				};
			}),
		);
	}
	/** 仅提取已保存 TOTP 条目的 origin 集合，校验加密可用性但不触发 safeStorage 解密（用于工具栏圆点高频匹配） */
	listTotpOrigins(): string[] {
		const value = this.read("totp");
		if (value === undefined) return [];
		if (!Array.isArray(value)) throw new Error("Invalid TOTP data");
		this.requireEncryption();
		const origins = new Set<string>();
		for (const item of value) {
			if (!object(item) || typeof item.secret !== "string") continue;
			const origin = normalizeOrigin(item.origin);
			if (origin) origins.add(origin);
		}
		return [...origins];
	}
	listTotp(): TotpEntry[] {
		const value = this.read("totp");
		if (value === undefined) return [];
		const decoded = this.decodeTotp(value);
		if (
			(value as { secret?: unknown }[]).some(
				(item) => typeof item?.secret === "string" && !item.secret.startsWith("enc:"),
			)
		)
			this.saveTotp(decoded);
		return decoded;
	}
	saveTotp(value: unknown): TotpEntry[] {
		this.requireEncryption();
		const entries = sortTotpEntries(normalizeTotpEntries(value));
		this.write(
			"totp",
			entries.map((entry) => ({
				...entry,
				secret: `enc:${this.encryption.encryptString(entry.secret).toString("base64")}`,
			})),
		);
		return entries;
	}
	/**
	 * Passkey 保管库：同一条 safeStorage 口径，但只加密 `privateKey`。
	 *
	 * 其余字段（rpId / 账号名 / 凭据 id）不是秘密，留着明文才能在锁定时也能列出条目；
	 * 真正的凭据材料只有 `privateKey` 一份，它还是能登录网站的唯一东西。
	 */
	listPasskeys(): StoredPasskey[] {
		const value = this.read("passkeys");
		if (value === undefined) return [];
		this.requireEncryption();
		const decoded = normalizePasskeys(
			(Array.isArray(value) ? value : []).map((item) => {
				if (!item || typeof item !== "object") return item;
				const entry = item as Record<string, unknown>;
				const privateKey = typeof entry.privateKey === "string" ? entry.privateKey : "";
				return {
					...entry,
					privateKey: privateKey.startsWith("enc:")
						? this.encryption.decryptString(Buffer.from(privateKey.slice(4), "base64"))
						: privateKey,
				};
			}),
		);
		if (
			(value as { privateKey?: unknown }[]).some(
				(item) => typeof item?.privateKey === "string" && !item.privateKey.startsWith("enc:"),
			)
		)
			this.savePasskeys(decoded);
		return decoded;
	}
	savePasskeys(value: unknown): StoredPasskey[] {
		this.requireEncryption();
		const entries = normalizePasskeys(value);
		this.write(
			"passkeys",
			entries.map((entry) => ({
				...entry,
				privateKey: `enc:${this.encryption.encryptString(entry.privateKey).toString("base64")}`,
			})),
		);
		return entries;
	}
	importLegacyData(sourceDir: string): { imported: string[]; skipped: string[]; errors: string[] } {
		const result = { imported: [] as string[], skipped: [] as string[], errors: [] as string[] };
		for (const name of ["bookmarks", "settings", "history", "passwords"]) {
			const source = path.join(sourceDir, `${name}.json`);
			if (fs.existsSync(this.filename(name)) || !fs.existsSync(source)) {
				result.skipped.push(name);
				continue;
			}
			try {
				const value: unknown = JSON.parse(fs.readFileSync(source, "utf8"));
				if (name === "bookmarks") this.saveBookmarks(value);
				else if (name === "settings") this.saveSettings(value);
				else if (name === "history") {
					this.write(name, history(value));
					fs.rmSync(this.historyJournalPath(), { force: true });
					this.historyCache = null;
				} else this.savePasswords(this.decodePasswords(value));
				result.imported.push(name);
			} catch {
				result.errors.push(name);
			}
		}
		return result;
	}
}
