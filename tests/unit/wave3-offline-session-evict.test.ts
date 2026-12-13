import { describe, expect, it, vi } from "vitest";
import { fakeAgentService } from "../helpers/fake-session.js";

function makeFakeService(ttlMs: number) {
	const svc = fakeAgentService() as any;
	svc.offlineEvictTtlMs = ttlMs;
	svc.pokeExternalRunning = vi.fn();
	svc.notifyExternalRunning = vi.fn();
	svc.armOfflineRowExpiry = vi.fn();
	return svc;
}

describe("wave3 · 主题 3D 离线 ClientSession TTL 自动回收（C-02）", () => {
	it("离线空闲会话超过 TTL 后自动从 clients 移除并调用 dispose()", async () => {
		const svc = makeFakeService(30);
		const dispose = vi.fn().mockResolvedValue(undefined);
		const send = () => {};
		const fakeCs = {
			sinks: new Set([send]),
			detachSink(fn: unknown) {
				this.sinks.delete(fn as any);
			},
			sinkCount() {
				return this.sinks.size;
			},
			hasActiveBackgroundWork: () => false,
			activeConversations: () => 0,
			dispose,
		};
		svc.clients.set("client-idle-1", fakeCs);

		svc.detach("client-idle-1", send);
		expect(svc.clients.has("client-idle-1")).toBe(true);

		await new Promise((r) => setTimeout(r, 80));
		expect(svc.clients.has("client-idle-1")).toBe(false);
		expect(dispose).toHaveBeenCalledTimes(1);
	});

	it("离线但仍有活跃后台工作的会话绝不误杀，待空闲后再回收", async () => {
		const svc = makeFakeService(30);
		const dispose = vi.fn().mockResolvedValue(undefined);
		const send = () => {};
		let busy = true;
		const fakeCs = {
			sinks: new Set([send]),
			detachSink(fn: unknown) {
				this.sinks.delete(fn as any);
			},
			sinkCount() {
				return this.sinks.size;
			},
			hasActiveBackgroundWork: () => busy,
			activeConversations: () => (busy ? 1 : 0),
			dispose,
		};
		svc.clients.set("client-busy-1", fakeCs);

		svc.detach("client-busy-1", send);
		await new Promise((r) => setTimeout(r, 60));
		// 仍在后台运行：绝不回收
		expect(svc.clients.has("client-busy-1")).toBe(true);
		expect(dispose).not.toHaveBeenCalled();

		// 后台任务完成后下一轮复查正常回收
		busy = false;
		await new Promise((r) => setTimeout(r, 80));
		expect(svc.clients.has("client-busy-1")).toBe(false);
		expect(dispose).toHaveBeenCalledTimes(1);
	});

	it("在 TTL 内重连（clearOfflineRows）会取消回收定时器", async () => {
		const svc = makeFakeService(40);
		const dispose = vi.fn().mockResolvedValue(undefined);
		const send = () => {};
		const fakeCs = {
			sinks: new Set([send]),
			detachSink(fn: unknown) {
				this.sinks.delete(fn as any);
			},
			sinkCount() {
				return this.sinks.size;
			},
			hasActiveBackgroundWork: () => false,
			activeConversations: () => 0,
			dispose,
		};
		svc.clients.set("client-reconn-1", fakeCs);

		svc.detach("client-reconn-1", send);
		svc.clearOfflineRows("client-reconn-1");
		await new Promise((r) => setTimeout(r, 80));
		expect(svc.clients.has("client-reconn-1")).toBe(true);
		expect(dispose).not.toHaveBeenCalled();
	});
});
