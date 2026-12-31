import { afterEach, describe, expect, it, vi } from "vitest";
import { PiClientEvents } from "../../server/pi/pi-client-events.js";
import { allocateGlobalConversationSeq, getGlobalConversationIdFloor } from "../../server/pi/pi-client-state.js";
import { PiHousekeeper } from "../../server/pi/pi-housekeeper.js";
import { getDefaultPiMcpProjects, PiMcpHost, setDefaultPiMcpProjects } from "../../server/pi/pi-mcp-host.js";

describe("DF-13.1 Pi Layer 1 协作者", () => {
	afterEach(() => {
		setDefaultPiMcpProjects(null);
	});

	it("PiHousekeeper 的 convFileMtimeCache 为实例级隔离且超上限自动清空", () => {
		let now = 1000;
		const a = new PiHousekeeper({ now: () => now, cacheCap: 2, readMtimeMs: (f) => (f === "x" ? 111 : 222) });
		const b = new PiHousekeeper({ now: () => now, cacheCap: 2, readMtimeMs: () => 999 });

		expect(a.conversationFileMtime("x")).toBe(111);
		expect(b.conversationFileMtime("x")).toBe(999);
		expect(a.mtimeCacheSize).toBe(1);
		expect(b.mtimeCacheSize).toBe(1);

		a.conversationFileMtime("y");
		expect(a.mtimeCacheSize).toBe(2);
		a.conversationFileMtime("z");
		expect(a.mtimeCacheSize).toBe(1);
	});

	it("PiMcpHost 支持实例注入隔离并默认回退进程级注册表", () => {
		const globalReg = { getBridge: vi.fn(() => "global-bridge") } as any;
		const injectedReg = { getBridge: vi.fn(() => "injected-bridge") } as any;
		setDefaultPiMcpProjects(globalReg);
		expect(getDefaultPiMcpProjects()).toBe(globalReg);

		const commonDeps = {
			agentDir: "/tmp/a",
			dataDir: "/tmp/d",
			getCwd: () => "/tmp/w",
			isDisposed: () => false,
			emit: vi.fn(),
			pushSettings: vi.fn(),
			refreshPluginTools: vi.fn(),
			listConversationCwds: () => ["/tmp/w", "/tmp/w", "/tmp/w2"],
		};
		const fallbackHost = new PiMcpHost(commonDeps);
		const injectedHost = new PiMcpHost({ ...commonDeps, mcpProjects: injectedReg });

		expect(fallbackHost.getBridge("/tmp/w")).toBe("global-bridge");
		expect(injectedHost.getBridge("/tmp/w")).toBe("injected-bridge");
		expect(fallbackHost.mcpProjectCwds()).toEqual(["/tmp/w", "/tmp/w2"]);
	});

	it("PiClientEvents 在无 sink 时暂存压缩打断提醒，并保持全局对话序号单调递增", () => {
		const pending: unknown[] = [];
		const sinks = new Set<(msg: any) => void>();
		const events = new PiClientEvents({
			isDisposed: () => false,
			getSinks: () => sinks,
			getPendingNotices: () => pending as any,
			getExtensionErrorCounts: () => new Map(),
			getRetainFinishedConversations: () => false,
		});
		events.emitCompactionInterruptedNotice();
		expect(pending).toHaveLength(1);

		const base = getGlobalConversationIdFloor();
		const s1 = allocateGlobalConversationSeq(1);
		const s2 = allocateGlobalConversationSeq(1);
		expect(s1).toBeGreaterThan(base);
		expect(s2).toBe(s1 + 1);
	});
});
