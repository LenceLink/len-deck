/**
 * ARCH-02 / Wave 4 主题 4F 守卫：`server/domains/session-core/` 域 Host 的行为与接入面。
 *
 * 覆盖三块：
 * 1. `SnapshotSchedulerHost`：节流合并、动态间隔、flush 撤销待发定时器、销毁拦截；
 * 2. `SettingsPresetHost`：空名校验、同名覆盖、字段组裁剪、sanitize 应用、删除与双语通知；
 * 3. 静态守卫：三套引擎（ClientSession / UniversalSession / DshClientSession）都已改为组合域 Host，
 *    且不再各自手写 `snapshotTimer`。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SNAPSHOT_INTERVAL_MS } from "../../server/domains/session-common.js";
import {
	DEFAULT_SNAPSHOT_INTERVAL_MS,
	SettingsPresetHost,
	SnapshotSchedulerHost,
	type SettingsPresetHostDeps,
	type SettingsPresetNoticeLevel,
} from "../../server/domains/session-core/index.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function source(relPath: string): string {
	return readFileSync(resolve(ROOT, relPath), "utf8");
}

afterEach(() => {
	vi.useRealTimers();
});

describe("SnapshotSchedulerHost · 快照节流调度", () => {
	it("默认间隔与 session-common 的单源常量严格一致", () => {
		// 架构守卫禁止 server/domains/* 之间互相 import，故本文件保留兜底字面量；
		// 这条断言就是「单源」的替代保证：任何一侧改值都会在这里先红。
		expect(DEFAULT_SNAPSHOT_INTERVAL_MS).toBe(SNAPSHOT_INTERVAL_MS);
	});

	it("schedule 节流合并：同帧多次调度只排一个定时器、只发一次快照", () => {
		vi.useFakeTimers();
		const emitNow = vi.fn();
		const host = new SnapshotSchedulerHost({ emitNow, isDisposed: () => false });

		host.schedule();
		host.schedule();
		host.schedule();
		expect(host.hasPending()).toBe(true);

		vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS - 1);
		expect(emitNow).not.toHaveBeenCalled();

		vi.advanceTimersByTime(1);
		expect(emitNow).toHaveBeenCalledTimes(1);
		expect(emitNow).toHaveBeenCalledWith();
		expect(host.hasPending()).toBe(false);

		// 定时器到点后句柄已清空，可以继续排下一轮
		host.schedule();
		expect(host.hasPending()).toBe(true);
		vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS);
		expect(emitNow).toHaveBeenCalledTimes(2);
	});

	it("动态间隔回调：每次调度都重新取间隔（流式窗口用短间隔，之后回落常规间隔）", () => {
		vi.useFakeTimers();
		const emitNow = vi.fn();
		let interval = 10;
		const host = new SnapshotSchedulerHost({ emitNow, isDisposed: () => false, getIntervalMs: () => interval });

		host.schedule();
		vi.advanceTimersByTime(10);
		expect(emitNow).toHaveBeenCalledTimes(1);

		interval = SNAPSHOT_INTERVAL_MS;
		host.schedule();
		vi.advanceTimersByTime(10);
		expect(emitNow, "间隔已切回常规值，10ms 时不应触发").toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS - 10);
		expect(emitNow).toHaveBeenCalledTimes(2);
	});

	it("flush 立即刷出并撤销待发定时器（不会双发），forceFull 原样透传", () => {
		vi.useFakeTimers();
		const emitNow = vi.fn();
		const host = new SnapshotSchedulerHost({ emitNow, isDisposed: () => false });

		host.schedule();
		expect(host.hasPending()).toBe(true);
		host.flush();
		expect(emitNow).toHaveBeenCalledTimes(1);
		expect(host.hasPending()).toBe(false);

		// 待发定时器已撤销：时间推进后不得再补发一次
		vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS * 10);
		expect(emitNow).toHaveBeenCalledTimes(1);

		host.flush(true);
		expect(emitNow).toHaveBeenCalledTimes(2);
		expect(emitNow).toHaveBeenLastCalledWith(true);

		// 没有待发定时器时 flush 也能立即发（引擎侧的「立刻推一帧」语义）
		host.flush();
		expect(emitNow).toHaveBeenCalledTimes(3);
	});

	it("cancel 只撤销待发定时器，不改变启用状态", () => {
		vi.useFakeTimers();
		const emitNow = vi.fn();
		const host = new SnapshotSchedulerHost({ emitNow, isDisposed: () => false });

		host.schedule();
		host.cancel();
		expect(host.hasPending()).toBe(false);
		vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS * 10);
		expect(emitNow).not.toHaveBeenCalled();

		host.schedule();
		vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS);
		expect(emitNow).toHaveBeenCalledTimes(1);
	});

	it("isDisposed 拦截：不再排新定时器、待发定时器到点也不触发、flush 直接空转", () => {
		vi.useFakeTimers();
		const emitNow = vi.fn();
		let disposed = false;
		const host = new SnapshotSchedulerHost({
			emitNow,
			isDisposed: () => disposed,
			checkDisposedOnFlush: true,
		});

		host.schedule();
		disposed = true;
		vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS * 10);
		expect(emitNow).not.toHaveBeenCalled();

		host.schedule();
		expect(host.hasPending()).toBe(false);
		host.flush();
		host.flush(true);
		expect(emitNow).not.toHaveBeenCalled();
	});

	it("checkDisposedOnFlush 默认 false：flush 不判销毁，由引擎的 emitNow 自行早退（ClientSession 兼容）", () => {
		const emitNow = vi.fn();
		const host = new SnapshotSchedulerHost({ emitNow, isDisposed: () => true });
		host.flush();
		expect(emitNow).toHaveBeenCalledTimes(1);
	});

	it("dispose 撤销待发定时器并永久停用", () => {
		vi.useFakeTimers();
		const emitNow = vi.fn();
		const host = new SnapshotSchedulerHost({ emitNow, isDisposed: () => false });

		host.schedule();
		host.dispose();
		expect(host.hasPending()).toBe(false);
		vi.advanceTimersByTime(SNAPSHOT_INTERVAL_MS * 10);
		expect(emitNow).not.toHaveBeenCalled();

		host.schedule();
		host.flush();
		host.dispose();
		expect(host.hasPending()).toBe(false);
		expect(emitNow).not.toHaveBeenCalled();
	});
});

interface NoticeRecord {
	level: SettingsPresetNoticeLevel;
	text: string;
	textEn?: string;
}

type FakePreset = { name: string } & Record<string, unknown>;

/** 最小可观测宿主：内存设置 + 内存预设 + 调用计数。 */
function fakePresetHost(overrides: Partial<SettingsPresetHostDeps<FakePreset>> = {}) {
	const state = {
		settings: { promptMode: "append", customSystemPrompt: "base", terminalBash: true } as Record<string, unknown>,
		presets: [] as FakePreset[],
		savedPatches: [] as Record<string, unknown>[],
		appliedPatches: [] as Record<string, unknown>[],
		pushed: 0,
		notices: [] as NoticeRecord[],
	};
	const host = new SettingsPresetHost<FakePreset>({
		getSettings: () => state.settings,
		saveSettings: (patch) => {
			state.savedPatches.push(patch);
			Object.assign(state.settings, patch);
		},
		getPresets: () => state.presets.map((p) => ({ ...p })),
		savePresets: (presets) => {
			state.presets = presets.map((p) => ({ ...p }));
		},
		pushSettings: () => {
			state.pushed += 1;
		},
		emitNotice: (level, text, textEn) => {
			state.notices.push({ level, text, textEn });
		},
		onApplied: (patch) => {
			state.appliedPatches.push(patch);
		},
		...overrides,
	});
	return { host, state };
}

