/**
 * ARCH-02 / Wave 4 守卫：`server/domains/session-core/workspace-files-host.ts` 的行为与接入面。
 *
 * 覆盖四块（DF-A6 端口化后）：
 * 1. `WorkspaceFilesHost` 的宿主配置转发（emit / getCwd / getActiveCwd / getLang / 上传上限 / protectedRoots）；
 * 2. `createStandardFilesPort` 标准端口与参数透传（含 makeDir 回调与可选 scmGenCommitMessage）；
 * 3. 三套引擎（ClientSession / UniversalSession / DshClientSession）通过 `get files(): WorkspaceFilesPort`
 *    WeakMap 惰性缓存暴露端口，原型上不再有 13 个原型补丁方法；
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
	WorkspaceFilesHost,
	createStandardFilesPort,
	type WorkspaceFilesHostOptions,
} from "../../server/domains/session-core/index.js";
import type { WorkspaceFilesPort } from "../../server/engine-service.js";
import { FilesService } from "../../server/files-service.js";
import type { ServerMessage } from "../../server/protocol.js";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { fakeClientSession } from "../helpers/fake-session.js";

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

		// 非端口方法（makeDir）同样继承可用，三引擎既有调用点零改动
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

const PORT_METHOD_NAMES = [
	"listFiles",
	"searchFiles",
	"readFile",
	"writeFile",
	"uploadFile",
	"createEntry",
	"renameEntry",
	"deleteEntry",
	"copyEntry",
	"revealEntry",
	"openDefaultEntry",
	"openPath",
	"scmQuery",
	"completePath",
	"makeDir",
] as const;

describe("createStandardFilesPort · 标准端口与参数透传", () => {
	it("15 个方法逐一透传给 getFiles()，未传 scmGenCommitMessage 时不挂属性", async () => {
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
			completePath: vi.spyOn(host, "completePath").mockResolvedValue(undefined),
			makeDir: vi.spyOn(host, "makeDir").mockResolvedValue("/tmp/created"),
		};

		const port = createStandardFilesPort({ getFiles: () => host });
		expect("scmGenCommitMessage" in port).toBe(false);
		expect(typeof port.scmGenCommitMessage).toBe("undefined");

		await port.listFiles("p");
		await port.searchFiles("q", 11, "scope");
		await port.readFile("p");
		await port.writeFile("p", "text");
		await port.uploadFile("dir", "n.txt", "ZGF0YQ==", "up");
		await port.createEntry("dir", "n.txt", "file");
		await port.renameEntry("p", "n2");
		await port.deleteEntry("p");
		await port.copyEntry("src", "dest", true);
		await port.revealEntry("p");
		await port.openDefaultEntry("p");
		await port.openPath("p");
		await port.scmQuery("filediff", 12, { path: "p" });
		await port.completePath("c");
		await port.makeDir("d", false);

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
		expect(spies.completePath).toHaveBeenCalledWith("c");
		expect(spies.makeDir).toHaveBeenCalledWith("d");
	});

	it("makeDir 仅在创建成功且 setAsCwd === true 时回调 onMakeDirCreated", async () => {
		const host = new WorkspaceFilesHost({
			emit: () => {},
			isDisposed: () => false,
			getCwd: () => process.cwd(),
		});
		hosts.push(host);
		const makeDirSpy = vi.spyOn(host, "makeDir").mockResolvedValue("/tmp/created");
		const onMakeDirCreated = vi.fn(async () => {});
		const port = createStandardFilesPort({ getFiles: () => host, onMakeDirCreated });

		await port.makeDir("created", true);
		expect(onMakeDirCreated).toHaveBeenCalledTimes(1);
		expect(onMakeDirCreated).toHaveBeenCalledWith("/tmp/created");

		onMakeDirCreated.mockClear();
		await port.makeDir("created", false);
		await port.makeDir("created");
		expect(onMakeDirCreated).not.toHaveBeenCalled();

		makeDirSpy.mockResolvedValueOnce(null);
		await port.makeDir("blocked", true);
		expect(onMakeDirCreated).not.toHaveBeenCalled();
	});

	it("传入 scmGenCommitMessage 时挂载到端口并转发 reqId", async () => {
		const host = new WorkspaceFilesHost({
			emit: () => {},
			isDisposed: () => false,
			getCwd: () => process.cwd(),
		});
		hosts.push(host);
		const scmGenCommitMessage = vi.fn(async () => {});
		const port = createStandardFilesPort({ getFiles: () => host, scmGenCommitMessage });
		expect(typeof port.scmGenCommitMessage).toBe("function");
		await port.scmGenCommitMessage!(42);
		expect(scmGenCommitMessage).toHaveBeenCalledWith(42);
	});

	it("三套引擎通过原型 getter 暴露 files 端口（WeakMap 缓存）且无原型补丁方法", () => {
		const host = new WorkspaceFilesHost({
			emit: () => {},
			isDisposed: () => false,
			getCwd: () => process.cwd(),
		});
		hosts.push(host);

		for (const [name, proto] of [
			["ClientSession", ClientSession.prototype],
			["UniversalSession", UniversalSession.prototype],
			["DshClientSession", DshClientSession.prototype],
		] as const) {
			const desc = Object.getOwnPropertyDescriptor(proto, "files");
			expect(typeof desc?.get, `${name} 必须提供 files 端口 getter`).toBe("function");
			for (const method of PORT_METHOD_NAMES) {
				expect(
					Object.getOwnPropertyDescriptor(proto, method),
					`${name}.${method} 不应再作为原型补丁方法存在`,
				).toBeUndefined();
			}

			const instance = Object.create(proto) as { files: WorkspaceFilesPort; filesHost: WorkspaceFilesHost };
			Object.defineProperty(instance, "filesHost", { value: host, writable: true, configurable: true });
			const first = instance.files;
			expect(first, `${name}.files 必须惰性缓存同一端口实例`).toBe(instance.files);
			for (const method of PORT_METHOD_NAMES) {
				expect(typeof first[method], `${name}.files 必须实现 ${method}`).toBe("function");
			}
		}

		// Pi / Universal 暴露 scmGenCommitMessage，DSH 不挂该属性。
		const piProto = ClientSession.prototype;
		const piInstance = Object.create(piProto) as {
			files: WorkspaceFilesPort;
			filesHost: WorkspaceFilesHost;
			setCwd: (p: string) => Promise<void>;
			scmGenCommitMessage: (reqId: number) => Promise<void>;
		};
		Object.defineProperty(piInstance, "filesHost", { value: host, writable: true, configurable: true });
		Object.defineProperty(piInstance, "setCwd", { value: vi.fn(async () => {}), configurable: true });
		Object.defineProperty(piInstance, "scmGenCommitMessage", { value: vi.fn(async () => {}), configurable: true });
		expect(typeof piInstance.files.scmGenCommitMessage).toBe("function");

		const dshProto = DshClientSession.prototype;
		const dshInstance = Object.create(dshProto) as { files: WorkspaceFilesPort };
		Object.defineProperty(dshInstance, "filesHost", { value: host, writable: true, configurable: true });
		expect(typeof dshInstance.files.scmGenCommitMessage).toBe("undefined");

		const uniProto = UniversalSession.prototype;
		const uniInstance = Object.create(uniProto) as { files: WorkspaceFilesPort };
		Object.defineProperty(uniInstance, "filesHost", { value: host, writable: true, configurable: true });
		expect(typeof uniInstance.files.scmGenCommitMessage).toBe("function");
	});

	it("测试假体（fakeClientSession）通过 files 端口委托 filesHost", async () => {
		const host = new WorkspaceFilesHost({
			emit: () => {},
			isDisposed: () => false,
			getCwd: () => process.cwd(),
		});
		hosts.push(host);
		const listSpy = vi.spyOn(host, "listFiles").mockResolvedValue(undefined);
		const fake = fakeClientSession({
			filesHost: host,
			setCwd: vi.fn(async () => {}),
			scmGenCommitMessage: vi.fn(async () => {}),
		});
		await fake.files.listFiles("via-fake");
		expect(listSpy).toHaveBeenCalledWith("via-fake");
		expect(fake.files).toBe(fake.files);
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

	it("三套引擎都装配 WorkspaceFilesHost 并经 createStandardFilesPort 暴露端口，不再有原型补丁与薄壳", () => {
		for (const { file, className, hasConversationFiles } of ENGINES) {
			const src = source(file);
			expect(src, `${file} 必须从 session-core 引入 WorkspaceFilesHost`).toContain("WorkspaceFilesHost");
			expect(src, `${file} 必须装配 WorkspaceFilesHost`).toContain("new WorkspaceFilesHost({");
			expect(src, `${file} 必须通过 createStandardFilesPort 装配 files 端口`).toContain("createStandardFilesPort({");
			expect(src, `${file} 必须提供 get files(): WorkspaceFilesPort`).toMatch(/\bget files\(\): WorkspaceFilesPort \{/);
			expect(src, `${file} 必须持有私有 filesHost 字段`).toContain("private readonly filesHost");
			expect(src, `${file} 不应再调用 installWorkspaceFilesMethods`).not.toContain("installWorkspaceFilesMethods");
			expect(src, `${file} 不应再合并 WorkspaceFilesSessionApi`).not.toContain("WorkspaceFilesSessionApi");
			for (const name of [...PORT_METHOD_NAMES, "scmGenCommitMessage"]) {
				expect(src, `${file} 不应再定义薄包装 ${name}`).not.toMatch(
					new RegExp(`^\\t(?:async\\s+)?${name}\\s*\\(`, "m"),
				);
			}
			expect(src, `${className} 不应再声明空接口合并`).not.toContain(`export interface ${className} extends`);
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
			"getUploadMaxBytes: () => (this.settingsSvc.current.workspaceUploadMaxMb ?? 2048) * 1024 * 1024,",
		);
		// Pi 的会话级文件宿主（createConversationFiles）不在端口范围内，保持原样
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
			/getUploadMaxBytes:\s*\(\)\s*=>\s*\(this\.stateStore\.getSettingsSnapshot\(this\.clientId\)\.workspaceUploadMaxMb \?\? 2048\) \* 1024 \* 1024/,
		);
		expect(dshConfig, "DSH 原配置不传 getLang").not.toContain("getLang");
	});

	it("session-core 统一出口导出 WorkspaceFilesHost 与 createStandardFilesPort，不再导出原型补丁", () => {
		const index = source("server/domains/session-core/index.ts");
		expect(index).toContain("WorkspaceFilesHost");
		expect(index).toContain("createStandardFilesPort");
		expect(index).toContain("StandardFilesPortOptions");
		expect(index).not.toContain("installWorkspaceFilesMethods");
		expect(index).not.toContain("WorkspaceFilesSessionApi");
		expect(index).not.toContain("WORKSPACE_FILES_SESSION_METHOD_NAMES");
	});

	it("workspace-files-host.ts 强类型与卫生红线：无静默空 catch、无 as any / as unknown as", () => {
		const src = source("server/domains/session-core/workspace-files-host.ts");
		expect(src).not.toMatch(/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/);
		expect(src).not.toMatch(/\bas\s+any\b/);
		expect(src).not.toContain("as unknown as");
		expect(src).toContain("export class WorkspaceFilesHost extends FilesService");
		expect(src).toContain("export function createStandardFilesPort");
		expect(src).not.toContain("export function installWorkspaceFilesMethods");
	});
});
