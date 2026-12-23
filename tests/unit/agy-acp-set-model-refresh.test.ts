import { describe, expect, it, vi } from "vitest";
import { AcpSessionRestartRequested } from "../../server/universal/acp/acp-session-slot.js";
import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";

function createNoopSink() {
	return {
		onTextDelta() {},
		onThinkingDelta() {},
		onToolStart() {},
		onToolUpdate() {},
		onToolEnd() {},
		onTurnComplete() {},
		onError() {},
	} as any;
}

function makeConnection(setModelImpl: (params: any) => Promise<any>) {
	return {
		request: vi.fn(async (method: string, params: any) => {
			if (method === "session/set_model") return setModelImpl(params);
			return {};
		}),
		notify: vi.fn(),
		isAlive: () => true,
		pendingRequestCount: 0,
	} as any;
}

describe("AgyAcpDriver configureSession session/set_model 失败处理", () => {
	it("magpie 网关模型首次 set_model 失败时抛出重启请求，刷新重试后成功", async () => {
		const driver = new AgyAcpDriver("/tmp") as any;
		driver.currentModel = "agy-acp/wb2api/deepseek-v4.1-flash:max";
		const stopSpy = vi.spyOn(driver, "stopPersistentProcess").mockImplementation(() => {});
		let setModelCalls = 0;
		const connection = makeConnection(async () => {
			setModelCalls++;
			if (setModelCalls === 1) throw new Error("unknown model wb2api/deepseek-v4.1-flash:max");
			return {};
		});

		await expect(driver.configureSession(connection, "sid-1", {}, {})).rejects.toBeInstanceOf(
			AcpSessionRestartRequested,
		);
		expect(setModelCalls).toBe(1);
		expect(stopSpy).not.toHaveBeenCalled();

		// 模拟基类收到重启请求后停止常驻进程并重建连接，第二次配置应直接成功
		await driver.configureSession(connection, "sid-1", {}, {});
		expect(setModelCalls).toBe(2);
		expect(driver.sessionReadyForTurn).toBe(true);
	});

	it("magpie 网关模型重启后 set_model 仍失败时直接抛错，不静默吞错", async () => {
		const driver = new AgyAcpDriver("/tmp") as any;
		driver.currentModel = "agy-acp/wb2api/deepseek-v4.1-flash:max";
		const connection = makeConnection(async () => {
			throw new Error("model unticked");
		});

		await expect(driver.configureSession(connection, "sid-2", {}, {})).rejects.toBeInstanceOf(
			AcpSessionRestartRequested,
		);
		await expect(driver.configureSession(connection, "sid-2", {}, {})).rejects.toThrow(
			"切换模型失败（wb2api/deepseek-v4.1-flash:max）：model unticked",
		);
	});

	it("官方扁平模型 set_model 失败时直接抛错且不触发重启重试", async () => {
		const driver = new AgyAcpDriver("/tmp") as any;
		driver.currentModel = "agy-acp/gemini-4-neon-high";
		const connection = makeConnection(async () => {
			throw new Error("invalid model");
		});

		await expect(driver.configureSession(connection, "sid-3", {}, {})).rejects.toThrow(
			"切换模型失败（gemini-4-neon-high）：invalid model",
		);
		expect(driver.sessionConfigRetryUsed).toBe(false);
	});
});

describe("AgyAcpDriver sendPrompt 报错分类", () => {
	it("切换模型失败直接透出，不误报为未安装/未登录", () => {
		const driver = new AgyAcpDriver("/tmp") as any;
		driver.sessionReadyForTurn = false;
		const err = driver.formatSessionError(
			new Error("切换模型失败（wbapi-oi/deepseek-v4.1-flash）：Unknown model ID"),
		) as Error;
		expect(err.message).toBe("切换模型失败（wbapi-oi/deepseek-v4.1-flash）：Unknown model ID");
		expect(err.message).not.toContain("无法启动");
	});

	it("启动失败仍提示安装与登录", async () => {
		const driver = new AgyAcpDriver("/tmp") as any;
		driver.resolveLaunchAsync = vi.fn(async () => {
			throw new Error("spawn agy ENOENT");
		});
		const onError = vi.fn();
		await driver.sendPrompt("hi", undefined, { ...createNoopSink(), onError });
		expect(onError).toHaveBeenCalledWith("无法启动 Antigravity ACP: spawn agy ENOENT。请确保已安装 agy 并完成登录。");
	});
});
