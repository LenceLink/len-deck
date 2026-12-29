// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
	browserPeerChildScript,
	browserPeerParentScript,
	gatherIceCandidatesWithEarlyStop,
} from "../../server/device-center/browser-peer-client.js";
import { wrapperHtml } from "../../server/device-center/path-portal.js";
import { reduceSessionAction } from "../../web/src/chat/reducer-session.js";
import type { ChatState } from "../../web/src/chat/chat-types.js";

function makeFakePc(initialState: RTCIceGatheringState = "gathering") {
	let gatheringState = initialState;
	const listeners = new Map<string, Set<(ev?: any) => void>>();
	const pc = {
		get iceGatheringState() {
			return gatheringState;
		},
		set iceGatheringState(next: RTCIceGatheringState) {
			gatheringState = next;
		},
		addEventListener(type: string, fn: (ev?: any) => void) {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type)!.add(fn);
		},
		removeEventListener(type: string, fn: (ev?: any) => void) {
			listeners.get(type)?.delete(fn);
		},
		emitCandidate(line: string | null) {
			for (const fn of listeners.get("icecandidate") ?? []) {
				fn({ candidate: line === null ? null : { candidate: line } });
			}
		},
		emitComplete() {
			gatheringState = "complete";
			for (const fn of listeners.get("icegatheringstatechange") ?? []) fn();
		},
	};
	return pc;
}

describe("Road 2A：浏览器 ICE 收集早停与父脚本语法自洽", () => {
	it("拿到 srflx 候选后在 srflxGraceMs 内早停，不空等全量 maxWaitMs", async () => {
		vi.useFakeTimers();
		try {
			const pc = makeFakePc();
			let settled: Awaited<ReturnType<typeof gatherIceCandidatesWithEarlyStop>> | null = null;
			const p = gatherIceCandidatesWithEarlyStop(pc, globalThis, {
				srflxGraceMs: 400,
				hostOnlyMs: 4500,
				maxWaitMs: 6500,
			}).then((res) => {
				settled = res;
				return res;
			});

			pc.emitCandidate("candidate:2 1 udp 1686052607 1.2.3.4 55555 typ srflx raddr 192.168.1.10 rport 55555");
			await vi.advanceTimersByTimeAsync(350);
			expect(settled).toBeNull();
			await vi.advanceTimersByTimeAsync(60);
			const res = await p;
			expect(res).toEqual({ reason: "srflx_grace", hasHost: false, hasSrflx: true });
		} finally {
			vi.useRealTimers();
		}
	});

	it("仅拿到 host 候选（无 srflx）时在 hostOnlyMs 早停，加速纯局域网直连", async () => {
		vi.useFakeTimers();
		try {
			const pc = makeFakePc();
			let settled: Awaited<ReturnType<typeof gatherIceCandidatesWithEarlyStop>> | null = null;
			const p = gatherIceCandidatesWithEarlyStop(pc, globalThis, {
				srflxGraceMs: 400,
				hostOnlyMs: 1200,
				maxWaitMs: 6500,
			}).then((res) => {
				settled = res;
				return res;
			});

			pc.emitCandidate("candidate:1 1 udp 2122260223 192.168.1.10 54321 typ host");
			await vi.advanceTimersByTimeAsync(1100);
			expect(settled).toBeNull();
			await vi.advanceTimersByTimeAsync(150);
			const res = await p;
			expect(res).toEqual({ reason: "host_fallback", hasHost: true, hasSrflx: false });
		} finally {
			vi.useRealTimers();
		}
	});

	it("iceGatheringState 变为 complete 时立即收敛", async () => {
		vi.useFakeTimers();
		try {
			const pc = makeFakePc();
			const p = gatherIceCandidatesWithEarlyStop(pc, globalThis, {
				srflxGraceMs: 400,
				hostOnlyMs: 4500,
				maxWaitMs: 6500,
			});
			pc.emitComplete();
			const res = await p;
			expect(res.reason).toBe("complete");
		} finally {
			vi.useRealTimers();
		}
	});

	it("无候选时在 maxWaitMs 硬超时收敛，不永久挂起", async () => {
		vi.useFakeTimers();
		try {
			const pc = makeFakePc();
			let settled: Awaited<ReturnType<typeof gatherIceCandidatesWithEarlyStop>> | null = null;
			const p = gatherIceCandidatesWithEarlyStop(pc, globalThis, {
				srflxGraceMs: 400,
				hostOnlyMs: 4500,
				maxWaitMs: 1500,
			}).then((res) => {
				settled = res;
				return res;
			});
			await vi.advanceTimersByTimeAsync(1450);
			expect(settled).toBeNull();
			await vi.advanceTimersByTimeAsync(60);
			const res = await p;
			expect(res).toEqual({ reason: "timeout", hasHost: false, hasSrflx: false });
		} finally {
			vi.useRealTimers();
		}
	});

	it("browserPeerParentScript 与 browserPeerChildScript 注入脚本语法合法且包含早停/热切/只读支持", () => {
		const parentScript = browserPeerParentScript(
			"https://link.lence.top/device/t-1/__relay/abc/",
			"https://link.lence.top/device/t-1/__relay/abc/__browser_p2p",
			"https://link.lence.top/device/t-1/__relay/abc/__tunnel_route",
			"readonly",
		);
		expect(() => new Function(parentScript)).not.toThrow();
		expect(parentScript).toContain("gatherIceCandidatesWithEarlyStop");
		expect(parentScript).toContain('"accessMode":"readonly"');
		expect(parentScript).toContain("只读旁观");

		const frameScript = browserPeerChildScript("/device/t-1/__relay/abc/");
		expect(() => new Function(frameScript)).not.toThrow();
		expect(frameScript).toContain("4100");
		expect(frameScript).toContain("4101");
		expect(frameScript).toContain("__piTransportSwitchingUntil");
	});
});

