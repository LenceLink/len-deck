import { describe, expect, it } from "vitest";
import {
	mergeConversationsList,
	mergeProjectsList,
	mergeSearchResults,
	mergeVisibleSessions,
	type StoredConversations,
} from "../../server/multi-engine-merge.js";
import type {
	ConversationSummary,
	ElsewhereRunning,
	EngineId,
	MessageAnchor,
	ProjectSummary,
	SessionSearchResult,
	SessionSummary,
} from "../../server/protocol.js";

function makeConv(id: string, opts: Partial<ConversationSummary> = {}): ConversationSummary {
	return {
		id,
		title: id,
		cwd: "/work/demo",
		messageCount: 1,
		isStreaming: false,
		isSubagent: false,
		modified: 1000,
		...opts,
	};
}

function makeElsewhere(title: string, opts: Partial<ElsewhereRunning> = {}): ElsewhereRunning {
	return {
		title,
		cwd: "/work/demo",
		isStreaming: true,
		...opts,
	};
}

function makeSession(path: string, opts: Partial<SessionSummary> = {}): SessionSummary {
	return {
		path,
		firstMessage: path,
		messageCount: 1,
		modified: 100,
		...opts,
	};
}

function makeAnchor(timestamp: number): MessageAnchor {
	return { role: "assistant", timestamp };
}

function makeSearch(path: string, opts: Partial<SessionSearchResult> = {}): SessionSearchResult {
	return {
		...makeSession(path),
		anchors: [],
		...opts,
	};
}

