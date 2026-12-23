import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyAcpDriver } from "../../server/universal/index.js";

import { setupAgyActiveTurn as setupActiveTurn } from "../helpers/agy-acp-test-harness.js";

describe("AgyAcpDriver 关闭期 end_turn 防御", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("stopPersistentProcess 后底层返回 end_turn 按中断处理，不调用 onTurnComplete", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { d, turn, rpc1, onTurnComplete, onError, resolveTurn } = setupActiveTurn(driver);
		expect(d.closingProcess).toBe(false);

		d.stopPersistentProcess();
		expect(d.closingProcess).toBe(true);
		// 模拟 systemd 先向子进程发 SIGTERM，ACP 将进行中的 prompt 以 end_turn 返回
		rpc1.resolve({ stopReason: "end_turn" });
		await rpc1.promise;
		await Promise.resolve();

		expect(turn.aborted).toBe(true);
		expect(onTurnComplete).not.toHaveBeenCalled();
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError).toHaveBeenCalledWith("Antigravity ACP 进程已停止，本轮按中断处理");
		expect(resolveTurn).toHaveBeenCalled();
	});

	it("未关闭进程时正常 end_turn 仍走 onTurnComplete", async () => {
		const driver = new AgyAcpDriver(process.cwd());
		const { turn, rpc1, onTurnComplete, onError } = setupActiveTurn(driver);

		rpc1.resolve({ stopReason: "end_turn" });
		await rpc1.promise;
		await Promise.resolve();

		expect(turn.completed).toBe(true);
		expect(onTurnComplete).toHaveBeenCalledTimes(1);
		expect(onError).not.toHaveBeenCalled();
	});
});