describe("SettingsPresetHost · 预设保存 / 应用 / 删除", () => {
	it("空名（含纯空白）报错且不落盘", async () => {
		const { host, state } = fakePresetHost();
		await host.savePreset("   ");

		expect(state.notices).toHaveLength(1);
		expect(state.notices[0]).toMatchObject({ level: "error", text: "预设名称不能为空" });
		expect(state.notices[0].textEn).toBeTruthy();
		expect(state.presets).toEqual([]);
		expect(state.pushed).toBe(0);
	});

	it("savePreset 覆盖同名预设而不新增重复条目", async () => {
		const { host, state } = fakePresetHost();

		await host.savePreset("甲");
		expect(state.presets).toHaveLength(1);
		expect(state.presets[0]).toMatchObject({ name: "甲", customSystemPrompt: "base" });
		expect(state.pushed).toBe(1);

		state.settings.customSystemPrompt = "改过的";
		await host.savePreset(" 甲 ");
		expect(state.presets, "同名只保留一条").toHaveLength(1);
		expect(state.presets[0]).toMatchObject({ name: "甲", customSystemPrompt: "改过的" });
		expect(state.notices.at(-1)).toMatchObject({ level: "info", text: "已保存设置预设「甲」" });

		await host.savePreset("乙");
		expect(state.presets.map((p) => p.name)).toEqual(["甲", "乙"]);
	});

	it("savePreset 按 groups 裁剪字段（只留 prompt 组 + name）", async () => {
		const { host, state } = fakePresetHost();
		await host.savePreset("提示词", ["prompt"]);

		const preset = state.presets[0];
		expect(Object.keys(preset).sort()).toEqual(["customSystemPrompt", "name", "promptMode"]);
		expect(preset.terminalBash, "terminal 组字段必须被裁掉").toBeUndefined();
	});

	it("applyPreset 未找到时报错，且不落盘、不推送、不触发 onApplied", async () => {
		const { host, state } = fakePresetHost();
		await host.applyPreset("不存在");

		expect(state.notices).toHaveLength(1);
		expect(state.notices[0]).toMatchObject({ level: "error", text: "未找到名为「不存在」的设置预设" });
		expect(state.savedPatches).toEqual([]);
		expect(state.appliedPatches).toEqual([]);
		expect(state.pushed).toBe(0);
	});

	it("applyPreset 命中后：sanitize 过滤 → saveSettings → onApplied → pushSettings → 通知", async () => {
		const order: string[] = [];
		const { host, state } = fakePresetHost({
			saveSettings: (patch) => {
				order.push("saveSettings");
				state.savedPatches.push(patch);
			},
			onApplied: (patch) => {
				order.push("onApplied");
				state.appliedPatches.push(patch);
			},
			pushSettings: () => {
				order.push("pushSettings");
				state.pushed += 1;
			},
			emitNotice: (level, text, textEn) => {
				order.push("emitNotice");
				state.notices.push({ level, text, textEn });
			},
		});
		state.presets = [
			{ name: "甲", promptMode: "replace", customSystemPrompt: "hi", 未知字段: 1 },
			{ name: "乙", promptMode: "append" },
		];

		await host.applyPreset("甲");

		// 白名单外的 name / 未知字段一律不落盘
		expect(state.savedPatches).toEqual([{ promptMode: "replace", customSystemPrompt: "hi" }]);
		expect(state.appliedPatches).toEqual([{ promptMode: "replace", customSystemPrompt: "hi" }]);
		expect(state.pushed).toBe(1);
		expect(order).toEqual(["saveSettings", "onApplied", "pushSettings", "emitNotice"]);
		expect(state.notices.at(-1)).toMatchObject({ level: "info", text: "已应用设置预设「甲」" });
	});

	it("applyPreset 会丢弃非法取值（非法 promptMode 不进补丁）", async () => {
		const { host, state } = fakePresetHost();
		state.presets = [{ name: "脏", promptMode: "bogus", customSystemPrompt: "ok" }];

		await host.applyPreset("脏");
		expect(state.savedPatches).toEqual([{ customSystemPrompt: "ok" }]);
	});

	it("deletePreset 删除指定预设、推送设置并通知", async () => {
		const { host, state } = fakePresetHost();
		state.presets = [
			{ name: "甲", promptMode: "replace" },
			{ name: "乙", promptMode: "append" },
		];

		await host.deletePreset("甲");

		expect(state.presets.map((p) => p.name)).toEqual(["乙"]);
		expect(state.pushed).toBe(1);
		expect(state.notices.at(-1)).toMatchObject({ level: "info", text: "已删除设置预设「甲」" });
	});

	it("notices: minimal（DSH 语义）：未找到降为 warning，应用与删除静默", async () => {
		const { host, state } = fakePresetHost({ notices: "minimal" });
		state.presets = [{ name: "甲", customSystemPrompt: "hi" }];

		await host.applyPreset("不存在");
		expect(state.notices.at(-1)).toMatchObject({ level: "warning" });

		state.notices.length = 0;
		await host.applyPreset("甲");
		expect(state.savedPatches).toHaveLength(1);
		expect(state.notices, "应用成功不发通知").toEqual([]);

		await host.deletePreset("甲");
		expect(state.presets).toEqual([]);
		expect(state.notices, "删除成功不发通知").toEqual([]);

		await host.savePreset("乙");
		expect(state.notices).toHaveLength(1);
		expect(state.notices[0]).toMatchObject({ level: "info", text: "已保存设置预设「乙」" });
	});
});