describe("mergeConversationsList", () => {
	it("活动引擎优先去重，补齐缺失的 activeEngine 并忽略重复引擎", () => {
		const activeConv = makeConv("c1", { title: "from-active", modified: 100 });
		const shadowConv = makeConv("c1", { title: "from-other", modified: 999 });
		const otherConv = makeConv("c2", { title: "from-other-2", modified: 500 });

		const result = mergeConversationsList({
			activeEngine: "pi",
			// 故意不包含 activeEngine 且重复同一引擎
			allEngines: ["agy", "agy"],
			conversationsByEngine: new Map<EngineId, StoredConversations>([
				["pi", { conversations: [activeConv], activeId: "c1" }],
				["agy", { conversations: [shadowConv, otherConv], activeId: "c2" }],
			]),
		});

		expect(result.conversations.map((c) => c.title)).toEqual(["from-other-2", "from-active"]);
		expect(result.conversations.filter((c) => c.id === "c1")).toHaveLength(1);
		expect(result.conversations.find((c) => c.id === "c1")?.title).toBe("from-active");
	});

	it("后台引擎活跃态条目覆盖既有空闲条目并保持原槽位", () => {
		const activeIdle = makeConv("c1", { title: "idle", modified: 100 });
		const activeRunning = makeConv("c2", { title: "active-running", isStreaming: true, modified: 100 });
		const activePending = makeConv("c3", { title: "active-pending", modified: 100 });

		const bgQuestion = makeConv("c1", { title: "bg-question", hasQuestion: true, modified: 100 });
		const bgRunning = makeConv("c2", { title: "bg-running", isStreaming: true, modified: 100 });
		const bgPending = makeConv("c3", { title: "bg-pending", completionPending: true, modified: 100 });

		const result = mergeConversationsList({
			activeEngine: "pi",
			allEngines: ["agy"],
			conversationsByEngine: new Map<EngineId, StoredConversations>([
				["pi", { conversations: [activeIdle, activeRunning, activePending], activeId: "c1" }],
				["agy", { conversations: [bgQuestion, bgRunning, bgPending], activeId: "c1" }],
			]),
		});

		// 三个槽位：c1 被提问态替换，c2 活动引擎已流式不被后台覆盖，c3 被待确认态替换
		expect(result.conversations.map((c) => c.title)).toEqual(["bg-question", "active-running", "bg-pending"]);
	});

	it("elsewhere 补齐引擎归属并记录 discoveredConvOwners，且不修改入参对象", () => {
		const implicitEngine = makeElsewhere("else-1", { convId: "conv-1", isStreaming: true });
		const explicitEngine = makeElsewhere("else-2", { convId: "conv-2", engine: "agy", isStreaming: false });
		const noConvId = makeElsewhere("else-3", { isStreaming: false });

		const result = mergeConversationsList({
			activeEngine: "pi",
			allEngines: ["pi"],
			conversationsByEngine: new Map<EngineId, StoredConversations>([
				[
					"pi",
					{
						conversations: [],
						activeId: "",
						elsewhere: [implicitEngine, explicitEngine, noConvId],
					},
				],
			]),
		});

		expect(result.elsewhere.map((e) => e.engine)).toEqual(["pi", "agy", "pi"]);
		expect(result.discoveredConvOwners).toEqual([
			{ id: "conv-1", engine: "pi" },
			{ id: "conv-2", engine: "agy" },
		]);
		// 入参对象保持原样，没有被写入 engine 字段
		expect(implicitEngine.engine).toBeUndefined();
	});

	it("peerRunning 按 id / sessionId / sessionFile 就地翻转空闲条目且不污染原对象", () => {
		const byId = makeConv("local-by-id", { sessionId: "sid-id", sessionFile: "/tmp/a.jsonl", modified: 900 });
		const bySession = makeConv("local-by-sid", {
			sessionId: "shared-session",
			sessionFile: "/tmp/b.jsonl",
			modified: 800,
		});
		const byFile = makeConv("local-by-file", {
			sessionId: "sid-file",
			sessionFile: "/tmp/dir/../shared.jsonl",
			modified: 700,
		});
		const alreadyRunning = makeConv("local-running", {
			sessionId: "sid-run",
			sessionFile: "/tmp/run.jsonl",
			isStreaming: true,
			modified: 600,
		});

		const peerById = makeConv("local-by-id", { engine: "agy", title: "peer-by-id", isStreaming: true });
		const peerBySession = makeConv("peer-by-sid", {
			engine: "agy",
			sessionId: "shared-session",
			title: "peer-by-session",
			isStreaming: true,
		});
		const peerByFile = makeConv("peer-by-file", {
			engine: "claude",
			sessionFile: "/tmp/shared.jsonl",
			title: "peer-by-file",
			isStreaming: true,
		});
		const peerAlready = makeConv("local-running", { engine: "agy", title: "peer-over-running", isStreaming: true });
		const peerNew = makeConv("peer-new", { engine: "agy", title: "peer-new", isStreaming: true, modified: 500 });
		const peerNoEngine = makeConv("peer-no-engine", { title: "peer-no-engine", isStreaming: true });

		const result = mergeConversationsList({
			activeEngine: "pi",
			allEngines: ["pi"],
			conversationsByEngine: new Map<EngineId, StoredConversations>([
				["pi", { conversations: [byId, bySession, byFile, alreadyRunning], activeId: byId.id }],
			]),
			peerRunning: [peerById, peerBySession, peerByFile, peerAlready, peerNew, peerNoEngine],
		});

		const resultById = result.conversations.find((c) => c.id === "local-by-id");
		const resultBySession = result.conversations.find((c) => c.id === "local-by-sid");
		const resultByFile = result.conversations.find((c) => c.id === "local-by-file");
		const resultRunning = result.conversations.find((c) => c.id === "local-running");

		// 三个本地空闲条目被就地翻为运行态并同步 rowKind="open"，保留本地标题与身份
		expect(resultById?.isStreaming).toBe(true);
		expect(resultById?.rowKind).toBe("open");
		expect(resultById?.title).toBe("local-by-id");
		expect(resultBySession?.isStreaming).toBe(true);
		expect(resultBySession?.rowKind).toBe("open");
		expect(resultBySession?.title).toBe("local-by-sid");
		expect(resultByFile?.isStreaming).toBe(true);
		expect(resultByFile?.rowKind).toBe("open");
		expect(resultByFile?.title).toBe("local-by-file");
		// 已处于流式态的本地条目不被对端对象替换
		expect(resultRunning?.title).toBe("local-running");
		expect(resultRunning?.isStreaming).toBe(true);
		// 原入参对象未被修改
		expect(byId.isStreaming).toBe(false);
		expect(bySession.isStreaming).toBe(false);
		expect(byFile.isStreaming).toBe(false);
		// 新增对端条目保留并记录归属；无 engine 的条目被跳过
		expect(result.conversations.find((c) => c.id === "peer-new")?.engine).toBe("agy");
		expect(result.conversations.some((c) => c.id === "peer-no-engine")).toBe(false);
		expect(result.discoveredConvOwners).toEqual([{ id: "peer-new", engine: "agy" }]);
	});

	it("shouldSkipPeerEngine 过滤对端条目，covered 防止与 elsewhere 或已追加条目重复", () => {
		const skippedLocal = makeConv("skipped-local", { sessionId: "sid-skip", modified: 900 });
		const elsewhereItem = makeElsewhere("elsewhere-1", {
			convId: "elsewhere-conv",
			sessionFile: "/tmp/elsewhere.jsonl",
			modified: 800,
		});

		const skippedPeer = makeConv("skipped-local", { engine: "pi", isStreaming: true });
		const coveredByConvId = makeConv("elsewhere-conv", { engine: "agy", isStreaming: true });
		const coveredByFile = makeConv("peer-other-id", {
			engine: "agy",
			sessionFile: "/tmp/elsewhere.jsonl",
			isStreaming: true,
		});
		const newPeer = makeConv("new-peer", { engine: "claude", isStreaming: true, modified: 500 });
		const duplicatePeer = makeConv("new-peer", { engine: "claude", isStreaming: true, modified: 400 });

		const result = mergeConversationsList({
			activeEngine: "pi",
			allEngines: ["pi"],
			conversationsByEngine: new Map<EngineId, StoredConversations>([
				["pi", { conversations: [skippedLocal], activeId: skippedLocal.id, elsewhere: [elsewhereItem] }],
			]),
			peerRunning: [skippedPeer, coveredByConvId, coveredByFile, newPeer, duplicatePeer],
			shouldSkipPeerEngine: (engine) => engine === "pi",
		});

		// 被策略跳过的引擎既不翻转本地条目也不追加
		expect(result.conversations.find((c) => c.id === "skipped-local")?.isStreaming).toBe(false);
		// 被 elsewhere 的 convId / 文件覆盖的对端条目不追加
		expect(result.conversations.some((c) => c.id === "elsewhere-conv")).toBe(false);
		expect(result.conversations.some((c) => c.id === "peer-other-id")).toBe(false);
		// 同 id 对端条目只追加一次
		expect(result.conversations.filter((c) => c.id === "new-peer")).toHaveLength(1);
		expect(result.discoveredConvOwners).toEqual([
			{ id: "elsewhere-conv", engine: "pi" },
			{ id: "new-peer", engine: "claude" },
		]);
	});

	it("最终按置顶优先、修改时间降序排序", () => {
		const result = mergeConversationsList({
			activeEngine: "pi",
			allEngines: ["pi"],
			conversationsByEngine: new Map<EngineId, StoredConversations>([
				[
					"pi",
					{
						conversations: [
							makeConv("plain-new", { modified: 800 }),
							makeConv("pinned-old", { pinned: true, modified: 100 }),
							makeConv("plain-old", { modified: 500 }),
							makeConv("pinned-new", { pinned: true, modified: 300 }),
						],
						activeId: "plain-new",
					},
				],
			]),
		});

		expect(result.conversations.map((c) => c.id)).toEqual(["pinned-new", "pinned-old", "plain-new", "plain-old"]);
	});
});

