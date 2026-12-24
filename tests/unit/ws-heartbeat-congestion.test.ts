import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
	HEARTBEAT_SILENT_TIMEOUT_MS,
	startWsHeartbeat,
	type TrackedWebSocket,
} from "../../server/routes/ws-upgrade-routes.js";

function makeWs(overrides: Partial<TrackedWebSocket> & { bufferedAmount?: number } = {}): TrackedWebSocket {
	const ws = {
		readyState: WebSocket.OPEN,
		bufferedAmount: 0,
		ping: vi.fn(),
		terminate: vi.fn(),
		send: vi.fn(),
		...overrides,
	};
	return ws as unknown as TrackedWebSocket;
}

function startWith(ws: TrackedWebSocket): NodeJS.Timeout {
	const wss = { clients: new Set([ws]) } as unknown as Parameters<typeof startWsHeartbeat>[0];
	return startWsHeartbeat(wss);
}

describe("startWsHeartbeat 慢链路防误杀", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("出站积压期间连续缺 pong 不 terminate 连接", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
		const ws = makeWs({
			bufferedAmount: 500_000,
			isAlive: true,
			missedPings: 0,
			lastInboundAt: Date.now(),
			lastSendAt: Date.now(),
		});
		const timer = startWith(ws);
		// 10 个心跳周期（20s）全部缺 pong，但出站仍积压且未超过静默上限
		vi.advanceTimersByTime(20_000);
		expect(ws.terminate).not.toHaveBeenCalled();
		clearInterval(timer);
	});

	it("内核发送缓冲积压导致 pong 迟到（bufferedAmount=0 且未超过静默上限）不误杀", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
		const now = Date.now();
		const ws = makeWs({
			bufferedAmount: 0,
			isAlive: true,
			missedPings: 0,
			lastInboundAt: now - 30_000,
			lastSendAt: now - 10_000,
		});
		const timer = startWith(ws);
		vi.advanceTimersByTime(20_000);
		expect(ws.terminate).not.toHaveBeenCalled();
		clearInterval(timer);
	});

	it("长时间无任何入站活动且连续缺 pong 才判定连接死亡", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
		const now = Date.now();
		const ws = makeWs({
			bufferedAmount: 0,
			isAlive: true,
			missedPings: 0,
			lastInboundAt: now - HEARTBEAT_SILENT_TIMEOUT_MS - 1_000,
			lastSendAt: now - 60_000,
		});
		const timer = startWith(ws);
		// 第 1 tick 置 isAlive=false；第 2~4 tick 累计 3 次缺失后 terminate
		vi.advanceTimersByTime(8_000);
		expect(ws.terminate).toHaveBeenCalledTimes(1);
		clearInterval(timer);
	});

	it("持续出站积压但超过静默上限仍会清理僵尸连接", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-25T00:00:00Z"));
		const now = Date.now();
		const ws = makeWs({
			bufferedAmount: 500_000,
			isAlive: true,
			missedPings: 0,
			lastInboundAt: now - HEARTBEAT_SILENT_TIMEOUT_MS - 1_000,
			lastSendAt: now,
		});
		const timer = startWith(ws);
		vi.advanceTimersByTime(4_000);
		expect(ws.terminate).toHaveBeenCalledTimes(1);
		clearInterval(timer);
	});
});
