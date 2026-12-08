// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
	_resetClientIdCacheForTest,
	adoptClientId,
	clearLastCwdIfMatches,
	clearResumeClientId,
	getClientId,
	getResumeClientId,
	readLastCwd,
	writeLastCwd,
} from "../../web/src/chat/chat-storage.js";

afterEach(() => {
	localStorage.clear();
	sessionStorage.clear();
	window.name = "";
	_resetClientIdCacheForTest();
});

describe("chat-storage client identity / last cwd", () => {
	it("getClientId 首次生成并持久化，重复调用稳定", () => {
		const first = getClientId();
		expect(first).toBeTruthy();
		expect(getClientId()).toBe(first);
	});

	it("adoptClientId 采纳服务端 id，非法值忽略", () => {
		adoptClientId("server-client");
		expect(getClientId()).toBe("server-client");
		adoptClientId(123);
		expect(getClientId()).toBe("server-client");
	});

	it("resume client id 在首次 getClientId 时从 last-client-id 恢复，可清除", () => {
		expect(getResumeClientId()).toBeNull();
		localStorage.setItem("pi-web-last-client-id", "resume-1");
		_resetClientIdCacheForTest();
		getClientId();
		expect(getResumeClientId()).toBe("resume-1");
		clearResumeClientId();
		expect(getResumeClientId()).toBeNull();
	});

	it("last cwd 读写与条件清理", () => {
		writeLastCwd("/work/a");
		expect(readLastCwd()).toBe("/work/a");
		clearLastCwdIfMatches("/work/b");
		expect(readLastCwd()).toBe("/work/a");
		clearLastCwdIfMatches("/work/a");
		expect(readLastCwd()).toBeNull();
	});
});
