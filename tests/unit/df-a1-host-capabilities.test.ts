import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/update-check.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../server/update-check.js")>();
	return {
		...actual,
		checkAll: vi.fn(),
		collectTargets: vi.fn(() => []),
		detectPiSdkSplit: vi.fn(() => null),
		resolveNpmRegistry: vi.fn(() => ({ registry: "https://registry.test", authHeader: null })),
	};
});

vi.mock("../../server/plugin-updater.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../server/plugin-updater.js")>();
	return { ...actual, checkPluginUpdates: vi.fn(async () => []) };
});

import {
	createHostUpdatesService,
	handleListCommands,
	handleSaveCommands,
} from "../../server/domains/host-capabilities.js";
import type { CommandDef } from "../../server/protocol.js";
import { checkPluginUpdates } from "../../server/plugin-updater.js";
import { WS_DISPATCH_ROUTE_KEYS, dispatchViaWsTable } from "../../server/routes/dispatch/ws-dispatch-table.js";
import { checkAll } from "../../server/update-check.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const COMMANDS: CommandDef[] = [{ name: "hello", command: "echo hi", cwd: "${pwd}" }];

describe("DF-A1 · 宿主共享能力 host-capabilities", () => {
	let dataDir: string;
	let workdir: string;
	let savedDataDir: string | undefined;

	beforeEach(() => {
		dataDir = mkdtempSync(join(tmpdir(), "df-a1-data-"));
		workdir = mkdtempSync(join(tmpdir(), "df-a1-work-"));
		savedDataDir = process.env.PI_WEB_DATA_DIR;
		process.env.PI_WEB_DATA_DIR = dataDir;
		vi.mocked(checkAll).mockReset();
		vi.mocked(checkPluginUpdates).mockReset();
		vi.mocked(checkAll).mockResolvedValue([
			{
				name: "pi-web-ui",
				kind: "webui",
				current: "1.0.0",
				latest: "1.1.0",
				latestPublishedAt: null,
				upToDate: false,
			},
		]);
		vi.mocked(checkPluginUpdates).mockResolvedValue([]);
	});

	afterEach(() => {
		if (savedDataDir === undefined) delete process.env.PI_WEB_DATA_DIR;
		else process.env.PI_WEB_DATA_DIR = savedDataDir;
		rmSync(dataDir, { recursive: true, force: true });
		rmSync(workdir, { recursive: true, force: true });
	});

	describe("handleListCommands / handleSaveCommands", () => {
		it("保存后回推 commands 与 info 提示，列表可读回同一份命令", async () => {
			const send = vi.fn();
			await handleSaveCommands(workdir, COMMANDS, send);
			expect(send).toHaveBeenCalledWith({
				type: "commands",
				commands: COMMANDS,
				path: join(dataDir, "commands.json"),
			});
			expect(send).toHaveBeenCalledWith(
				expect.objectContaining({ type: "notice", level: "info", text: expect.stringContaining("命令已保存") }),
			);

			send.mockClear();
			await handleListCommands(workdir, send);
			expect(send).toHaveBeenCalledTimes(1);
			expect(send).toHaveBeenCalledWith({
				type: "commands",
				commands: COMMANDS,
				path: join(dataDir, "commands.json"),
			});
		});

		it("命令文件 JSON 损坏时先发 warning notice，再回空列表", async () => {
			writeFileSync(join(dataDir, "commands.json"), "{broken", "utf8");
			const send = vi.fn();
			await handleListCommands(workdir, send);
			expect(send).toHaveBeenNthCalledWith(
				1,
				expect.objectContaining({ type: "notice", level: "warning", text: expect.stringContaining("不是有效 JSON") }),
			);
			expect(send).toHaveBeenNthCalledWith(2, {
				type: "commands",
				commands: [],
				path: join(dataDir, "commands.json"),
			});
		});

		it("保存失败时发 error notice 且不回推 commands", async () => {
			// 把数据目录指向普通文件，迫使原子写 mkdir 失败
			const blocker = join(workdir, "not-a-dir");
			writeFileSync(blocker, "x", "utf8");
			process.env.PI_WEB_DATA_DIR = blocker;
			const send = vi.fn();
			await handleSaveCommands(workdir, COMMANDS, send);
			expect(send).toHaveBeenCalledWith(
				expect.objectContaining({ type: "notice", level: "error", text: expect.stringContaining("保存命令文件失败") }),
			);
			expect(send.mock.calls.some(([msg]) => msg.type === "commands")).toBe(false);
		});
	});

	describe("createHostUpdatesService", () => {
		const appVersion = () => "1.0.0";

		it("checkPluginUpdates 手动检查：回推 plugin_updates 并提示内置插件有更新", async () => {
			vi.mocked(checkPluginUpdates).mockResolvedValue([
				{
					id: "p1",
					name: "Plugin One",
					version: "1.0.0",
					latestVersion: "2.0.0",
					source: "dummy",
					localSha: null,
					remoteSha: null,
					updatable: true,
					builtin: true,
				},
			]);
			const service = createHostUpdatesService({ dataDir, agentDir: join(workdir, "agent"), appVersion });
			const send = vi.fn();
			await service.checkPluginUpdates({ getLang: () => "zh", send, manual: true });
			expect(send).toHaveBeenCalledWith({
				type: "plugin_updates",
				updates: [
					{
						id: "p1",
						name: "Plugin One",
						version: "1.0.0",
						latestVersion: "2.0.0",
						source: "dummy",
						localSha: null,
						remoteSha: null,
						updatable: true,
						builtin: true,
						error: undefined,
					},
				],
			});
			expect(send).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "notice",
					level: "info",
					text: expect.stringContaining("内置插件有更新"),
				}),
			);
		});

		it("checkPluginUpdates 自动检查对同一插件版本只提示一次；失败静默", async () => {
			vi.mocked(checkPluginUpdates).mockResolvedValue([
				{
					id: "p1",
					name: "Plugin One",
					version: "1.0.0",
					latestVersion: "2.0.0",
					source: "dummy",
					localSha: null,
					remoteSha: null,
					updatable: true,
					builtin: true,
				},
			]);
			const service = createHostUpdatesService({ dataDir, agentDir: join(workdir, "agent"), appVersion });
			const send = vi.fn();
			await service.checkPluginUpdates({ getLang: () => "zh", send, manual: false });
			const noticesAfterFirst = send.mock.calls.filter(([m]) => m.type === "notice").length;
			expect(noticesAfterFirst).toBe(1);
			await service.checkPluginUpdates({ getLang: () => "zh", send, manual: false });
			expect(send.mock.calls.filter(([m]) => m.type === "notice").length).toBe(1);

			vi.mocked(checkPluginUpdates).mockRejectedValueOnce(new Error("network down"));
			send.mockClear();
			await service.checkPluginUpdates({ getLang: () => "zh", send, manual: false });
			expect(send).not.toHaveBeenCalled();

			vi.mocked(checkPluginUpdates).mockRejectedValueOnce(new Error("network down"));
			await service.checkPluginUpdates({ getLang: () => "zh", send, manual: true });
			expect(send).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "notice",
					level: "error",
					text: expect.stringContaining("检查插件更新失败"),
				}),
			);
		});

		it("checkUpdatesAll 正常检查并命中缓存：二次调用不再发起检查，仍回推缓存结果", async () => {
			const service = createHostUpdatesService({ dataDir, agentDir: join(workdir, "agent"), appVersion });
			const send = vi.fn();
			await service.checkUpdatesAll({ cwd: workdir, getLang: () => "zh", send });
			expect(checkAll).toHaveBeenCalledTimes(1);
			expect(send).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "update_status_all",
					items: expect.arrayContaining([
						expect.objectContaining({ name: "pi-web-ui", latest: "1.1.0", upToDate: false }),
					]),
					piSdk: expect.objectContaining({ running: expect.any(String), newerInstalled: null }),
				}),
			);

			send.mockClear();
			await service.checkUpdatesAll({ cwd: workdir, getLang: () => "zh", send });
			expect(checkAll).toHaveBeenCalledTimes(1);
			expect(send).toHaveBeenCalledWith(
				expect.objectContaining({
					type: "update_status_all",
					items: expect.arrayContaining([expect.objectContaining({ name: "pi-web-ui" })]),
				}),
			);

			// force=true 绕过缓存重新检查
			await service.checkUpdatesAll({ cwd: workdir, getLang: () => "zh", send, force: true });
			expect(checkAll).toHaveBeenCalledTimes(2);
		});
	});
});