describe("ARCH-02 · 三套引擎均已接入 session-core 域 Host", () => {
	const ENGINES = [
		{ file: "server/agent-service.ts", hosts: ["SnapshotSchedulerHost"] },
		{ file: "server/universal/universal-session.ts", hosts: ["SnapshotSchedulerHost", "SettingsPresetHost"] },
		{ file: "server/dsh/dsh-agent-service.ts", hosts: ["SnapshotSchedulerHost", "SettingsPresetHost"] },
	] as const;

	it("三套引擎都从 server/domains/session-core/ 引入所需 Host", () => {
		for (const { file, hosts } of ENGINES) {
			const src = source(file);
			expect(src, `${file} 必须从 session-core 引入`).toMatch(
				/import\s*\{[^}]*\}\s*from\s*"\.\.?\/domains\/session-core\/index\.js"/,
			);
			for (const host of hosts) {
				expect(src, `${file} 必须使用 ${host}`).toContain(host);
			}
		}
	});

	it("三套引擎不再手写 snapshotTimer，flush / schedule 一律委托域 Host", () => {
		for (const { file } of ENGINES) {
			const src = source(file);
			expect(src, `${file} 不应再有 snapshotTimer 字段`).not.toMatch(/private\s+snapshotTimer\b/);
			expect(src, `${file} 不应再手写 clearTimeout(snapshotTimer)`).not.toMatch(/clearTimeout\(this\.snapshotTimer\)/);
			expect(src, `${file} 必须通过 snapshotScheduler.flush 发快照`).toContain(
				"this.snapshotScheduler.flush(forceFull)",
			);
			expect(src, `${file} 必须通过 snapshotScheduler.schedule 排程`).toContain("this.snapshotScheduler.schedule()");
		}
	});

	it("universal / dsh 的预设三件套改为委托 presetHost，不再各写一份", () => {
		for (const file of ["server/universal/universal-session.ts", "server/dsh/dsh-agent-service.ts"]) {
			const src = source(file);
			expect(src, `${file} 应委托 presetHost.savePreset`).toContain("this.presetHost.savePreset(");
			expect(src, `${file} 应委托 presetHost.applyPreset`).toContain("this.presetHost.applyPreset(");
			expect(src, `${file} 应委托 presetHost.deletePreset`).toContain("this.presetHost.deletePreset(");
			// 重复实现的两块核心逻辑必须消失（构建/过滤只在域 Host 里）
			expect(src, `${file} 不应再自己调用 buildPresetFromSettings`).not.toContain("buildPresetFromSettings(");
			expect(src, `${file} 不应再自己调用 sanitizePresetSettings`).not.toContain("sanitizePresetSettings(");
		}
	});

	it("域目录自带统一出口，且 index.ts 同时导出两个 Host", () => {
		const index = source("server/domains/session-core/index.ts");
		expect(index).toContain("SnapshotSchedulerHost");
		expect(index).toContain("SettingsPresetHost");
		expect(source("server/domains/session-core/snapshot-scheduler-host.ts")).toContain(
			"export class SnapshotSchedulerHost",
		);
		expect(source("server/domains/session-core/settings-preset-host.ts")).toContain("export class SettingsPresetHost");
	});
});
