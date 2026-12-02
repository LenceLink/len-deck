import { describe, expect, it } from "vitest";
import {
	SessionDraftCache,
	emitSessionSearchResults,
	finalizeSessionSearchResults,
	persistSessionTitles,
	sessionDisplayName,
} from "../../server/domains/session-meta.js";
import type { ServerMessage, SessionSearchResult } from "../../server/protocol.js";

describe("domains/session-meta", () => {
	it("SessionDraftCache 正确处理保存、空文本删除与清理", () => {
		const cache = new SessionDraftCache();
		expect(cache.get("s1")).toBeNull();
		cache.save("s1", "hello", 1000);
		expect(cache.get("s1")).toEqual({ text: "hello", ts: 1000 });
		cache.save("s1", "", 2000);
		expect(cache.get("s1")).toBeNull();
		cache.save("s2", "world");
		expect(cache.get("s2")?.text).toBe("world");
		cache.clear();
		expect(cache.get("s2")).toBeNull();
	});

	it("sessionDisplayName 优先显式标题，其次折叠首条消息空白", () => {
		expect(sessionDisplayName("  My Title  ", "first")).toBe("My Title");
		expect(sessionDisplayName("   ", "  hello \n  world  ")).toBe("hello world");
		expect(sessionDisplayName("", "   ")).toBeUndefined();
	});

	it("finalizeSessionSearchResults 按 modified 降序排序并截断", () => {
		const list: SessionSearchResult[] = [
			{ path: "a", firstMessage: "a", messageCount: 1, modified: 10, source: "web", anchors: [] },
			{ path: "b", firstMessage: "b", messageCount: 1, modified: 30, source: "web", anchors: [] },
			{ path: "c", firstMessage: "c", messageCount: 1, modified: 20, source: "web", anchors: [] },
		];
		const out = finalizeSessionSearchResults(list, 2);
		expect(out.map((r) => r.path)).toEqual(["b", "c"]);
	});

	it("persistSessionTitles 自动去重空值与重复 key", () => {
		const calls: Array<[string, string, string]> = [];
		const store = {
			saveSessionTitle(cwd: string, key: string, title: string) {
				calls.push([cwd, key, title]);
			},
		};
		persistSessionTitles(store, "/repo", ["", "k1", "k1", undefined, " k2 "], "New Title");
		expect(calls).toEqual([
			["/repo", "k1", "New Title"],
			["/repo", "k2", "New Title"],
		]);
	});

	it("emitSessionSearchResults 发出标准消息体", () => {
		const sent: ServerMessage[] = [];
		emitSessionSearchResults((m) => sent.push(m), 42, "q", true, []);
		expect(sent).toEqual([{ type: "session_search_results", reqId: 42, query: "q", ok: true, results: [] }]);
	});
});
