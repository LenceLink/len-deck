import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveWorkspaceSessionDir } from "../../server/remote-ssh-service.js";
import { commandsFilePath, globalCommandsFilePath, loadCommands, saveCommandsFile } from "../../server/terminals.js";

const LEGACY_CMD = { name: "legacy", command: "echo legacy", cwd: "${pwd}" };

describe("终端快捷命令全局持久化（跨工作区/引擎/客户端共用）", () => {
	let dataDir: string;
	let workdir: string;
	let savedDataDir: string | undefined;

	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "pi-cmd-global-"));
		workdir = mkdtempSync(join(tmpdir(), "pi-cmd-work-"));
		savedDataDir = process.env.PI_WEB_DATA_DIR;
		process.env.PI_WEB_DATA_DIR = dataDir;
	});

	afterEach(() => {
		if (savedDataDir === undefined) delete process.env.PI_WEB_DATA_DIR;
		else process.env.PI_WEB_DATA_DIR = savedDataDir;
		rmSync(dataDir, { recursive: true, force: true });
		rmSync(workdir, { recursive: true, force: true });
	});

	it("commandsFilePath 保持签名兼容且返回全局路径", () => {
		expect(commandsFilePath(workdir)).toBe(join(dataDir, "commands.json"));
		expect(globalCommandsFilePath()).toBe(join(dataDir, "commands.json"));
	});

	it("全局文件与旧文件都不存在时返回空列表与全局路径", async () => {
		const loaded = await loadCommands(workdir);
		expect(loaded.commands).toEqual([]);
		expect(loaded.path).toBe(join(dataDir, "commands.json"));
		expect(loaded.warning).toBeUndefined();
	});

	it("保存到全局文件后不同工作区读到同一份列表，且不再写入工作区目录", async () => {
		const otherWorkdir = mkdtempSync(join(tmpdir(), "pi-cmd-other-"));
		try {
			const saved = await saveCommandsFile(workdir, [LEGACY_CMD]);
			expect(saved.path).toBe(join(dataDir, "commands.json"));
			expect(saved.error).toBeUndefined();
			expect(existsSync(join(dataDir, "commands.json"))).toBe(true);
			expect(existsSync(join(workdir, ".pi", "commands.json"))).toBe(false);

			const fromWorkdir = await loadCommands(workdir);
			const fromOther = await loadCommands(otherWorkdir);
			expect(fromWorkdir.commands).toEqual([LEGACY_CMD]);
			expect(fromOther.commands).toEqual([LEGACY_CMD]);
			expect(readFileSync(join(dataDir, "commands.json"), "utf8")).toContain('"commands"');
		} finally {
			rmSync(otherWorkdir, { recursive: true, force: true });
		}
	});

	it("全局文件不存在时回退读取旧工作区文件，随后保存迁移到全局", async () => {
		const legacyPath = join(workdir, ".pi", "commands.json");
		mkdirSync(join(workdir, ".pi"), { recursive: true });
		writeFileSync(legacyPath, JSON.stringify({ commands: [LEGACY_CMD] }), "utf8");

		const loaded = await loadCommands(workdir);
		expect(loaded.commands).toEqual([LEGACY_CMD]);
		expect(loaded.path).toBe(legacyPath);

		await saveCommandsFile(workdir, loaded.commands);
		const reloaded = await loadCommands(workdir);
		expect(reloaded.path).toBe(join(dataDir, "commands.json"));
		expect(reloaded.commands).toEqual([LEGACY_CMD]);
	});

	it("全局文件存在时优先于旧工作区文件", async () => {
		const legacyPath = join(workdir, ".pi", "commands.json");
		mkdirSync(join(workdir, ".pi"), { recursive: true });
		writeFileSync(legacyPath, JSON.stringify({ commands: [{ name: "old", command: "echo old" }] }), "utf8");
		await saveCommandsFile(workdir, [LEGACY_CMD]);

		const loaded = await loadCommands(workdir);
		expect(loaded.commands).toEqual([LEGACY_CMD]);
		expect(loaded.path).toBe(join(dataDir, "commands.json"));
	});

	it("远程工作区旧文件（remote-workspaces 路径）也能回退读取", async () => {
		const remoteUri = "ssh://root@dev:22/srv/app";
		const sessionDir = resolveWorkspaceSessionDir(dataDir, remoteUri);
		const legacyPath = join(sessionDir, ".pi", "commands.json");
		mkdirSync(join(sessionDir, ".pi"), { recursive: true });
		writeFileSync(legacyPath, JSON.stringify({ commands: [LEGACY_CMD] }), "utf8");

		const loaded = await loadCommands(remoteUri);
		expect(loaded.commands).toEqual([LEGACY_CMD]);
		expect(loaded.path).toBe(legacyPath);
	});
});
