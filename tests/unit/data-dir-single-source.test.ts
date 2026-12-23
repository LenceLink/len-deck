/**
 * 数据目录单源守卫（事实源 `server/data-dir.ts`）。
 *
 * 判据三条：
 *   1. 优先级固定：显式入参 > 进程级 `--data-dir` 覆盖（`setConfiguredDataDir`）> `PI_WEB_DATA_DIR` > `~/.len`；
 *      空白字符串一律视为「没给」，继续向下回退。
 *   2. 返回值统一 `resolve()` 归一化，调用方不必再 `resolve()` 一次。
 *   3. `server/**` 下除 `data-dir.ts`（唯一读环境变量的地方）与两个显式例外
 *      （`env-registry.ts` 只登记变量名、`plugin-installer.ts` 只透传给子进程 env）外，
 *      禁直读 `process.env.PI_WEB_DATA_DIR`，禁 `join(..., ".len")` 自拼默认数据目录——
 *      一旦各处自拼，`--data-dir` 覆盖就只对一部分子系统生效。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	DATA_DIR_NAME,
	getConfiguredDataDir,
	migrateLegacyDefaultDataDir,
	resolveDataDir,
	setConfiguredDataDir,
} from "../../server/data-dir.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const ORIGINAL_ENV = process.env.PI_WEB_DATA_DIR;

beforeEach(() => {
	setConfiguredDataDir(undefined);
	delete process.env.PI_WEB_DATA_DIR;
});

afterEach(() => {
	setConfiguredDataDir(undefined);
	if (ORIGINAL_ENV === undefined) delete process.env.PI_WEB_DATA_DIR;
	else process.env.PI_WEB_DATA_DIR = ORIGINAL_ENV;
});

describe("resolveDataDir 优先级", () => {
	it("默认落到 ~/.len", () => {
		expect(resolveDataDir()).toBe(resolve(join(homedir(), DATA_DIR_NAME)));
		expect(DATA_DIR_NAME).toBe(".len");
	});

	it("migrateLegacyDefaultDataDir 将旧 ~/.pi-web 迁移到 ~/.len（显式指定目录时不迁移）", () => {
		const home = mkdtempSync(join(tmpdir(), "data-dir-migrate-"));
		try {
			mkdirSync(join(home, ".pi-web"));
			writeFileSync(join(home, ".pi-web", "client-state.json"), "{}");
			expect(migrateLegacyDefaultDataDir(home)).toBe(true);
			expect(existsSync(join(home, ".len", "client-state.json"))).toBe(true);
			expect(existsSync(join(home, ".pi-web"))).toBe(false);
			// 目标已存在时不再迁移
			expect(migrateLegacyDefaultDataDir(home)).toBe(false);
			// 显式指定数据目录时不碰默认旧目录
			mkdirSync(join(home, ".pi-web"));
			process.env.PI_WEB_DATA_DIR = "/tmp/pi-web-env";
			expect(migrateLegacyDefaultDataDir(home)).toBe(false);
			expect(existsSync(join(home, ".pi-web"))).toBe(true);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("PI_WEB_DATA_DIR 覆盖默认值", () => {
		process.env.PI_WEB_DATA_DIR = "/tmp/pi-web-env";
		expect(resolveDataDir()).toBe(resolve("/tmp/pi-web-env"));
	});

	it("进程级 --data-dir 覆盖环境变量", () => {
		process.env.PI_WEB_DATA_DIR = "/tmp/pi-web-env";
		setConfiguredDataDir("/tmp/pi-web-cli");
		expect(getConfiguredDataDir()).toBe(resolve("/tmp/pi-web-cli"));
		expect(resolveDataDir()).toBe(resolve("/tmp/pi-web-cli"));
	});

	it("显式入参覆盖一切", () => {
		process.env.PI_WEB_DATA_DIR = "/tmp/pi-web-env";
		setConfiguredDataDir("/tmp/pi-web-cli");
		expect(resolveDataDir("/tmp/pi-web-explicit")).toBe(resolve("/tmp/pi-web-explicit"));
	});

	it("空白字符串视为未提供，逐级回退", () => {
		process.env.PI_WEB_DATA_DIR = "/tmp/pi-web-env";
		setConfiguredDataDir("/tmp/pi-web-cli");
		expect(resolveDataDir("   ")).toBe(resolve("/tmp/pi-web-cli"));
		setConfiguredDataDir("   ");
		expect(getConfiguredDataDir()).toBeUndefined();
		expect(resolveDataDir("")).toBe(resolve("/tmp/pi-web-env"));
		process.env.PI_WEB_DATA_DIR = "  ";
		expect(resolveDataDir(" ")).toBe(resolve(join(homedir(), DATA_DIR_NAME)));
	});

	it("setConfiguredDataDir(undefined) 复位到环境变量 / 默认值", () => {
		setConfiguredDataDir("/tmp/pi-web-cli");
		expect(resolveDataDir()).toBe(resolve("/tmp/pi-web-cli"));
		setConfiguredDataDir(undefined);
		expect(getConfiguredDataDir()).toBeUndefined();
		expect(resolveDataDir()).toBe(resolve(join(homedir(), DATA_DIR_NAME)));
		process.env.PI_WEB_DATA_DIR = "/tmp/pi-web-env";
		expect(resolveDataDir()).toBe(resolve("/tmp/pi-web-env"));
	});

	it("返回路径统一 resolve() 归一化（含相对路径与 .. 折叠）", () => {
		expect(resolveDataDir("/tmp/pi-web/./a/../b")).toBe(resolve("/tmp/pi-web/b"));
		expect(resolveDataDir("relative-data-dir")).toBe(resolve("relative-data-dir"));
		process.env.PI_WEB_DATA_DIR = "relative-env-dir";
		expect(resolveDataDir()).toBe(resolve("relative-env-dir"));
	});
});

// ---------------------------------------------------------------------------
// 静态守卫
// ---------------------------------------------------------------------------

/** 允许出现 `process.env.PI_WEB_DATA_DIR` / `join(..., ".pi-web")` 的例外文件（只许删，不许加）。 */
const ALLOWLIST = new Set([
	// 单源本身：唯一允许读环境变量、拼默认目录名的模块。
	"server/data-dir.ts",
	// 环境变量全表：只登记变量名（字符串字面量），不解析数据目录。
	"server/env-registry.ts",
	// 插件子进程 env 透传：值来自 deps.dataDir，不自行解析。
	"server/plugin-installer.ts",
]);