describe("mergeProjectsList", () => {
	it("多引擎同路径取最大 lastUsed、保留 sandbox 并过滤 removedProjects 墓碑", () => {
		const sandbox = {
			id: "sbx-1",
			name: "Sandbox",
			path: "/work/b",
			ephemeral: false,
			createdAt: 50,
		};
		const projectsByEngine = new Map<EngineId, readonly ProjectSummary[]>([
			[
				"pi",
				[
					{ path: "/work/a", lastUsed: 100 },
					{ path: "/work/b", lastUsed: 500, sandbox },
				],
			],
			[
				"agy",
				[
					{ path: "/work/a/", lastUsed: 300 },
					{ path: "/work/c", lastUsed: 200 },
				],
			],
		]);

		const merged = mergeProjectsList(projectsByEngine, ["/work/c"]);

		expect(merged.map((p) => p.path)).toEqual(["/work/b", "/work/a"]);
		expect(merged.find((p) => p.path === "/work/a")?.lastUsed).toBe(300);
		expect(merged.find((p) => p.path === "/work/b")?.sandbox).toEqual(sandbox);
		expect(merged.some((p) => p.path === "/work/c")).toBe(false);
		// 未传墓碑列表时同样合并，并保留全部项目
		const withoutRemoved = mergeProjectsList(projectsByEngine);
		expect(withoutRemoved.map((p) => p.path)).toEqual(["/work/b", "/work/a", "/work/c"]);
	});
});

