import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export interface ThemeInfo {
	id: string;
	name: string;
	builtin: boolean;
	nameEn?: string;
	group?: "classic" | "builtin";
	scheme?: "dark" | "light";
}

const ID_RE = /^[A-Za-z0-9_-]+$/;

const THEME_NAME_RE = /\/\*\s*theme-name:\s*(.+?)\s*\*\//;
const THEME_NAME_EN_RE = /\/\*\s*theme-name-en:\s*(.+?)\s*\*\//;
const THEME_GROUP_RE = /\/\*\s*theme-group:\s*(.+?)\s*\*\//;
const THEME_SCHEME_RE = /color-scheme:\s*(dark|light)/i;

function readScheme(path: string): "dark" | "light" | undefined {
	try {
		const head = readFileSync(path, "utf8").slice(0, 800);
		const m = head.match(THEME_SCHEME_RE);
		if (m && (m[1] === "dark" || m[1] === "light")) return m[1];
	} catch {}
	return undefined;
}

function readDisplayName(path: string, fallback: string): string {
	try {
		const head = readFileSync(path, "utf8").slice(0, 400);
		return head.match(THEME_NAME_RE)?.[1]?.trim() || fallback;
	} catch {
		return fallback;
	}
}

function readDisplayNameEn(path: string): string | undefined {
	try {
		const head = readFileSync(path, "utf8").slice(0, 400);
		return head.match(THEME_NAME_EN_RE)?.[1]?.trim() || undefined;
	} catch {
		return undefined;
	}
}

function readGroup(path: string): "classic" | "builtin" {
	try {
		const head = readFileSync(path, "utf8").slice(0, 400);
		const g = head.match(THEME_GROUP_RE)?.[1]?.trim();
		if (g === "classic") return "classic";
	} catch {}
	return "builtin";
}

export function listThemes(builtinDir: string, userDir: string): ThemeInfo[] {
	const scan = (dir: string, builtin: boolean): ThemeInfo[] => {
		if (!existsSync(dir)) return [];
		return readdirSync(dir)
			.filter((f) => f.endsWith(".css"))
			.filter((f) => ID_RE.test(f.slice(0, -4)))
			.sort()
			.map((f) => {
				const path = join(dir, f);
				const id = f.slice(0, -4);
				const name = readDisplayName(path, id);
				const nameEn = readDisplayNameEn(path);
				const group = readGroup(path);
				return {
					id,
					name,
					builtin,
					group,
					scheme: readScheme(path),
					...(nameEn ? { nameEn } : {}),
				};
			});
	};
	const builtin = scan(builtinDir, true);
	const user = scan(userDir, false);
	const seen = new Set<string>();
	return [...builtin, ...user]
		.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)))
		.sort((a, b) => {
			// 默认主题「白色」在列表与现代经典分组中始终置顶
			if (a.id === "white" && b.id !== "white") return -1;
			if (b.id === "white" && a.id !== "white") return 1;
			return a.name.localeCompare(b.name);
		});
}

export function resolveThemeFile(builtinDir: string, userDir: string, id: string): string | null {
	if (!ID_RE.test(id)) return null;
	const userPath = join(userDir, `${id}.css`);
	if (existsSync(userPath) && statSync(userPath).isFile()) return userPath;
	const builtinPath = join(builtinDir, `${id}.css`);
	if (existsSync(builtinPath) && statSync(builtinPath).isFile()) {
		return builtinPath;
	}
	return null;
}

interface CachedThemeCss {
	deps: string[];
	mtimeKey: string;
	css: string;
}

const themeCssCache = new Map<string, CachedThemeCss>();

export function clearThemeCssCache(): void {
	themeCssCache.clear();
}

async function computeThemeMtimeKey(files: readonly string[]): Promise<string | null> {
	if (files.length === 0) return null;
	const parts: string[] = [];
	for (const filePath of files) {
		try {
			const st = await stat(filePath);
			if (!st.isFile()) {
				parts.push(`${filePath}:missing`);
				continue;
			}
			parts.push(`${filePath}:${st.mtimeMs}:${st.size}`);
		} catch {
			parts.push(`${filePath}:missing`);
		}
	}
	return parts.join("|");
}

async function inlineThemeImportsAsync(
	filePath: string,
	visited: Set<string>,
	deps: string[],
	depth: number,
): Promise<string> {
	if (depth > 3 || visited.has(filePath)) return "";
	visited.add(filePath);
	deps.push(filePath);
	try {
		const st = await stat(filePath);
		if (!st.isFile()) return "";
	} catch {
		return "";
	}
	const content = await readFile(filePath, "utf8");
	const dir = dirname(filePath);
	const importRe = /@import\s+["'](\.[^"']+\.css)["'];?\r?\n?/g;
	let result = "";
	let lastIndex = 0;
	for (const match of content.matchAll(importRe)) {
		const idx = match.index ?? 0;
		result += content.slice(lastIndex, idx);
		lastIndex = idx + match[0].length;
		const relPath = match[1];
		const targetPath = resolve(dir, relPath);
		const inlined = await inlineThemeImportsAsync(targetPath, visited, deps, depth + 1);
		if (inlined) result += `${inlined}\n`;
	}
	result += content.slice(lastIndex);
	return result;
}

/** 异步读取并内联主题 CSS，按主文件与全部递归 @import 依赖的 mtime+size 组合键缓存。 */
export async function readThemeCssAsync(filePath: string): Promise<string> {
	const cached = themeCssCache.get(filePath);
	if (cached) {
		const currentKey = await computeThemeMtimeKey(cached.deps);
		if (currentKey !== null && currentKey === cached.mtimeKey) {
			return cached.css;
		}
	}
	const deps: string[] = [];
	const raw = await inlineThemeImportsAsync(filePath, new Set<string>(), deps, 0);
	const css = raw.trim() ? `@layer theme {\n${raw.trimEnd()}\n}\n` : raw;
	const mtimeKey = raw.trim() ? await computeThemeMtimeKey(deps) : null;
	if (mtimeKey !== null) {
		themeCssCache.set(filePath, { deps, mtimeKey, css });
	} else {
		themeCssCache.delete(filePath);
	}
	return css;
}

export function readThemeCss(filePath: string, visited = new Set<string>(), depth = 0): string {
	const css = inlineThemeImports(filePath, visited, depth);
	if (depth > 0 || !css.trim()) return css;
	return `@layer theme {\n${css.trimEnd()}\n}\n`;
}

function inlineThemeImports(filePath: string, visited: Set<string>, depth: number): string {
	if (depth > 3 || visited.has(filePath)) return "";
	visited.add(filePath);
	if (!existsSync(filePath) || !statSync(filePath).isFile()) return "";
	const content = readFileSync(filePath, "utf8");
	const dir = dirname(filePath);

	return content.replace(/@import\s+["'](\.[^"']+\.css)["'];?\r?\n?/g, (_match, relPath) => {
		const targetPath = resolve(dir, relPath);
		if (!existsSync(targetPath) || !statSync(targetPath).isFile()) return "";
		return inlineThemeImports(targetPath, visited, depth + 1) + "\n";
	});
}
