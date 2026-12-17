import { describe, expect, it, vi } from "vitest";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";

function createFakeProc(tag: string) {
	return { tag, exitCode: null, killed: false } as any;
}

function createNoopSink() {
	return {
		onDelta() {},
		onThinking() {},
		onToolStart() {},
		onToolOutput() {},
		onToolEnd() {},
		onSystem() {},
		onError() {},
		onDone() {},
		onSessionId() {},
	} as any;
}

describe("AgyAcpDriver prepareSession session/set_model 失败处理", () => {
	it("magpie 网关模型首次 set_model 失败时重启常驻进程刷新目录并重试成功", async () => {
		const driver = new AgyAcpDriver("/tmp") as any;
		driver.currentModel = "agy-acp/wb2api/deepseek-v4.1-flash:max";

		const oldProc = createFakeProc("old");
		const newProc = createFakeProc("new");
		const stopSpy = vi.spyOn(driver, "stopPersistentProcess").mockImplementation(() => {
			driver.loadedSessions.clear();
		});
		const ensureSpy = vi.spyOn(driver, "ensureAcpReady").mockResolvedValue(newProc);
		vi.spyOn(driver, "applyEnginePermissionMode").mockResolvedValue(undefined);

		let setModelCalls = 0;
		vi.spyOn(driver, "sendRpc").mockImplementation(async (proc: any, method: any) => {
			if (method === "session/new") return { sessionId: "sid-1" };
			if (method === "session/resume") return {};
			if (method === "session/set_model") {
				setModelCalls++;
				if (proc === oldProc) {
					throw new Error("unknown model wb2api/deepseek-v4.1-flash:max");
				}
				return {};
			}
			return {};
		});

		const res = await driver.prepareSession(oldProc, createNoopSink());
		expect(res.proc).toBe(newProc);
		expect(res.sid).toBe("sid-1");
		expect(stopSpy).toHaveBeenCalledTimes(1);
		expect(ensureSpy).toHaveBeenCalledWith("wb2api/deepseek-v4.1-flash:max");
		expect(setModelCalls).toBe(2);
	});

	it("magpie 网关模型重启后 set_model 仍失败时直接抛错，不静默吞错", async () => {
		const driver = new AgyAcpDriver("/tmp") as any;
		driver.currentModel = "agy-acp/wb2api/deepseek-v4.1-flash:max";

		const oldProc = createFakeProc("old");
		const newProc = createFakeProc("new");
		const stopSpy = vi.spyOn(driver, "stopPersistentProcess").mockImplementation(() => {
			driver.loadedSessions.clear();
		});
		vi.spyOn(driver, "ensureAcpReady").mockResolvedValue(newProc);
		vi.spyOn(driver, "applyEnginePermissionMode").mockResolvedValue(undefined);
		vi.spyOn(driver, "sendRpc").mockImplementation(async (_proc: any, method: any) => {
			if (method === "session/new") return { sessionId: "sid-2" };
			if (method === "session/resume") return {};
			if (method === "session/set_model") {
				throw new Error("model unticked");
			}
			return {};
		});

		await expect(driver.prepareSession(oldProc, createNoopSink())).rejects.toThrow(
			"切换模型失败（wb2api/deepseek-v4.1-flash:max）：model unticked",
		);
		expect(stopSpy).toHaveBeenCalledTimes(1);
	});

	it("官方扁平模型 set_model 失败时直接抛错且不触发重启重试", async () => {
		const driver = new AgyAcpDriver("/tmp") as any;
		driver.currentModel = "agy-acp/gemini-4-neon-high";

		const proc = createFakeProc("official");
		const stopSpy = vi.spyOn(driver, "stopPersistentProcess").mockImplementation(() => {});
		vi.spyOn(driver, "applyEnginePermissionMode").mockResolvedValue(undefined);
		vi.spyOn(driver, "sendRpc").mockImplementation(async (_proc: any, method: any) => {
			if (method === "session/new") return { sessionId: "sid-3" };
			if (method === "session/set_model") {
				throw new Error("invalid model");
			}
			return {};
		});

		await expect(driver.prepareSession(proc, createNoopSink())).rejects.toThrow(
			"切换模型失败（gemini-4-neon-high）：invalid model",
		);
		expect(stopSpy).not.toHaveBeenCalled();
	});
});

describe("AgyAcpDriver sendPrompt 报错分类", () => {
	it("prepareSession 切换模型失败直接透出，不误报为未安装/未登录", async () => {
		const driver = new AgyAcpDriver("/tmp") as any;
		vi.spyOn(driver, "ensureAcpReady").mockResolvedValue(createFakeProc("p"));
		vi.spyOn(driver, "prepareSession").mockRejectedValue(
			new Error("切换模型失败（wbapi-oi/deepseek-v4.1-flash）：Unknown model ID"),
		);
		const onError = vi.fn();
		await driver.sendPrompt("hi", undefined, { ...createNoopSink(), onError });
		expect(onError).toHaveBeenCalledWith("切换模型失败（wbapi-oi/deepseek-v4.1-flash）：Unknown model ID");
		expect(onError.mock.calls[0]?.[0]).not.toContain("无法启动");
	});

	it("ensureAcpReady 启动失败仍提示安装与登录", async () => {
		const driver = new AgyAcpDriver("/tmp") as any;
		vi.spyOn(driver, "ensureAcpReady").mockRejectedValue(new Error("spawn agy ENOENT"));
		const onError = vi.fn();
		await driver.sendPrompt("hi", undefined, { ...createNoopSink(), onError });
		expect(onError).toHaveBeenCalledWith("无法启动 Antigravity ACP: spawn agy ENOENT。请确保已安装 agy 并完成登录。");
	});
});
