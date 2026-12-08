import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	cleanupOrphanedSessionDirs,
	countExtensionError,
	extensionErrorLogPlan,
	isAbortedTurnBoundaryError,
} from "../../server/extension-error-policy.js";

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-extension-error-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("cleanupOrphanedSessionDirs", () => {
	it("只清理超过 maxAgeMs 的子代理 / 临时会话目录", () => {
		const agentDir = tempDir();
		const oldDir = join(agentDir, "subagent-sessions", "old");
		const freshDir = join(agentDir, "ephemeral-sessions", "fresh");
		mkdirSync(oldDir, { recursive: true });
		mkdirSync(freshDir, { recursive: true });
		writeFileSync(join(oldDir, "a.txt"), "x");
		writeFileSync(join(freshDir, "b.txt"), "x");
		const old = new Date(Date.now() - 48 * 3600_000);
		utimesSync(oldDir, old, old);

		cleanupOrphanedSessionDirs(agentDir, 24 * 3600_000);
		expect(() => writeFileSync(join(oldDir, "still-there"), "x")).toThrow();
		expect(() => writeFileSync(join(freshDir, "still-there"), "x")).not.toThrow();
	});

	it("目录不存在时静默返回", () => {
		expect(() => cleanupOrphanedSessionDirs(tempDir())).not.toThrow();
	});
});

describe("isAbortedTurnBoundaryError", () => {
	it("识别 boundary/turn_end 与上游固定文案", () => {
		expect(isAbortedTurnBoundaryError({ extensionPath: "<boundary>", event: "turn_end" })).toBe(true);
		expect(isAbortedTurnBoundaryError({ error: "turn_end could not resolve the persisted assistant entry ID" })).toBe(
			true,
		);
	});

	it("普通错误 / 非对象返回 false", () => {
		expect(isAbortedTurnBoundaryError(new Error("boom"))).toBe(false);
		expect(isAbortedTurnBoundaryError(null)).toBe(false);
		expect(isAbortedTurnBoundaryError("turn_end")).toBe(false);
	});
});

describe("extensionErrorLogPlan / countExtensionError", () => {
	it("首次带堆栈，之后只在跨数量级时记录", () => {
		expect(extensionErrorLogPlan(0)).toEqual({ log: false, withStack: false });
		expect(extensionErrorLogPlan(1)).toEqual({ log: true, withStack: true });
		expect(extensionErrorLogPlan(2)).toEqual({ log: false, withStack: false });
		expect(extensionErrorLogPlan(10)).toEqual({ log: true, withStack: false });
		expect(extensionErrorLogPlan(100)).toEqual({ log: true, withStack: false });
		expect(extensionErrorLogPlan(101)).toEqual({ log: false, withStack: false });
	});

	it("超过 key 上限后重置计数，避免无界增长", () => {
		const counts = new Map<string, number>();
		expect(countExtensionError(counts, "a", 2)).toBe(1);
		expect(countExtensionError(counts, "b", 2)).toBe(1);
		expect(countExtensionError(counts, "c", 2)).toBe(1);
		expect(counts.size).toBe(1);
		expect(counts.get("c")).toBe(1);
	});
});