describe("Road 2B：中转↔P2P 静默热切（iframe 切流码 + reducer 状态保持 + 只读壳角标）", () => {
	it("iframe 内收到 device-p2p-upgraded 时设置切流窗口并以 4100 优雅通知上层 WS", async () => {
		const frameScript = browserPeerChildScript("/device/t-1/__relay/abc/");
		const listeners = new Map<string, Array<(ev: any) => void>>();
		const closeEvents: Array<{ code: number; reason: string }> = [];

		class FakeRelayWebSocket extends EventTarget {
			static CONNECTING = 0;
			static OPEN = 1;
			static CLOSING = 2;
			static CLOSED = 3;
			readyState = 1;
			url: string;
			onopen: ((ev: any) => void) | null = null;
			onclose: ((ev: any) => void) | null = null;
			onerror: ((ev: any) => void) | null = null;
			onmessage: ((ev: any) => void) | null = null;
			constructor(url: string) {
				super();
				this.url = url;
			}
			close(code?: number, reason?: string) {
				this.readyState = 3;
				this.onclose?.({ code: code ?? 1000, reason: reason ?? "" });
			}
		}

		// 模拟父页：在未打洞前收到 pi-browser-peer 时回发 fallback，促使 iframe 走原生中转 WS
		const fakeParent = {
			postMessage: vi.fn((_msg: any, _origin: string, transfer?: MessagePort[]) => {
				const port = transfer?.[0];
				if (port) {
					port.postMessage({ type: "fallback" });
				}
			}),
		};
		const fakeWin: Record<string, any> = {
			location: { href: "https://link.lence.top/device/t-1/__relay/abc/", origin: "https://link.lence.top" },
			parent: fakeParent,
			fetch: vi.fn(),
			WebSocket: FakeRelayWebSocket,
			EventTarget,
			Event,
			CustomEvent,
			CloseEvent: class FakeCloseEvent extends Event {
				code: number;
				reason: string;
				wasClean: boolean;
				constructor(type: string, init?: { code?: number; reason?: string; wasClean?: boolean }) {
					super(type);
					this.code = init?.code ?? 1000;
					this.reason = init?.reason ?? "";
					this.wasClean = init?.wasClean ?? true;
				}
			},
			MessageEvent,
			MessageChannel,
			addEventListener(type: string, fn: (ev: any) => void) {
				if (!listeners.has(type)) listeners.set(type, []);
				listeners.get(type)!.push(fn);
			},
			dispatchEvent: vi.fn(),
			document: {
				querySelectorAll() {
					return [];
				},
			},
		};
		fakeWin.window = fakeWin;

		// 在沙箱 globalThis.window 中安装 iframe 代理脚本
		const prevWin = Reflect.get(globalThis, "window");
		Reflect.set(globalThis, "window", fakeWin);
		try {
			new Function(frameScript)();

			// 1) 未升级 P2P 前建立中转 WS，等待 MessageChannel fallback 完成注册到 relaySockets
			const ws = new fakeWin.WebSocket("wss://link.lence.top/device/t-1/__relay/abc/ws");
			expect(ws).toBeTruthy();
			ws.addEventListener("close", (ev: any) => {
				closeEvents.push({ code: ev.code, reason: ev.reason });
			});
			await new Promise((r) => setTimeout(r, 20));

			// 2) 父页广播 P2P 升级完成 → 标记静默热切窗口 + 以 4100 通知上层 BridgedSocket 关闭重连
			for (const fn of listeners.get("message") ?? []) {
				fn({ source: fakeParent, data: { type: "device-p2p-upgraded" } });
			}
			expect(Number(fakeWin.__piTransportSwitchingUntil)).toBeGreaterThan(Date.now());
			expect(closeEvents).toEqual([{ code: 4100, reason: "transport-switch" }]);
		} finally {
			if (prevWin === undefined) Reflect.deleteProperty(globalThis, "window");
			else Reflect.set(globalThis, "window", prevWin);
		}
	});

	it("reduceSessionAction 在 silentSwitch=true 时保持 ready/terminals/hostMetrics/latencyMs 不清零", () => {
		const initial = {
			status: "open",
			ready: true,
			transportSwitching: false,
			terminals: [{ id: "term-1", conversationId: "c-1", title: "bash", cwd: "/tmp", running: true }],
			hostMetrics: { cpuPercent: 12, memoryPercent: 34 },
			latencyMs: 25,
			optimisticQueue: { adds: [], removes: [], promptEchoes: [] },
			pluginJobs: {
				j1: { jobId: "j1", pluginId: "p1", action: "install", phase: "running", step: "downloading" },
			},
		} as unknown as ChatState;

		const switching = reduceSessionAction(initial, {
			type: "status",
			status: "connecting",
			silentSwitch: true,
		});
		expect(switching).not.toBeNull();
		expect(switching!.transportSwitching).toBe(true);
		expect(switching!.ready).toBe(true);
		expect(switching!.terminals).toHaveLength(1);
		expect(switching!.hostMetrics).toEqual({ cpuPercent: 12, memoryPercent: 34 });
		expect(switching!.latencyMs).toBe(25);
		expect(switching!.pluginJobs.j1?.phase).toBe("running");

		const reopened = reduceSessionAction(switching!, {
			type: "status",
			status: "open",
			silentSwitch: false,
		});
		expect(reopened!.transportSwitching).toBe(false);
		expect(reopened!.ready).toBe(true);

		const disconnected = reduceSessionAction(reopened!, {
			type: "status",
			status: "closed",
		});
		expect(disconnected!.transportSwitching).toBe(false);
		expect(disconnected!.ready).toBe(false);
		expect(disconnected!.terminals).toEqual([]);
		expect(disconnected!.hostMetrics).toBeNull();
		expect(disconnected!.pluginJobs.j1?.phase).toBe("done");
	});

	it("wrapperHtml 传递 accessMode=readonly 时壳页注入只读标记且保留既有沙箱安全头", () => {
		const res = wrapperHtml(
			"/device/t-1/__relay/abc/",
			"",
			undefined,
			"Host A",
			JSON.stringify(["tunnel", "link-1"]),
			undefined,
			"hub",
			"https://link.lence.top/device/t-1/__relay/abc/__tunnel_close",
			undefined,
			undefined,
			undefined,
			"https://link.lence.top/device/t-1/__relay/abc/__browser_p2p",
			{
				tunnelVisitor: true,
				routeReportPath: "https://link.lence.top/device/t-1/__relay/abc/__tunnel_route",
				accessMode: "readonly",
			},
		);
		expect(res.html).toContain("只读旁观");
		expect(res.csp).toContain("frame-ancestors 'self'");
		expect(res.csp).toContain("base-uri 'none'");
	});
});
