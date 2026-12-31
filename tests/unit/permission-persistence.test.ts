import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { appendModeEntry, MODE_ENTRY_TYPES, readPermissionFromSession } from "../../server/permission-preset.js";

describe("Conversation Permission Persistence", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "perm-test-"));
	});

	afterEach(() => {
		try {
			rmSync(tempDir, { recursive: true, force: true });
		} catch {}
	});

	it("returns undefined when session has no permission entry", () => {
		const sm = SessionManager.create(tempDir);
		expect(readPermissionFromSession(sm)).toBeUndefined();
	});

	it("persists and restores permission preset across reload", () => {
		const sm = SessionManager.create(tempDir);
		sm.appendMessage({ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() });
		sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: Date.now() } as any);

		const sessionFile = sm.getSessionFile();
		expect(sessionFile).toBeDefined();

		sm.appendCustomEntry("permission/preset", { preset: "danger-full-access" });

		expect(readPermissionFromSession(sm)).toBe("danger-full-access");

		const reopened = SessionManager.open(sessionFile!);
		expect(readPermissionFromSession(reopened)).toBe("danger-full-access");
	});

	it("restores the latest permission when switched multiple times", () => {
		const sm = SessionManager.create(tempDir);
		sm.appendMessage({ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() });
		sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: Date.now() } as any);

		const sessionFile = sm.getSessionFile();

		sm.appendCustomEntry("permission/preset", { preset: "danger-full-access" });
		sm.appendCustomEntry("permission/preset", { preset: "read-only" });
		sm.appendCustomEntry("permission/preset", { preset: "danger-full-access" });

		const reopened = SessionManager.open(sessionFile!);
		expect(readPermissionFromSession(reopened)).toBe("danger-full-access");
	});
});

describe("appendModeEntry：写结果三态（issues #968）", () => {
	it("写进转录 = ok，且能沿叶链读回", () => {
		const dir = mkdtempSync(join(tmpdir(), "perm-entry-"));
		const sm = SessionManager.create(dir);
		sm.appendMessage({ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() });
		expect(appendModeEntry(sm, MODE_ENTRY_TYPES.permission, { preset: "read-only" })).toBe("ok");
		expect(readPermissionFromSession(sm)).toBe("read-only");
		rmSync(dir, { recursive: true, force: true });
	});

	it("没有 sessionManager / 写不进去 = failed（调用方必须保持旧值）", () => {
		expect(appendModeEntry(undefined, MODE_ENTRY_TYPES.plan, { enabled: true })).toBe("failed");
		expect(
			appendModeEntry(
				{
					appendCustomEntry: () => {
						throw new Error("disk full");
					},
					isPersisted: () => true,
				},
				MODE_ENTRY_TYPES.plan,
				{ enabled: true },
			),
		).toBe("failed");
	});

	it("未落盘的会话 = transient（不报错，但也不宣称已保存）", () => {
		expect(
			appendModeEntry({ appendCustomEntry: () => {}, isPersisted: () => false }, MODE_ENTRY_TYPES.delegate, {
				enabled: true,
			}),
		).toBe("transient");
	});

	it("三个 setter 都是「先写条目，再改内存」", () => {
		const sources = {
			agent: readFileSync(join(process.cwd(), "server", "agent-service.ts"), "utf8"),
			tools: readFileSync(join(process.cwd(), "server", "pi", "pi-tool-registry.ts"), "utf8"),
			goalPlan: readFileSync(join(process.cwd(), "server", "pi", "pi-goal-plan.ts"), "utf8"),
		};
		for (const [source, setter, endMarker, memoryWrite, entry] of [
			[sources.tools, "async setPermissionPreset(", "\n\t}", "conv.permissionPreset = hit.value;", "MODE_ENTRY_TYPES.permission"],
			[sources.agent, "async setDelegateMode(", "\n\t}", "target.delegateMode = enabled;", "MODE_ENTRY_TYPES.delegate"],
			[sources.goalPlan, "export async function runPiSetPlanMode(", "\n}", "target.planMode = enabled;", "MODE_ENTRY_TYPES.plan"],
		] as const) {
			const start = source.indexOf(setter);
			expect(start, `${setter} 不存在`).toBeGreaterThan(-1);
			const body = source.slice(start, source.indexOf(endMarker, start));
			expect(body).toContain(entry);
			expect(body.indexOf("appendModeEntry(")).toBeGreaterThan(-1);
			// 条目写盘必须先于内存投影：否则「写失败但界面已变」的老问题会回来。
			expect(body.indexOf("appendModeEntry(")).toBeLessThan(body.indexOf(memoryWrite));
		}
	});

	it("setPermissionPreset 切换时同步保存 defaultPermissionPreset 供新建会话沿用", () => {
		const source = readFileSync(join(process.cwd(), "server", "pi", "pi-tool-registry.ts"), "utf8");
		const start = source.indexOf("async setPermissionPreset(");
		expect(start).toBeGreaterThan(-1);
		const body = source.slice(start, source.indexOf("\n\t}", start));
		expect(body).toContain("this.deps.stateStore.saveSettings(this.deps.getClientId(), { defaultPermissionPreset: hit.value })");
		expect(body).toContain("this.refreshPermission()");
	});
});
