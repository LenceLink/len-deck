import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	createPiSessionCore,
	extendPiSessionCore,
	type PiSessionCore,
	type PiSessionCoreHost,
} from "../../server/pi/pi-session-core.js";
import { fakeClientSession } from "../helpers/fake-session.js";

describe("DF-A2：PiSessionCore 强类型状态袋试点", () => {
	it("getter 实时穿透宿主可变属性，不缓存陈旧字段", () => {
		let activeId = "c1";
		let cwd = "/proj/a";
		let roots = ["/proj/a"];
		let disposed = false;
		const emit = vi.fn();

		const host = {
			agentDir: "/agent",
			convs: new Map(),
			get activeId() {
				return activeId;
			},
			set activeId(v: string) {
				activeId = v;
			},
			get cwd() {
				return cwd;
			},
			set cwd(v: string) {
				cwd = v;
			},
			get roots() {
				return roots;
			},
			set roots(v: string[]) {
				roots = v;
			},
			clientId: "cli-1",
			get disposed() {
				return disposed;
			},
			sandboxes: {} as any,
			worktreeInfo: null,
			markerSvc: {} as any,
			planManager: {} as any,
			settingsSvc: {} as any,
			subagentHandoffs: [],
			piHousekeeper: {} as any,
			stateStore: {} as any,
			webUi: {} as any,
			filesHost: {} as any,
			goalSvc: {} as any,
			openingSessions: new Map(),
			conv: { id: "c1" } as any,
			getLang: () => "zh" as const,
			emit,
			emitNotice: vi.fn(),
			flushSnapshot: vi.fn(),
			emitConversations: vi.fn(),
			pushTerminals: vi.fn(),
			pushSlashCommands: vi.fn(),
			pushSettings: vi.fn(),
			notifyConversationChanged: vi.fn(),
			isTranscriptStaleForConv: () => false,
			isConversationBusyForReload: () => false,
			removeConversation: vi.fn(),
			displaceActive: () => null,
			refreshTranscriptSig: vi.fn(),
			restoreProjectProviderKeysForCwd: vi.fn(async () => {}),
			restoreProjectModelForCwd: vi.fn(async () => {}),
			applyCwdSideEffects: vi.fn(),
		} satisfies PiSessionCoreHost;

		const core = createPiSessionCore(host);
		expect(core.activeId).toBe("c1");
		expect(core.cwd).toBe("/proj/a");
		expect(core.disposed).toBe(false);

		core.setActiveId("c2");
		core.setCwd("/proj/b");
		core.setRoots(["/proj/b"]);
		disposed = true;

		expect(core.activeId).toBe("c2");
		expect(core.getActiveId()).toBe("c2");
		expect(core.cwd).toBe("/proj/b");
		expect(core.getCwd()).toBe("/proj/b");
		expect(core.roots).toEqual(["/proj/b"]);
		expect(core.disposed).toBe(true);
	});

	it("extendPiSessionCore 继承 core getter 且动态回调热读最新值", () => {
		let cwd = "/a";
		let hook: (() => string) | undefined;
		const core = createPiSessionCore({
			agentDir: "/agent",
			convs: new Map(),
			get activeId() {
				return "c1";
			},
			set activeId(_v: string) {},
			get cwd() {
				return cwd;
			},
			set cwd(v: string) {
				cwd = v;
			},
			roots: [],
			clientId: "cli",
			disposed: false,
			sandboxes: {} as any,
			worktreeInfo: null,
			markerSvc: {} as any,
			planManager: {} as any,
			settingsSvc: {} as any,
			subagentHandoffs: [],
			piHousekeeper: {} as any,
			stateStore: {} as any,
			webUi: {} as any,
			filesHost: {} as any,
			goalSvc: {} as any,
			openingSessions: new Map(),
			conv: {} as any,
			getLang: () => "zh",
			emit: vi.fn(),
			emitNotice: vi.fn(),
			flushSnapshot: vi.fn(),
			emitConversations: vi.fn(),
			pushTerminals: vi.fn(),
			pushSlashCommands: vi.fn(),
			pushSettings: vi.fn(),
			notifyConversationChanged: vi.fn(),
			isTranscriptStaleForConv: () => false,
			isConversationBusyForReload: () => false,
			removeConversation: vi.fn(),
			displaceActive: () => null,
			refreshTranscriptSig: vi.fn(),
			restoreProjectProviderKeysForCwd: vi.fn(async () => {}),
			restoreProjectModelForCwd: vi.fn(async () => {}),
			applyCwdSideEffects: vi.fn(),
		});

		interface DemoDeps extends PiSessionCore {
			ping: () => string;
			dynamicHook?: () => string;
		}

		const deps = extendPiSessionCore<
			DemoDeps,
			{ ping: () => string },
			{ dynamicHook: () => (() => string) | undefined }
		>(core, { ping: () => "pong" }, { dynamicHook: () => hook });

		expect(deps.cwd).toBe("/a");
		expect(deps.ping()).toBe("pong");
		expect(deps.dynamicHook).toBeUndefined();

		cwd = "/b";
		hook = () => "late-bound";
		expect(deps.cwd).toBe("/b");
		expect(deps.dynamicHook?.()).toBe("late-bound");
	});

	it("fakeClientSession 零修改兼容 getPiSessionCore 与试点 deps 缓存复用", () => {
		const cs = fakeClientSession({ cwd: "/repo/one", activeId: "conv-1" }) as any;
		const core1 = cs.getPiSessionCore();
		const core2 = cs.getPiSessionCore();
		expect(core1).toBe(core2);
		expect(core1.cwd).toBe("/repo/one");

		cs.cwd = "/repo/two";
		expect(core1.cwd).toBe("/repo/two");

		const sp1 = cs.buildPiStateProjectionDeps();
		const sp2 = cs.buildPiStateProjectionDeps();
		expect(sp1).toBe(sp2);
		expect(sp1.cwd).toBe("/repo/two");

		const sw1 = cs.buildPiSessionSwitchDeps();
		const sw2 = cs.buildPiSessionSwitchDeps();
		expect(sw1).toBe(sw2);
		expect(sw1.activeId).toBe("conv-1");
	});

	it("静态守卫：agent-service.ts 已清除 REFS_STATE_PROJECTION 与 REFS_SESSION_SWITCH 字符串反射", () => {
		const src = readFileSync(join(__dirname, "../../server/agent-service.ts"), "utf8");
		expect(src).not.toContain("REFS_STATE_PROJECTION");
		expect(src).not.toContain("REFS_SESSION_SWITCH");
	});

	it("运行态守卫：PiSessionCore 的所有操作方法在 ClientSession 原型上均真实存在", () => {
		const cs = fakeClientSession({ cwd: "/repo/check", activeId: "c1" }) as any;
		const proto = Object.getPrototypeOf(cs);
		const requiredMethods = [
			"getLang",
			"emit",
			"emitNotice",
			"flushSnapshot",
			"emitConversations",
			"pushTerminals",
			"pushSlashCommands",
			"pushSettings",
			"notifyConversationChanged",
			"isTranscriptStaleForConv",
			"isConversationBusyForReload",
			"removeConversation",
			"displaceActive",
			"refreshTranscriptSig",
			"restoreProjectProviderKeysForCwd",
			"restoreProjectModelForCwd",
			"applyCwdSideEffects",
		];
		for (const name of requiredMethods) {
			expect(typeof proto[name], `ClientSession.prototype.${name} must be a function`).toBe("function");
		}
	});
});
