import { describe, expect, it, vi } from "vitest";
import {
	ENGINE_PLAN_MODE,
	engineSupportsPlanMode,
	planModeFallback,
	toggleEnginePlanMode,
	type PermissionModeStateContext,
} from "../../server/universal/permission-mode-state.js";
import { SlashCommandsService, parseSlash } from "../../server/slash-commands.js";
import type { BaseAgentDriver } from "../../server/universal/driver-base.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

/** agy-acp 的真实权限模式清单（`AGY_PERMISSION_MODES`） */
const AGY_MODES = ["default", "acceptEdits", "plan", "auto", "bypassPermissions", "autoPick"];
/** codex-acp 没有 plan（用来覆盖「不支持就明确报错，不静默空转」） */
const CODEX_MODES = ["read-only", "workspace-write", "agent", "agent-full-access"];

function makeDriver(modes: string[], initial: string) {
	let mode = initial;
	const setPermissionMode = vi.fn((next: string) => {
		mode = next;
	});
	const driver = {
		permissionModeOptions: () => modes,
		currentPermissionMode: () => mode,
		setPermissionMode,
	} as unknown as BaseAgentDriver;
	return { driver, setPermissionMode, current: () => mode };
}

function makeCtx(driver: BaseAgentDriver, saveNewChatPermissionMode = vi.fn()): PermissionModeStateContext {
	return {
		engine: "agy-acp",
		clientId: "c1",
		driver,
		stateStore: { saveNewChatPermissionMode } as unknown as PermissionModeStateContext["stateStore"],
	};
}

function makeConv(id = "conv-1"): UniversalConversation {
	return { id, messages: [], lastPermissionMode: undefined } as unknown as UniversalConversation;
}

describe("引擎官方 plan 模式：能力判定", () => {
	it("agy-acp 支持（权限模式里有 plan）", () => {
		expect(engineSupportsPlanMode(makeDriver(AGY_MODES, "bypassPermissions").driver)).toBe(true);
	});

	it("codex-acp 不支持（清单里没有 plan）", () => {
		expect(engineSupportsPlanMode(makeDriver(CODEX_MODES, "agent").driver)).toBe(false);
	});

	it("回退优先级：进入前模式 > 清单第一个非 plan", () => {
		const { driver } = makeDriver(AGY_MODES, "plan");
		expect(planModeFallback(driver, "bypassPermissions")).toBe("bypassPermissions");
		expect(planModeFallback(driver, "plan")).toBe("default");
		expect(planModeFallback(driver, "不存在的模式")).toBe("default");
		expect(planModeFallback(driver)).toBe("default");
	});
});

describe("toggleEnginePlanMode：/plan 落到引擎权限模式", () => {
	it("进入 plan 时记住原模式，退出还原而不是降到 default", () => {
		const { driver, setPermissionMode } = makeDriver(AGY_MODES, "bypassPermissions");
		const ctx = makeCtx(driver);
		const conv = makeConv();
		const prev = new Map<string, string>();

		const on = toggleEnginePlanMode(ctx, true, conv, false, prev);
		expect(on).toMatchObject({ ok: true, mode: ENGINE_PLAN_MODE, reason: "ok" });
		expect(setPermissionMode).toHaveBeenLastCalledWith("plan");
		expect(conv.lastPermissionMode).toBe("plan");
		expect(prev.get("conv-1")).toBe("bypassPermissions");

		const off = toggleEnginePlanMode(ctx, false, conv, false, prev);
		expect(off).toMatchObject({ ok: true, mode: "bypassPermissions", reason: "ok" });
		expect(setPermissionMode).toHaveBeenLastCalledWith("bypassPermissions");
		expect(conv.lastPermissionMode).toBe("bypassPermissions");
		expect(prev.has("conv-1")).toBe(false);
	});

	it("重启后没有记忆：退出回退到清单第一个非 plan 模式", () => {
		const { driver, setPermissionMode } = makeDriver(AGY_MODES, "plan");
		const res = toggleEnginePlanMode(makeCtx(driver), false, makeConv(), false, new Map());
		expect(res).toMatchObject({ ok: true, mode: "default", reason: "ok" });
		expect(setPermissionMode).toHaveBeenLastCalledWith("default");
	});

	it("已在 plan 里再 /plan on 不重复下发，也不覆盖记忆", () => {
		const { driver, setPermissionMode } = makeDriver(AGY_MODES, "plan");
		const prev = new Map<string, string>();
		const res = toggleEnginePlanMode(makeCtx(driver), true, makeConv(), false, prev);
		expect(res.reason).toBe("already-on");
		expect(setPermissionMode).not.toHaveBeenCalled();
		expect(prev.size).toBe(0);
	});

	it("不在 plan 里 /plan off 直接报 already-off，不改权限", () => {
		const { driver, setPermissionMode } = makeDriver(AGY_MODES, "autoPick");
		const res = toggleEnginePlanMode(makeCtx(driver), false, makeConv(), false, new Map());
		expect(res.reason).toBe("already-off");
		expect(setPermissionMode).not.toHaveBeenCalled();
	});

	it("引擎没有 plan 时明确 unsupported，不碰权限模式", () => {
		const { driver, setPermissionMode } = makeDriver(CODEX_MODES, "agent");
		const res = toggleEnginePlanMode(makeCtx(driver), true, makeConv(), false, new Map());
		expect(res).toMatchObject({ ok: false, reason: "unsupported" });
		expect(setPermissionMode).not.toHaveBeenCalled();
	});

	it("空白新会话切换会写入该引擎的新会话默认值", () => {
		const { driver } = makeDriver(AGY_MODES, "bypassPermissions");
		const saveNewChatPermissionMode = vi.fn();
		toggleEnginePlanMode(makeCtx(driver, saveNewChatPermissionMode), true, makeConv(), false, new Map());
		expect(saveNewChatPermissionMode).toHaveBeenLastCalledWith("plan", "agy-acp");
	});
});

describe("/plan 端到端：SlashCommandsService → 引擎权限模式", () => {
	function makeService(modes: string[], initial: string) {
		const { driver, current } = makeDriver(modes, initial);
		const ctx = makeCtx(driver);
		const prev = new Map<string, string>();
		const svc = new SlashCommandsService({
			emit: vi.fn(),
			cwd: () => "/workspace",
			getSession: () => ({}) as any,
			newChat: vi.fn(async () => {}),
			setModel: vi.fn(async () => {}),
			setCwd: vi.fn(async () => {}),
			setThinking: vi.fn(),
			refreshSessions: vi.fn(async () => {}),
			getPlanMode: () => current() === ENGINE_PLAN_MODE,
			setPlanMode: (enabled) => {
				toggleEnginePlanMode(ctx, enabled, makeConv(), false, prev);
			},
		});
		return { svc, current };
	}

	it("/plan 无参翻转：先 on 再 off，最终回到原模式", async () => {
		const { svc, current } = makeService(AGY_MODES, "bypassPermissions");
		const toggle = parseSlash("/plan")!;
		await svc.exec(toggle.name, toggle.args);
		expect(current()).toBe("plan");
		await svc.exec(toggle.name, toggle.args);
		expect(current()).toBe("bypassPermissions");
	});

	it("/plan on / off 显式切换", async () => {
		const { svc, current } = makeService(AGY_MODES, "autoPick");
		const on = parseSlash("/plan on")!;
		await svc.exec(on.name, on.args);
		expect(current()).toBe("plan");
		const off = parseSlash("/plan off")!;
		await svc.exec(off.name, off.args);
		expect(current()).toBe("autoPick");
	});
});
