/**
 * ARCH-02 / Wave 4 守卫：`server/domains/session-core/workspace-files-host.ts` 的行为与接入面。
 *
 * 覆盖四块：
 * 1. `WorkspaceFilesHost` 的宿主配置转发（emit / getCwd / getActiveCwd / getLang / 上传上限 / protectedRoots）；
 * 2. 13 个文件/SCM 方法的唯一实现与原型安装（参数逐项透传、非枚举原型方法）；
 * 3. 三套引擎（ClientSession / UniversalSession / DshClientSession）原型均具备 13 个方法，且不再重复定义薄包装；
 * 4. 差异点静态守卫：send/emit、cwd、语言、上传上限来源与 createConversationFiles 保留原状。
 */
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientSession } from "../../server/agent-service.js";
import { DshClientSession } from "../../server/dsh/dsh-agent-service.js";
import {
	WORKSPACE_FILES_SESSION_METHOD_NAMES,
	WorkspaceFilesHost,
	installWorkspaceFilesMethods,
	type WorkspaceFilesHostOptions,
	type WorkspaceFilesSessionApi,
} from "../../server/domains/session-core/index.js";
import { FilesService } from "../../server/files-service.js";
import type { ServerMessage } from "../../server/protocol.js";
import { UniversalSession } from "../../server/universal/universal-session.js";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const tempDirs: string[] = [];
const hosts: WorkspaceFilesHost[] = [];

function source(relPath: string): string {
	return readFileSync(resolve(ROOT, relPath), "utf8");
}

/** 截取引擎装配 WorkspaceFilesHost 的配置块（避免误扫引擎其它位置的同名回调）。 */
function hostConfigBlock(src: string): string {
	const start = src.indexOf("new WorkspaceFilesHost({");
	expect(start, "缺少 new WorkspaceFilesHost({").toBeGreaterThan(0);
	const end = src.indexOf("});", start);
	expect(end, "WorkspaceFilesHost 配置块未闭合").toBeGreaterThan(start);
	return src.slice(start, end);
}

function makeTempDir(prefix = "len-workspace-files-host-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function trackHost(options: WorkspaceFilesHostOptions): { host: WorkspaceFilesHost; messages: ServerMessage[] } {
	const messages: ServerMessage[] = [];
	const host = new WorkspaceFilesHost({
		...options,
		emit: (msg) => {
			messages.push(msg);
			options.emit(msg);
		},
	});
	hosts.push(host);
	return { host, messages };
}

afterEach(() => {
	for (const host of hosts.splice(0)) {
		host.unwatchDir();
		host.unwatchGit();
	}
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
	vi.restoreAllMocks();
});

