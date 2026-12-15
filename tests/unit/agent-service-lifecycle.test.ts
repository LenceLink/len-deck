import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientSession } from "../../server/agent-service.js";
import { ClientStateStore } from "../../server/client-state.js";
import { fakeClientSession } from "../helpers/fake-session.js";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

describe("ClientSession.phoneCall 挂起项清理", () => {
	it("cancelPendingPhoneCalls 清空挂起调用、清掉 timer 并以失败结果兑现 Promise", async () => {
		vi.useFakeTimers();
		const cs = fakeClientSession() as any;
		cs.disposed = false;
		cs.sinks = new Set([() => {}]);
		cs.pendingPhoneCalls = new Map();
		cs.phoneSeq = 0;

		const p1 = cs.phoneCall({ op: "tap", args: { x: 1 } }, {}, "c1");
		const p2 = cs.phoneCall({ op: "screenshot" }, {});
		expect(cs.pendingPhoneCalls.size).toBe(2);
		expect(vi.getTimerCount()).toBe(2);

		cs.cancelPendingPhoneCalls();
		expect(cs.pendingPhoneCalls.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
		for (const p of [p1, p2]) {
			const res = await p;
			expect(res.ok).toBe(false);
			expect(res.ok === false && res.error).toContain("手机操控");
		}
	});

	it("dispose() 取消挂起的 phoneCall，避免 Promise 永久挂起", async () => {
		vi.useFakeTimers();
		const cs = fakeClientSession() as any;
		Object.assign(cs, {
			disposed: false,
			convs: new Map(),
			pendingQuestions: new Map(),
			pendingPageCalls: new Map(),
			pendingPhoneCalls: new Map(),
			pendingCliManagers: new Set(),
			mcpOAuthUi: { dispose: vi.fn() },
			settingsSvc: { dispose: vi.fn() },
			botMcpByConversation: new Map(),
			memoryQuotas: new Map(),
			extensionErrorCounts: new Map(),
			modelAdmin: { dispose: vi.fn() },
			userTerminals: { killAll: vi.fn() },
			snapshotSchedulerCache: { dispose: vi.fn() },
			files: { unwatchDir: vi.fn(), unwatchGit: vi.fn() },
			webUi: { dispose: vi.fn() },
			subagentNoticeTimers: new Map(),
			turnEndWaiters: new Map(),
			notifiedQuestions: new Set(),
			turnDiffsBySession: new Map(),
			subagentSettleStore: { shutdown: vi.fn(), notify: vi.fn(), notifyAll: vi.fn() },
			subagentLedgerStore: { flush: vi.fn().mockResolvedValue(undefined) },
			bg: { stop: vi.fn() },
			sinks: new Set([() => {}]),
		});
		cs.unwatchMcpInventory = vi.fn();
		cs.phoneSeq = 0;

		const pending = cs.phoneCall({ op: "tap" }, {}, "c1");
		expect(cs.pendingPhoneCalls.size).toBe(1);
		await cs.dispose();

		expect(cs.pendingPhoneCalls.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
		const res = await pending;
		expect(res.ok).toBe(false);
		expect(res.ok === false && res.error).toContain("手机操控");
		expect(cs.bg.stop).toHaveBeenCalledTimes(1);
	});
});

describe("ClientSession.create 失败清理", () => {
	it("初始化中途抛错时 dispose 半初始化实例并清理未挂入 conv 的临时终端", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-web-create-cleanup-"));
		const work = join(dir, "work");
		const agentDir = join(dir, "agent");
		mkdirSync(work, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		try {
			const stateStore = new ClientStateStore(join(dir, "client-state.json"));
			const fakeTerminals = { killAll: vi.fn(), list: () => [] };
			vi.spyOn(ClientSession.prototype as any, "makeTerminalManager").mockReturnValue(fakeTerminals as any);
			vi.spyOn(ClientSession.prototype as any, "openManagerAndRuntime").mockRejectedValue(new Error("boom"));
			const disposeSpy = vi.spyOn(ClientSession.prototype, "dispose");

			await expect(ClientSession.create("cleanup-client", work, stateStore, { blank: true })).rejects.toThrow("boom");
			expect(disposeSpy).toHaveBeenCalledTimes(1);
			expect(fakeTerminals.killAll).toHaveBeenCalledWith({ shutdown: true });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