describe("mergeVisibleSessions", () => {
	it("未传映射或映射无变化时保持原顺序浅拷贝透传", () => {
		const sessions = [
			makeSession("/s/old.jsonl", { sessionId: "s1", engine: "pi", modified: 10 }),
			makeSession("/s/new.jsonl", { sessionId: "s2", engine: "agy", modified: 100 }),
		];

		const noMapper = mergeVisibleSessions(sessions);
		expect(noMapper.map((s) => s.sessionId)).toEqual(["s1", "s2"]);
		expect(noMapper).not.toBe(sessions);

		const identity = mergeVisibleSessions(sessions, (engine) => engine);
		expect(identity.map((s) => s.sessionId)).toEqual(["s1", "s2"]);
		expect(identity).not.toBe(sessions);
	});

	it("引擎委托时优先保留原生目标引擎条目并去重，按 pinned + modified 排序且不修改入参", () => {
		const sourceNative = makeSession("/s/a.jsonl", {
			sessionId: "same-1",
			engine: "agy",
			name: "source",
			modified: 200,
		});
		const nativeTarget = makeSession("/s/a.jsonl", {
			sessionId: "same-1",
			engine: "agy-acp",
			name: "native",
			modified: 100,
		});
		const quickSource = makeSession("/s/b.jsonl", {
			sessionId: "same-2",
			engine: "agy-quick",
			name: "quick",
			modified: 50,
		});
		const sourceSame2 = makeSession("/s/b.jsonl", {
			sessionId: "same-2",
			engine: "agy",
			name: "source-2",
			modified: 300,
		});
		const pinnedOther = makeSession("/s/c.jsonl", {
			sessionId: "other-1",
			engine: "pi",
			name: "pinned",
			pinned: true,
			modified: 400,
		});
		const retargetedNew = makeSession("/s/d.jsonl", {
			sessionId: "new-1",
			engine: "agy",
			name: "retargeted",
			modified: 500,
		});
		const duplicatedOther = makeSession("/s/c.jsonl", {
			sessionId: "other-1",
			engine: "pi",
			name: "pinned-dup",
			modified: 450,
		});

		const sessions = [
			sourceNative,
			nativeTarget,
			quickSource,
			sourceSame2,
			pinnedOther,
			retargetedNew,
			duplicatedOther,
		];
		const originalOrder = sessions.map((s) => s.sessionId);

		const result = mergeVisibleSessions(sessions, (engine) =>
			engine === "agy" || engine === "agy-quick" ? "agy-acp" : engine,
		);

		// 原生目标引擎条目胜出，sourceNative 被去重
		const same1 = result.filter((s) => s.sessionId === "same-1");
		expect(same1).toHaveLength(1);
		expect(same1[0]?.name).toBe("native");
		expect(same1[0]?.engine).toBe("agy-acp");

		// 两个被重标到 agy-acp 的副本按会话身份去重（同级保持原顺序，先出现的 quick 保留）
		const same2 = result.filter((s) => s.sessionId === "same-2");
		expect(same2).toHaveLength(1);
		expect(same2[0]?.name).toBe("quick");
		expect(same2[0]?.engine).toBe("agy-acp");

		// 未受影响引擎的条目不去重，保留引擎与内容
		expect(result.filter((s) => s.sessionId === "other-1")).toHaveLength(2);
		expect(result.find((s) => s.name === "pinned")?.engine).toBe("pi");

		// 被重标条目以新对象产出
		const retargeted = result.find((s) => s.sessionId === "new-1");
		expect(retargeted?.engine).toBe("agy-acp");
		expect(retargeted).not.toBe(retargetedNew);

		// 排序：置顶优先，其次 modified 降序（pinned 400 在 500 前）
		const titles = result.map((s) => s.name);
		expect(titles[0]).toBe("pinned");
		expect(titles.slice(1)).toEqual(["retargeted", "pinned-dup", "native", "quick"]);

		// 入参对象与数组顺序未被修改
		expect(retargetedNew.engine).toBe("agy");
		expect(sourceNative.engine).toBe("agy");
		expect(sessions.map((s) => s.sessionId)).toEqual(originalOrder);
	});

	it("多存储组同时委托到不同目标引擎时按目标引擎独立去重，不跨目标引擎误删", () => {
		const groupA = makeSession("/s/shared.jsonl", { sessionId: "same-key", engine: "agy", modified: 200 });
		const groupB = makeSession("/s/shared.jsonl", { sessionId: "same-key", engine: "claude", modified: 100 });
		const result = mergeVisibleSessions([groupA, groupB], (engine) => {
			if (engine === "agy") return "agy-acp";
			if (engine === "claude") return "codex";
			return engine;
		});
		expect(result.map((s) => s.engine)).toEqual(["agy-acp", "codex"]);
	});
});