describe("WorkspaceFilesHost · 宿主配置与三引擎差异保留", () => {
	it("继承 FilesService：getCwd/getActiveCwd/emit 原样生效，路径越界由 FilesService 单源拦截", async () => {
		const root = makeTempDir();
		const cwdDir = join(root, "cwd");
		const activeDir = join(root, "active");
		const outsideDir = join(root, "outside");
		mkdirSync(cwdDir);
		mkdirSync(activeDir);
		mkdirSync(outsideDir);
		writeFileSync(join(cwdDir, "a.txt"), "alpha");
		writeFileSync(join(activeDir, "needle.txt"), "needle");
		writeFileSync(join(outsideDir, "secret.txt"), "secret");

		const { host, messages } = trackHost({
			emit: () => {},
			isDisposed: () => false,
			getCwd: () => cwdDir,
			getActiveCwd: () => activeDir,
		});
		expect(host).toBeInstanceOf(FilesService);

		// listFiles 走 getCwd
		await host.listFiles("");
		expect(messages).toContainEqual(
			expect.objectContaining({
				type: "files",
				path: "",
				entries: [expect.objectContaining({ name: "a.txt", type: "file" })],
			}),
		);

		// searchFiles 走 getActiveCwd（只在 activeDir 里能搜到 needle.txt）
		await host.searchFiles("needle", 7);
		const search = messages.find((m) => m.type === "search_files_result" && m.reqId === 7);
		expect(search).toMatchObject({ type: "search_files_result", reqId: 7, ok: true });
		if (search?.type === "search_files_result") {
			expect(search.results.some((r) => r.path === "needle.txt")).toBe(true);
		}

		// readFile 走 getCwd；越界路径保留原 notice 文案且不泄露文件内容
		await host.readFile("a.txt");
		expect(messages).toContainEqual(
			expect.objectContaining({ type: "file_content", path: "a.txt", text: "alpha", binary: false }),
		);
		await host.readFile("../outside/secret.txt");
		expect(messages).toContainEqual({
			type: "notice",
			level: "warning",
			text: "路径超出工作区：../outside/secret.txt",
			textEn: "Path is outside the workspace: ../outside/secret.txt",
		});
		expect(messages.some((m) => m.type === "file_content" && m.text.includes("secret"))).toBe(false);

		// writeFile 落盘并回读
		await host.writeFile("a.txt", "beta");
		expect(readFileSync(join(cwdDir, "a.txt"), "utf8")).toBe("beta");
		expect(messages).toContainEqual(expect.objectContaining({ type: "notice", level: "info", text: "已保存：a.txt" }));

		// 非 13 个方法（makeDir）同样继承可用，三引擎既有调用点零改动
		const created = await host.makeDir("newdir");
		expect(created).toBe(join(cwdDir, "newdir"));
		expect(existsSync(join(cwdDir, "newdir"))).toBe(true);
	});

	it("getActiveCwd 缺省回落到 getCwd，与 Universal/DSH 原配置一致", async () => {
		const root = makeTempDir();
		writeFileSync(join(root, "fallback.txt"), "x");
		const { host, messages } = trackHost({
			emit: () => {},
			isDisposed: () => false,
			getCwd: () => root,
		});

		await host.searchFiles("fallback", 21);
		const search = messages.find((m) => m.type === "search_files_result" && m.reqId === 21);
		expect(search).toMatchObject({ type: "search_files_result", reqId: 21, ok: true });
		if (search?.type === "search_files_result") {
			expect(search.results.some((r) => r.path === "fallback.txt")).toBe(true);
		}
	});

	it("getLang 透传给 FilesService：提供 zh 走中文文案，缺省保持英文兜底（Universal/DSH 原状）", async () => {
		const root = makeTempDir();
		const withLang = trackHost({
			emit: () => {},
			isDisposed: () => false,
			getCwd: () => root,
			getLang: () => "zh",
		});
		await withLang.host.scmQuery("commit", 1, { hash: "not-a-hash" });
		expect(withLang.messages).toContainEqual(
			expect.objectContaining({ type: "scm_data", reqId: 1, kind: "commit", ok: false, error: "无效的 scm 查询参数" }),
		);

		const withoutLang = trackHost({
			emit: () => {},
			isDisposed: () => false,
			getCwd: () => root,
		});
		await withoutLang.host.scmQuery("commit", 2, { hash: "not-a-hash" });
		expect(withoutLang.messages).toContainEqual(
			expect.objectContaining({
				type: "scm_data",
				reqId: 2,
				kind: "commit",
				ok: false,
				error: "Invalid scm query arguments",
			}),
		);
	});

	it("getUploadMaxBytes 透传：超限上传返回 file_upload_result 失败且不落盘", async () => {
		const root = makeTempDir();
		const { host, messages } = trackHost({
			emit: () => {},
			isDisposed: () => false,
			getCwd: () => root,
			getUploadMaxBytes: () => 4,
		});

		await host.uploadFile("", "u.txt", Buffer.from("0123456789").toString("base64"), "up-1");
		expect(messages).toContainEqual(
			expect.objectContaining({ type: "file_upload_result", uploadId: "up-1", ok: false }),
		);
		expect(messages.some((m) => m.type === "notice" && m.level === "error" && m.text.includes("文件过大"))).toBe(true);
		expect(existsSync(join(root, "u.txt"))).toBe(false);
	});

	it("protectedRoots 透传：高危根拒删（FilesService 原有保护不丢失），普通文件可删", async () => {
		const root = makeTempDir();
		const protectedDir = join(root, "protected-home");
		mkdirSync(protectedDir);
		const normalFile = join(root, "normal.txt");
		writeFileSync(normalFile, "x");
		const { host, messages } = trackHost({
			emit: () => {},
			isDisposed: () => false,
			getCwd: () => root,
			protectedRoots: { home: protectedDir },
		});

		await host.deleteEntry(protectedDir);
		expect(messages).toContainEqual(
			expect.objectContaining({
				type: "notice",
				level: "error",
				text: `拒绝删除用户主目录：${resolve(protectedDir)}`,
			}),
		);
		expect(existsSync(protectedDir)).toBe(true);

		await host.deleteEntry(normalFile);
		expect(existsSync(normalFile)).toBe(false);
		expect(messages).toContainEqual(
			expect.objectContaining({ type: "notice", level: "info", text: "已删除：normal.txt" }),
		);
	});
});

