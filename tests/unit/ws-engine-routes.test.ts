import { describe, expect, it, vi } from "vitest";

vi.mock("../../server/engine-probe.js", () => ({
	ENGINE_PACKAGES: {
		"codebuddy-acp": {
			id: "codebuddy-acp",
			packageName: "@tencent-ai/codebuddy-code",
			cliPackageName: null,
			acpPackageName: null,
			installCommand: "npm i -g @tencent-ai/codebuddy-code",
		},
	},
	getCachedEngineStatuses: () => [],
	isEngineCachedInstalled: () => true,
	isEngineUninstalling: () => false,
	isEngineUpdating: () => false,
	probeAllEngines: vi.fn(async () => [{ engine: "pi", installed: true }]),
	probeEngine: vi.fn(async () => ({ installed: true, version: "1.0.0" })),
	resolveResidualCliPath: vi.fn(() => "/root/.local/bin/codebuddy"),
	uninstallEngineBackground: vi.fn(),
	updateEngineBackground: vi.fn(),
}));

import { createWsEngineRoutes, type WsEngineRoutesDeps } from "../../server/routes/ws-engine-routes.js";
import { probeAllEngines, resolveResidualCliPath, uninstallEngineBackground } from "../../server/engine-probe.js";

function makeDeps(overrides: Partial<WsEngineRoutesDeps> = {}) {
	const send = vi.fn();
	const sendShared = vi.fn();
	const attach = vi.fn(async () => {
		const cs = {
			adoptSiblingEngineContext: vi.fn(async () => {}),
			applyPluginCommandCatalog: vi.fn(),
			pushSettings: vi.fn(),
			flushSnapshot: vi.fn(),
			refreshSessions: vi.fn(async () => {}),
			pushProjects: vi.fn(async () => {}),
			listModels: vi.fn(async () => {}),
			listCommands: vi.fn(async () => {}),
			emitNotice: vi.fn(),
			getLang: () => "zh",
		};
		return cs;
	});
	const services = new Map<string, any>();
	const makeService = (engine: string) => ({
		get: vi.fn(() => undefined),
		detach: vi.fn(),
		attach,
		applyPluginCommandCatalog: vi.fn(),
	});
	for (const engine of ["pi", "dsh", "claude", "codex"]) services.set(engine, makeService(engine));
	const deps: WsEngineRoutesDeps = {
		clientId: () => "client-1",
		isClosed: () => false,
		broker: () => null,
		ensureEngine: (engine) => services.get(engine) ?? makeService(engine),
		resolveClientEngine: () => "dsh",
		setClientEngine: vi.fn(),
		send,
		sendShared,
		buildReady: () => ({ type: "ready" }) as any,
		nextAttachGen: () => 1,
		getAttachGen: () => 1,
		setAttachDone: vi.fn(),
		drainPending: () => [],
		dispatch: vi.fn(),
		pluginMgr: () => ({ ensureLoaded: vi.fn(async () => []), epoch: 1, panelGroups: () => [] }) as any,
		managed: () => false,
		managedRefusal: () => null,
		broadcastEngineStatuses: vi.fn(),
		...overrides,
	};
	return { deps, send, attach, services };
}