describe("DF-A1 · WS 派发路由表守卫", () => {
	function collectSwitchCases(src: string): string[] {
		// 这些文件里的 case 字符串字面量全部属于 switch (msg.type)
		return [...src.matchAll(/case\s+"([^"]+)"\s*:/g)].map((m) => m[1]);
	}

	it("所有域 switch (msg.type) 的 case 字符串都注册在 WS_DISPATCH_ROUTE_KEYS 中", () => {
		const dispatchDir = join(ROOT, "server/routes/dispatch");
		const files = [
			...readdirSync(dispatchDir)
				.filter((f) => /^dispatch-.*\.ts$/.test(f))
				.sort()
				.map((f) => join(dispatchDir, f)),
			join(ROOT, "server/dispatch-plugin-handlers.ts"),
			join(ROOT, "server/canvas/canvas-dispatch.ts"),
		];
		const missing: string[] = [];
		const seen = new Set<string>();
		for (const file of files) {
			const src = readFileSync(file, "utf8");
			expect(src, `${file} 应包含 switch (msg.type)`).toContain("switch (msg.type)");
			for (const type of collectSwitchCases(src)) {
				seen.add(type);
				if (!WS_DISPATCH_ROUTE_KEYS.has(type)) missing.push(`${type} (${file})`);
			}
		}
		expect(seen.size).toBeGreaterThan(0);
		expect(missing, "存在未注册到 WS_DISPATCH_ROUTE_KEYS 的 switch (msg.type) case").toEqual([]);
	});

	it("dispatchViaWsTable 命中 schedule_list 并回推 scheduler_tasks", () => {
		const send = vi.fn();
		const ctx = {
			msg: { type: "schedule_list" },
			cs: {} as any,
			targetSvc: {} as any,
			clientId: "client-1",
			send,
			sendShared: vi.fn(),
			dataDir: "/tmp",
			cwd: "/tmp",
			sharedStateStore: {} as any,
			scheduler: { list: () => [] } as any,
			remoteSshService: {} as any,
			canvasOrchestrator: {} as any,
			pluginMgr: {} as any,
			pluginInstaller: {} as any,
			pluginBridge: {} as any,
			wss: {} as any,
			applyDomConsent: vi.fn(),
		} as any;
		expect(dispatchViaWsTable(ctx)).toBe(true);
		expect(send).toHaveBeenCalledWith({ type: "scheduler_tasks", tasks: [] });
	});

	it("dispatchViaWsTable 未命中时返回 false 且不派发", () => {
		const send = vi.fn();
		const ctx = {
			msg: { type: "prompt", text: "hi" },
			cs: {} as any,
			targetSvc: {} as any,
			clientId: "client-1",
			send,
			sendShared: vi.fn(),
			dataDir: "/tmp",
			cwd: "/tmp",
			sharedStateStore: {} as any,
			scheduler: {} as any,
			remoteSshService: {} as any,
			canvasOrchestrator: {} as any,
			pluginMgr: {} as any,
			pluginInstaller: {} as any,
			pluginBridge: {} as any,
			wss: {} as any,
			applyDomConsent: vi.fn(),
		} as any;
		expect(dispatchViaWsTable(ctx)).toBe(false);
		expect(send).not.toHaveBeenCalled();
	});
});