describe("mergeSearchResults", () => {
	it("跨引擎同会话身份去重，活动引擎覆盖非活动引擎并继承锚点", () => {
		const live = [
			// 非活动引擎先出现且带锚点，随后活动引擎副本无锚点 -> 活动引擎胜出并继承锚点
			makeSearch("/s/1.jsonl", {
				sessionId: "sid-1",
				engine: "agy",
				name: "from-agy",
				modified: 100,
				anchors: [makeAnchor(10)],
			}),
			makeSearch("/s/1.jsonl", {
				sessionId: "sid-1",
				engine: "pi",
				name: "from-pi",
				modified: 200,
				anchors: [],
			}),
			// 活动引擎先出现但无锚点，非活动引擎只补锚点不改归属
			makeSearch("/s/2.jsonl", {
				sessionId: "sid-2",
				engine: "pi",
				name: "pi-no-anchor",
				modified: 300,
				anchors: [],
			}),
			makeSearch("/s/2.jsonl", {
				sessionId: "sid-2",
				engine: "agy",
				name: "agy-with-anchor",
				modified: 250,
				anchors: [makeAnchor(20)],
			}),
			// 无 sessionId 时按路径去重
			makeSearch("/s/path-only.jsonl", {
				engine: "agy",
				name: "path-agy",
				modified: 120,
				anchors: [],
			}),
		];
		const indexed = [
			makeSearch("/s/path-only.jsonl", {
				engine: "pi",
				name: "path-pi",
				modified: 180,
				anchors: [makeAnchor(30)],
			}),
			// live 与 indexed 跨存储组去重：活动引擎副本覆盖并继承 live 锚点
			makeSearch("/s/4.jsonl", {
				sessionId: "sid-4",
				engine: "pi",
				name: "indexed-pi",
				modified: 400,
				anchors: [],
			}),
			makeSearch("/s/5.jsonl", {
				sessionId: "sid-5",
				engine: "agy",
				name: "indexed-agy",
				modified: 50,
				anchors: [],
			}),
		];
		live.push(
			makeSearch("/s/4.jsonl", {
				sessionId: "sid-4",
				engine: "agy",
				name: "live-agy",
				modified: 350,
				anchors: [makeAnchor(40)],
			}),
		);

		const result = mergeSearchResults(live, indexed, "pi");

		expect(result).toHaveLength(5);

		const one = result.find((r) => r.sessionId === "sid-1");
		expect(one?.engine).toBe("pi");
		expect(one?.name).toBe("from-pi");
		expect(one?.anchors).toEqual([makeAnchor(10)]);

		const two = result.find((r) => r.sessionId === "sid-2");
		expect(two?.engine).toBe("pi");
		expect(two?.name).toBe("pi-no-anchor");
		expect(two?.anchors).toEqual([makeAnchor(20)]);

		const pathOnly = result.find((r) => r.path === "/s/path-only.jsonl");
		expect(pathOnly?.engine).toBe("pi");
		expect(pathOnly?.name).toBe("path-pi");
		expect(pathOnly?.anchors).toEqual([makeAnchor(30)]);

		const four = result.find((r) => r.sessionId === "sid-4");
		expect(four?.engine).toBe("pi");
		expect(four?.name).toBe("indexed-pi");
		expect(four?.anchors).toEqual([makeAnchor(40)]);

		// 按 modified 降序
		expect(result.map((r) => r.sessionId ?? r.path)).toEqual([
			"sid-4",
			"sid-2",
			"sid-1",
			"/s/path-only.jsonl",
			"sid-5",
		]);
	});

	it("非活动引擎副本在已有副本无锚点时仅补齐锚点，不改归属", () => {
		const live = [
			makeSearch("/s/6.jsonl", {
				sessionId: "sid-6",
				engine: "agy",
				name: "agy-first",
				modified: 100,
				anchors: [],
			}),
			makeSearch("/s/6.jsonl", {
				sessionId: "sid-6",
				engine: "claude",
				name: "claude-second",
				modified: 200,
				anchors: [makeAnchor(60)],
			}),
		];

		const result = mergeSearchResults(live, [], "pi");

		expect(result).toHaveLength(1);
		expect(result[0]?.engine).toBe("agy");
		expect(result[0]?.name).toBe("agy-first");
		expect(result[0]?.anchors).toEqual([makeAnchor(60)]);
	});
});