describe("installWorkspaceFilesMethods · 13 个方法唯一实现与参数透传", () => {
	class Harness {
		files: WorkspaceFilesHost;
		constructor(files: WorkspaceFilesHost) {
			this.files = files;
		}
	}
	interface Harness extends WorkspaceFilesSessionApi {}
	installWorkspaceFilesMethods(Harness.prototype);

	it("13 个方法全部装到原型且为非枚举函数，参数逐一透传给 this.files", async () => {
		const host = new WorkspaceFilesHost({
			emit: () => {},
			isDisposed: () => false,
			getCwd: () => process.cwd(),
		});
		hosts.push(host);
		const spies = {
			listFiles: vi.spyOn(host, "listFiles").mockResolvedValue(undefined),
			searchFiles: vi.spyOn(host, "searchFiles").mockResolvedValue(undefined),
			readFile: vi.spyOn(host, "readFile").mockResolvedValue(undefined),
			writeFile: vi.spyOn(host, "writeFile").mockResolvedValue(undefined),
			uploadFile: vi.spyOn(host, "uploadFile").mockResolvedValue(undefined),
			createEntry: vi.spyOn(host, "createEntry").mockResolvedValue(undefined),
			renameEntry: vi.spyOn(host, "renameEntry").mockResolvedValue(undefined),
			deleteEntry: vi.spyOn(host, "deleteEntry").mockResolvedValue(undefined),
			copyEntry: vi.spyOn(host, "copyEntry").mockResolvedValue(undefined),
			revealEntry: vi.spyOn(host, "revealEntry").mockResolvedValue(undefined),
			openDefaultEntry: vi.spyOn(host, "openDefaultEntry").mockResolvedValue(undefined),
			openPath: vi.spyOn(host, "openPath").mockResolvedValue(undefined),
			scmQuery: vi.spyOn(host, "scmQuery").mockResolvedValue(undefined),
		};

		for (const name of WORKSPACE_FILES_SESSION_METHOD_NAMES) {
			const desc = Object.getOwnPropertyDescriptor(Harness.prototype, name);
			expect(typeof desc?.value, `${name} 必须是原型方法`).toBe("function");
			expect(desc?.enumerable, `${name} 应与 class 方法一样非枚举`).toBe(false);
		}

		const session = new Harness(host);
		await session.listFiles("p");
		await session.searchFiles("q", 11, "scope");
		await session.readFile("p");
		await session.writeFile("p", "text");
		await session.uploadFile("dir", "n.txt", "ZGF0YQ==", "up");
		await session.createEntry("dir", "n.txt", "file");
		await session.renameEntry("p", "n2");
		await session.deleteEntry("p");
		await session.copyEntry("src", "dest", true);
		await session.revealEntry("p");
		await session.openDefaultEntry("p");
		await session.openPath("p");
		await session.scmQuery("filediff", 12, { path: "p" });

		expect(spies.listFiles).toHaveBeenCalledWith("p");
		expect(spies.searchFiles).toHaveBeenCalledWith("q", 11, "scope");
		expect(spies.readFile).toHaveBeenCalledWith("p");
		expect(spies.writeFile).toHaveBeenCalledWith("p", "text");
		expect(spies.uploadFile).toHaveBeenCalledWith("dir", "n.txt", "ZGF0YQ==", "up");
		expect(spies.createEntry).toHaveBeenCalledWith("dir", "n.txt", "file");
		expect(spies.renameEntry).toHaveBeenCalledWith("p", "n2");
		expect(spies.deleteEntry).toHaveBeenCalledWith("p");
		expect(spies.copyEntry).toHaveBeenCalledWith("src", "dest", true);
		expect(spies.revealEntry).toHaveBeenCalledWith("p");
		expect(spies.openDefaultEntry).toHaveBeenCalledWith("p");
		expect(spies.openPath).toHaveBeenCalledWith("p");
		expect(spies.scmQuery).toHaveBeenCalledWith("filediff", 12, { path: "p" });
	});

	it("三套引擎原型都具备 13 个方法，且测试假体（Object.create(原型)）可正常委托 this.files", async () => {
		const host = new WorkspaceFilesHost({
			emit: () => {},
			isDisposed: () => false,
			getCwd: () => process.cwd(),
		});
		hosts.push(host);
		const listSpy = vi.spyOn(host, "listFiles").mockResolvedValue(undefined);

		for (const proto of [ClientSession.prototype, UniversalSession.prototype, DshClientSession.prototype]) {
			for (const name of WORKSPACE_FILES_SESSION_METHOD_NAMES) {
				const desc = Object.getOwnPropertyDescriptor(proto, name);
				expect(typeof desc?.value, `${proto.constructor.name}.${name} 必须已安装`).toBe("function");
			}
		}

		// fake-session 走 Object.create(原型)，原型方法必须能通过实例上的 this.files 委托
		const fake: { files: WorkspaceFilesHost } & WorkspaceFilesSessionApi = Object.create(ClientSession.prototype);
		fake.files = host;
		await fake.listFiles("via-fake");
		expect(listSpy).toHaveBeenCalledWith("via-fake");
	});
});