/** 必须经由 resolveDataDir 取数据目录的服务端文件（历史上各自拼过一份）。 */
const MUST_USE_SINGLE_SOURCE = [
	"server/index.ts",
	"server/files-service.ts",
	"server/terminals.ts",
	"server/uploads.ts",
	"server/remote-ssh-service.ts",
	"server/agent-service.ts",
	"server/universal/universal-session.ts",
	"server/device-center/desktop-setup.ts",
	"server/lsp-tool.ts",
	"server/ensure-bash.ts",
	"server/native-cli-session.ts",
];

function walk(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
		if (["node_modules", ".git", "dist"].includes(entry.name)) continue;
		const path = `${dir}/${entry.name}`;
		if (entry.isDirectory()) walk(path, out);
		else if (entry.name.endsWith(".ts")) out.push(path);
	}
	return out;
}

const serverFiles = walk("server").filter((p) => !p.endsWith(".test.ts"));
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

/** 直读数据目录环境变量（点号 / 方括号两种写法都算）。 */
const ENV_READ = /process\s*\.\s*env\s*(?:\.\s*PI_WEB_DATA_DIR\b|\[\s*["'`]PI_WEB_DATA_DIR["'`]\s*\])/;

/**
 * 取出从 `from`（指向 `join(` 之后的第一个字符）开始的实参文本，按括号配平、跨行也算一次调用，
 * 字符串字面量里的括号不参与配平（避免 `join(dir, "a)b", ".pi-web")` 这类误判）。
 */
function joinCallArgs(source: string, from: number): string {
	let depth = 1;
	let i = from;
	while (i < source.length && depth > 0) {
		const ch = source[i];
		if (ch === '"' || ch === "'" || ch === "`") {
			i++;
			while (i < source.length && source[i] !== ch) {
				if (source[i] === "\\") i++;
				i++;
			}
			i++;
			continue;
		}
		if (ch === "(") depth++;
		else if (ch === ")") depth--;
		i++;
	}
	return source.slice(from, Math.max(from, i - 1));
}

/** 找出所有 `join(..., ".pi-web")` 形式的默认数据目录拼接。 */
function defaultDataDirJoins(source: string): string[] {
	const hits: string[] = [];
	const call = /\bjoin\s*\(/g;
	let m: RegExpExecArray | null;
	while ((m = call.exec(source))) {
		const args = joinCallArgs(source, m.index + m[0].length);
		if (/["'`]\.pi-web["'`]/.test(args)) hits.push(args.replace(/\s+/g, " ").trim());
	}
	return hits;
}

function lineOf(source: string, index: number): number {
	return source.slice(0, index).split("\n").length;
}

describe("数据目录单源静态守卫", () => {
	it("server/** 下不直读 process.env.PI_WEB_DATA_DIR（例外文件之外）", () => {
		const offenders: string[] = [];
		for (const path of serverFiles) {
			if (ALLOWLIST.has(path)) continue;
			const source = read(path);
			const m = ENV_READ.exec(source);
			if (m) offenders.push(`${path}:${lineOf(source, m.index)}`);
		}
		expect(offenders).toEqual([]);
	});

	it('server/** 下不自行拼 join(..., ".pi-web") 默认数据目录（例外文件之外）', () => {
		const offenders: string[] = [];
		for (const path of serverFiles) {
			if (ALLOWLIST.has(path)) continue;
			for (const args of defaultDataDirJoins(read(path))) offenders.push(`${path}: join(${args})`);
		}
		expect(offenders).toEqual([]);
	});

	it("例外清单只许收窄：允许的文件确实还在用被放行的写法", () => {
		expect(ENV_READ.test(read("server/data-dir.ts"))).toBe(true);
		expect(read("server/env-registry.ts")).toContain('name: "PI_WEB_DATA_DIR"');
		expect(read("server/plugin-installer.ts")).toContain("PI_WEB_DATA_DIR: this.deps.dataDir");
	});

	it("入口把 --data-dir 登记进单源，再用 resolveDataDir() 取 DATA_DIR", () => {
		const index = read("server/index.ts");
		expect(index).toContain("setConfiguredDataDir(cliDataDir)");
		expect(index).toContain("const DATA_DIR = resolveDataDir();");
		expect(index).toContain("migrateLegacyDefaultDataDir()");
		expect(index).not.toContain('join(homedir(), ".pi-web")');
	});

	it("历史上散落解析过的服务端文件都改走单源", () => {
		const missing: string[] = [];
		for (const path of MUST_USE_SINGLE_SOURCE) {
			const source = read(path);
			// 远程分支只复用目录名（home 是远端 home），本地分支一律 resolveDataDir(...)。
			const fromSingleSource = source.includes("resolveDataDir(") || source.includes("DATA_DIR_NAME");
			if (!/from "\.\.?\/.*data-dir\.js"/.test(source) || !fromSingleSource) missing.push(path);
		}
		expect(missing).toEqual([]);
	});
});
