import { describe, expect, it, vi } from "vitest";
import { BgTaskCoordinator, type BgJobControl } from "../../server/domains/bg-tasks.js";
import type { ServerMessage } from "../../server/protocol.js";

describe("BgTaskCoordinator", () => {
	it("killBackgroundServer 支持 job:* 任务并推送快照与提示", async () => {
		const emitted: ServerMessage[] = [];
		const flushSnapshot = vi.fn();
		const jobs: BgJobControl = {
			list: () => [],
			killAndWait: vi.fn(async () => ({ ok: false, timedOut: true })),
			killAll: () => [],
		};

		const coord = new BgTaskCoordinator({
			emit: (m) => emitted.push(m),
			flushSnapshot,
			isDisposed: () => false,
			jobs,
		});

		const ok = await coord.killBackgroundServer(undefined, "job:abc");
		expect(ok).toBe(false);
		expect(jobs.killAndWait).toHaveBeenCalledWith("abc");
		expect(flushSnapshot).toHaveBeenCalled();
		expect(emitted.some((m) => m.type === "notice" && m.level === "warning")).toBe(true);
	});

	it("killBackgroundServer 支持 stopPluginTask 并在未命中时发送 info 提示", async () => {
		const emitted: ServerMessage[] = [];
		const stopPluginTask = vi.fn(() => false);

		const coord = new BgTaskCoordinator({
			emit: (m) => emitted.push(m),
			flushSnapshot: () => {},
			isDisposed: () => false,
			stopPluginTask,
		});

		const ok = await coord.killBackgroundServer(undefined, "plugin:123");
		expect(ok).toBe(false);
		expect(stopPluginTask).toHaveBeenCalledWith("plugin:123");
		expect(emitted.some((m) => m.type === "notice" && m.level === "info")).toBe(true);
	});

	it("cleanBackgroundLeftovers 在无覆盖且策略为 0 时回退默认 30 分钟阈值", async () => {
		const emitted: ServerMessage[] = [];
		const coord = new BgTaskCoordinator({
			emit: (m) => emitted.push(m),
			flushSnapshot: () => {},
			isDisposed: () => false,
			cleanupMinutes: () => 0,
		});

		const killed = await coord.cleanBackgroundLeftovers();
		expect(killed).toEqual([]);
		expect(emitted.some((m) => m.type === "notice" && m.text.includes("30 分钟"))).toBe(true);
	});
});
