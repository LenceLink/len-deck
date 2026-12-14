import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DurableAgentDriver } from "../../server/durable/durable-driver.js";

/**
 * durable 分叉失败必须返回空串（P1-1）。
 * 旧实现返回自造的 `durable-<ts>`，上层会把它当成真实会话 id 绑定到新分支，
 * 下一轮 resume 必然失败，且分叉出来的分支看起来「有会话」但完全不可用。
 */
describe("DurableAgentDriver.forkSession 失败一律返回空串", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (tempDirs.length > 0) {
			try {
				rmSync(tempDirs.pop()!, { recursive: true, force: true });
			} catch {}
		}
	});

	function createDriver() {
		const tempDir = mkdtempSync(join(tmpdir(), "pi-durable-fork-"));
		tempDirs.push(tempDir);
		const driver = new DurableAgentDriver(tempDir, { dataDir: tempDir, agentDir: tempDir });
		// 预置已完成的初始化：不加载真实 durable 运行时，测试只关心 fork 的失败收口
		(driver as unknown as { initPromise: Promise<void> }).initPromise = Promise.resolve();
		return driver;
	}

	/** 直接注入假 harness，绕开真实存储与模型装配。 */
	function withHarness(driver: DurableAgentDriver, harness: unknown) {
		(driver as unknown as { harness: unknown }).harness = harness;
	}

	it("没有 harness（未安装/未就绪）时返回空串", async () => {
		const driver = createDriver();
		// 跳过真实初始化：无论环境是否装了 pi-durable，harness 都保持为空
		vi.spyOn(driver, "ensureInitialized").mockResolvedValue();
		try {
			expect(await driver.forkSession("12")).toBe("");
		} finally {
			driver.dispose();
		}
	});

	it("非法 numericId 返回空串", async () => {
		const driver = createDriver();
		withHarness(driver, { conversation: vi.fn() });
		try {
			expect(await driver.forkSession("not-a-number")).toBe("");
			expect(await driver.forkSession("0")).toBe("");
			expect(await driver.forkSession("-3")).toBe("");
		} finally {
			driver.dispose();
		}
	});

	it("父会话没有 fork 方法时返回空串", async () => {
		const driver = createDriver();
		withHarness(driver, { conversation: vi.fn(async () => ({ id: 7 })) });
		try {
			expect(await driver.forkSession("7")).toBe("");
		} finally {
			driver.dispose();
		}
	});

	it("fork 返回的 id 缺失或非法时返回空串", async () => {
		const driver = createDriver();
		const fork = vi.fn().mockResolvedValueOnce({}).mockResolvedValueOnce({ id: 0 }).mockResolvedValueOnce({ id: "" });
		withHarness(driver, { conversation: vi.fn(async () => ({ id: 7, fork })) });
		try {
			expect(await driver.forkSession("7")).toBe("");
			expect(await driver.forkSession("7")).toBe("");
			expect(await driver.forkSession("7")).toBe("");
		} finally {
			driver.dispose();
		}
	});

	it("fork 抛异常时记录警告并返回空串", async () => {
		const driver = createDriver();
		withHarness(driver, {
			conversation: vi.fn(async () => ({
				id: 7,
				fork: vi.fn().mockRejectedValue(new Error("checkpoint missing")),
			})),
		});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await driver.forkSession("7")).toBe("");
			expect(warn).toHaveBeenCalledWith("[durable] forkSession failed:", "checkpoint missing");
		} finally {
			driver.dispose();
		}
	});

	it("成功时返回 fork 出的新会话 id", async () => {
		const driver = createDriver();
		withHarness(driver, {
			conversation: vi.fn(async () => ({ id: 7, fork: vi.fn().mockResolvedValue({ id: 42 }) })),
		});
		try {
			expect(await driver.forkSession("7")).toBe("42");
			expect((driver as unknown as { currentConversationId: string | null }).currentConversationId).toBe("42");
		} finally {
			driver.dispose();
		}
	});
});
