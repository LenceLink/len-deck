// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from "vitest";
import { readCachedSessions, sessionsStorageKey, clearCachedSession } from "../../web/src/chat/chat-storage.js";

describe("sessionsStorageKey and readCachedSessions (#439)", () => {
	beforeEach(() => {
		localStorage.clear();
	});

	it("sessionsStorageKey 根据 cwd 区分不同的 localStorage key", () => {
		const keyA = sessionsStorageKey("/proj/a");
		const keyB = sessionsStorageKey("/proj/b");
		expect(keyA).not.toBe(keyB);
		expect(keyA).toContain("/proj/a");
	});

	it("readCachedSessions 根据指定 cwd 返回隔离的会话列表", () => {
		const keyA = sessionsStorageKey("/proj/a");
		const keyB = sessionsStorageKey("/proj/b");

		const sessA = [{ path: "/proj/a/s1.jsonl", name: "sa", firstMessage: "m1", messageCount: 1, modified: 1 }];
		const sessB = [{ path: "/proj/b/s2.jsonl", name: "sb", firstMessage: "m2", messageCount: 1, modified: 2 }];

		localStorage.setItem(keyA, JSON.stringify(sessA));
		localStorage.setItem(keyB, JSON.stringify(sessB));

		expect(readCachedSessions("/proj/a")).toEqual(sessA);
		expect(readCachedSessions("/proj/b")).toEqual(sessB);
		expect(readCachedSessions("/proj/non-existent")).toEqual([]);
	});

	it("clearCachedSession 只清除对应 cwd 下的缓存", () => {
		const keyA = sessionsStorageKey("/proj/a");
		const sessA = [
			{ path: "/proj/a/s1.jsonl", name: "sa1", firstMessage: "m1", messageCount: 1, modified: 1 },
			{ path: "/proj/a/s2.jsonl", name: "sa2", firstMessage: "m2", messageCount: 1, modified: 2 },
		];
		localStorage.setItem(keyA, JSON.stringify(sessA));

		clearCachedSession("/proj/a/s1.jsonl", "/proj/a");
		const updated = readCachedSessions("/proj/a");
		expect(updated).toHaveLength(1);
		expect(updated[0].path).toBe("/proj/a/s2.jsonl");
	});

	it("readCachedSessions 在未指定 engine 或使用 default 时支持降级命中", () => {
		const keyPi = sessionsStorageKey("/proj/c", "pi");
		const sessC = [{ path: "/proj/c/s1.jsonl", name: "sc", firstMessage: "hello", messageCount: 1, modified: 1 }];
		localStorage.setItem(keyPi, JSON.stringify(sessC));

		expect(readCachedSessions("/proj/c")).toEqual(sessC);
		expect(readCachedSessions("/proj/c", "default")).toEqual(sessC);
	});

	it("readCachedSessions 跨引擎共享同一 cwd 的 all 缓存键，避免切引擎时侧栏闪烁", () => {
		const keyAgy = sessionsStorageKey("/proj/d", "agy-acp");
		const keyCb = sessionsStorageKey("/proj/d", "codebuddy-acp");
		expect(keyAgy).toBe(keyCb);
		const sessAgy = [{ path: "/proj/d/s1.jsonl", name: "agy", firstMessage: "hello", messageCount: 1, modified: 1 }];
		localStorage.setItem(keyAgy, JSON.stringify(sessAgy));

		// 跨引擎统一列表场景下，不同引擎读到同一目录的共享聚合缓存
		expect(readCachedSessions("/proj/d", "codebuddy-acp")).toEqual(sessAgy);
		// 缓存显式置为空数组时返回空数组
		localStorage.setItem(keyCb, JSON.stringify([]));
		expect(readCachedSessions("/proj/d", "codebuddy-acp")).toEqual([]);
	});
});
