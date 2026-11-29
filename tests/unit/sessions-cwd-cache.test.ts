// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from "vitest";
import { readCachedSessions, sessionsStorageKey, clearCachedSession } from "../../web/src/use-chat.js";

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

	it("readCachedSessions 在明确指定 engine 时严禁跨引擎串台兜底", () => {
		const keyAgy = sessionsStorageKey("/proj/d", "agy-acp");
		const keyCb = sessionsStorageKey("/proj/d", "codebuddy-acp");
		const sessAgy = [{ path: "/proj/d/s1.jsonl", name: "agy", firstMessage: "hello", messageCount: 1, modified: 1 }];
		localStorage.setItem(keyAgy, JSON.stringify(sessAgy));

		// 缓存不存在时不借用 agy-acp 的会话
		expect(readCachedSessions("/proj/d", "codebuddy-acp")).toEqual([]);
		// 缓存为空数组时同样返回空数组
		localStorage.setItem(keyCb, JSON.stringify([]));
		expect(readCachedSessions("/proj/d", "codebuddy-acp")).toEqual([]);
	});
});