describe("ARCH-02 · 三套引擎接入 WorkspaceFilesHost 与差异点静态守卫", () => {
	const ENGINES = [
		{
			file: "server/agent-service.ts",
			className: "ClientSession",
			hasConversationFiles: true,
		},
		{
			file: "server/universal/universal-session.ts",
			className: "UniversalSession",
			hasConversationFiles: false,
		},
		{
			file: "server/dsh/dsh-agent-service.ts",
			className: "DshClientSession",
			hasConversationFiles: false,
		},
	] as const;

	it("三套引擎都装配 WorkspaceFilesHost 并安装原型方法，不再重复定义 13 个薄包装", () => {
		for (const { file, className, hasConversationFiles } of ENGINES) {
			const src = source(file);
			expect(src, `${file} 必须从 session-core 引入 WorkspaceFilesHost`).toContain("WorkspaceFilesHost");
			expect(src, `${file} 必须装配 WorkspaceFilesHost`).toContain("new WorkspaceFilesHost({");
			expect(src, `${file} 必须调用 installWorkspaceFilesMethods(${className}.prototype)`).toContain(
				`installWorkspaceFilesMethods(${className}.prototype);`,
			);
			expect(src, `${file} 必须用接口合并获得 13 个方法的类型`).toContain(
				`export interface ${className} extends WorkspaceFilesSessionApi {}`,
			);
			for (const name of WORKSPACE_FILES_SESSION_METHOD_NAMES) {
				expect(src, `${file} 不应再定义薄包装 ${name}`).not.toMatch(new RegExp(`\\basync\\s+${name}\\s*\\(`));
			}
			const filesServiceCtorCount = (src.match(/new FilesService\(/g) ?? []).length;
			expect(filesServiceCtorCount, `${file} 的 new FilesService 数量应保持原状`).toBe(hasConversationFiles ? 1 : 0);
		}
	});

	it("三引擎差异点（send/emit、cwd、语言、上传上限）在配置中 100% 保留", () => {
		const agent = source("server/agent-service.ts");
		const agentConfig = hostConfigBlock(agent);
		expect(agentConfig).toContain("emit: (msg) => this.emit(msg),");
		expect(agentConfig).toContain("isDisposed: () => this.disposed,");
		expect(agentConfig).toContain("getCwd: () => this.cwd,");
		expect(agentConfig).toContain("getActiveCwd: () => this.convs.get(this.activeId)?.cwd ?? this.cwd,");
		expect(agentConfig).toContain("getLang: () => this.getLang(),");
		expect(agentConfig).toContain(
			"getUploadMaxBytes: () => (this.settingsSvc.current.workspaceUploadMaxMb ?? 100) * 1024 * 1024,",
		);
		// Pi 的会话级文件宿主（createConversationFiles）不在 13 个方法范围内，保持原样
		expect(agent).toContain(
			"createConversationFiles(conv: Conversation, send: (message: ServerMessage) => void): FilesService",
		);
		expect(agent).toContain("createConversationFiles");

		const universal = source("server/universal/universal-session.ts");
		const universalConfig = hostConfigBlock(universal);
		expect(universalConfig).toContain("emit: (msg) => this.send(msg),");
		expect(universalConfig).toContain("isDisposed: () => this.disposed,");
		expect(universalConfig).toContain("getCwd: () => this.cwd,");
		expect(universalConfig).toContain("getActiveCwd: () => this.cwd,");
		expect(universalConfig).toContain(
			'getUploadMaxBytes: () => uploadLimitBytes(this.stateStore?.getSettings(this.clientId) ?? {}, "workspace"),',
		);
		expect(universalConfig, "Universal 原配置不传 getLang").not.toContain("getLang");

		const dsh = source("server/dsh/dsh-agent-service.ts");
		const dshConfig = hostConfigBlock(dsh);
		expect(dshConfig).toContain("emit: (msg) => this.emit(msg),");
		expect(dshConfig).toContain("isDisposed: () => this.disposed,");
		expect(dshConfig).toContain("getCwd: () => this.cwd,");
		expect(dshConfig).toContain("getActiveCwd: () => this.cwd,");
		expect(dshConfig).toMatch(
			/getUploadMaxBytes:\s*\(\)\s*=>\s*\(this\.stateStore\.getSettingsSnapshot\(this\.clientId\)\.workspaceUploadMaxMb \?\? 100\) \* 1024 \* 1024/,
		);
		expect(dshConfig, "DSH 原配置不传 getLang").not.toContain("getLang");
	});

	it("session-core 统一出口导出 WorkspaceFilesHost 相关符号", () => {
		const index = source("server/domains/session-core/index.ts");
		expect(index).toContain("WorkspaceFilesHost");
		expect(index).toContain("installWorkspaceFilesMethods");
		expect(index).toContain("WORKSPACE_FILES_SESSION_METHOD_NAMES");
		expect(index).toContain("WorkspaceFilesSessionApi");
	});

	it("workspace-files-host.ts 强类型与卫生红线：无静默空 catch、无 as any / as unknown as", () => {
		const src = source("server/domains/session-core/workspace-files-host.ts");
		expect(src).not.toMatch(/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/);
		expect(src).not.toMatch(/\bas\s+any\b/);
		expect(src).not.toContain("as unknown as");
		expect(src).toContain("export class WorkspaceFilesHost extends FilesService");
		expect(src).toContain("export function installWorkspaceFilesMethods");
	});
});