describe("ws-engine-routes", () => {
	it("非法 engine 发 notice 且不切换", async () => {
		const { deps, send } = makeDeps();
		const routes = createWsEngineRoutes(deps);
		await routes.handleSwitchEngine({ type: "switch_engine", engine: "nope" } as any);
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "notice", level: "error" }));
		expect(deps.setClientEngine).not.toHaveBeenCalled();
	});

	it("没有 clientId 时直接返回", async () => {
		const { deps, send } = makeDeps({ clientId: () => null });
		const routes = createWsEngineRoutes(deps);
		await routes.handleSwitchEngine({ type: "switch_engine", engine: "pi" } as any);
		expect(send).not.toHaveBeenCalled();
		expect(deps.setClientEngine).not.toHaveBeenCalled();
	});

	it("切到当前引擎只同步 clientEngine，不重复 attach", async () => {
		const { deps, attach } = makeDeps({ resolveClientEngine: () => "pi" });
		const routes = createWsEngineRoutes(deps);
		await routes.handleSwitchEngine({ type: "switch_engine", engine: "pi" } as any);
		expect(deps.setClientEngine).toHaveBeenCalledWith("client-1", "pi");
		expect(attach).not.toHaveBeenCalled();
	});

	it("切到 pi 会 detach 旧引擎、attach 新引擎并推 ready", async () => {
		const { deps, send, attach } = makeDeps();
		const routes = createWsEngineRoutes(deps);
		await routes.handleSwitchEngine({ type: "switch_engine", engine: "pi" } as any);
		expect(deps.setClientEngine).toHaveBeenCalledWith("client-1", "pi");
		expect(attach).toHaveBeenCalledWith("client-1", deps.send, deps.sendShared);
		expect(send).toHaveBeenCalledWith({ type: "ready" });
		await vi.waitFor(() => expect(deps.setAttachDone).toHaveBeenCalledWith(true));
	});

	it("check_engines 强制探测并广播状态", async () => {
		const { deps } = makeDeps();
		const routes = createWsEngineRoutes(deps);
		routes.handleCheckEngines(true);
		await vi.waitFor(() => expect(probeAllEngines).toHaveBeenCalledWith(true, false));
		await vi.waitFor(() =>
			expect(deps.send).toHaveBeenCalledWith({ type: "engines_status", engines: [{ engine: "pi", installed: true }] }),
		);
	});

	it("卸载/更新已知但非 npm 引擎提示手动操作，未知引擎仍报不支持或未知", async () => {
		const { deps, send } = makeDeps();
		const routes = createWsEngineRoutes(deps);

		await routes.handleUninstallEngine({ type: "uninstall_engine", engineId: "agy" } as any);
		expect(send).toHaveBeenLastCalledWith(
			expect.objectContaining({ type: "notice", level: "error", text: expect.stringContaining("不支持一键卸载") }),
		);

		await routes.handleUninstallEngine({ type: "uninstall_engine", engineId: "nope" } as any);
		expect(send).toHaveBeenLastCalledWith(
			expect.objectContaining({ type: "notice", level: "error", text: "不支持或未知的引擎「nope」" }),
		);

		await routes.handleUpdateEngine({ type: "update_engine", engineId: "cursor-acp" } as any);
		expect(send).toHaveBeenLastCalledWith(
			expect.objectContaining({ type: "notice", level: "error", text: expect.stringContaining("不支持一键更新") }),
		);
	});

	it("卸载成功但检测到 CLI 残留时发送 warning 提示并带出残留路径", async () => {
		const { deps, send } = makeDeps();
		const routes = createWsEngineRoutes(deps);
		vi.mocked(uninstallEngineBackground).mockResolvedValueOnce({ ok: true });
		vi.mocked(probeAllEngines).mockResolvedValueOnce([
			{ id: "codebuddy-acp", installed: true, packageName: "@tencent-ai/codebuddy-code" } as any,
		]);
		vi.mocked(resolveResidualCliPath).mockReturnValueOnce("/root/.local/bin/codebuddy");
		await routes.handleUninstallEngine({ type: "uninstall_engine", engineId: "codebuddy-acp" } as any);
		const last = send.mock.calls[send.mock.calls.length - 1]?.[0] as any;
		expect(last).toMatchObject({ type: "notice", level: "warning" });
		expect(last.text).toContain("仍检测到");
		expect(last.text).toContain("codebuddy CLI");
		expect(last.text).toContain("/root/.local/bin/codebuddy");
		expect(last.textEn).toContain("still detected");
	});

	it("卸载干净时仍发送 info 卸载完成提示", async () => {
		const { deps, send } = makeDeps();
		const routes = createWsEngineRoutes(deps);
		vi.mocked(uninstallEngineBackground).mockResolvedValueOnce({ ok: true });
		vi.mocked(probeAllEngines).mockResolvedValueOnce([
			{ id: "codebuddy-acp", installed: false, packageName: "@tencent-ai/codebuddy-code" } as any,
		]);
		await routes.handleUninstallEngine({ type: "uninstall_engine", engineId: "codebuddy-acp" } as any);
		expect(send).toHaveBeenLastCalledWith(
			expect.objectContaining({ type: "notice", level: "info", text: "✅ CodeBuddy (ACP) 引擎卸载完成" }),
		);
	});
});
