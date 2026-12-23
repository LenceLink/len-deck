import { describe, expect, it, vi } from "vitest";
import {
	ENGINE_CATALOG,
	ENGINE_IDS,
	engineRequiresProbe,
	engineSupportsElsewhere,
	getEngineMeta,
	getFallbackAttachEngine,
	getNativeCliHostEngine,
	getTakeoverHostEngine,
	resolveStorageGroupDelegate,
	selectBackgroundMountEngines,
} from "../../server/engine-catalog.js";
import { EngineRoutingTable } from "../../server/domains/engine-routing-table.js";
import { normalizePathKey } from "../../server/client-state.js";
import type { EngineId } from "../../server/protocol.js";

/** 目录元数据期望值：逐引擎写死，防止新增/改动引擎时漏填或错填。 */
const EXPECTED_META: Record<
	EngineId,
	{
		storageGroup: string | null;
		storageGroupPriority: number;
		storageGroupDelegateWhenHidden: boolean;
		mountPriority: number;
		supportsElsewhere: boolean;
		alwaysInstalled: boolean;
		hostsNativeCli: boolean;
		supportsTakeover: boolean;
	}
> = {
	pi: {
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: true,
		alwaysInstalled: true,
		hostsNativeCli: true,
		supportsTakeover: true,
	},
	dsh: {
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	claude: {
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	codex: {
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	agy: {
		storageGroup: "agy",
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: true,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	"agy-acp": {
		storageGroup: "agy",
		storageGroupPriority: 1,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	"agy-quick": {
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 1,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	"agy-q": {
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 1,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	durable: {
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	"codebuddy-acp": {
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	"qoder-acp": {
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	"cursor-acp": {
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
};

describe("ENGINE_CATALOG 声明式元数据与查询辅助函数", () => {
	it("每个引擎都具备完整的 7 项元数据且取值符合声明", () => {
		for (const id of ENGINE_IDS) {
			const meta = getEngineMeta(id);
			expect(meta).toBe(ENGINE_CATALOG[id]);
			expect({
				storageGroup: meta.storageGroup,
				storageGroupPriority: meta.storageGroupPriority,
				storageGroupDelegateWhenHidden: meta.storageGroupDelegateWhenHidden,
				mountPriority: meta.mountPriority,
				supportsElsewhere: meta.supportsElsewhere,
				alwaysInstalled: meta.alwaysInstalled,
				hostsNativeCli: meta.hostsNativeCli,
				supportsTakeover: meta.supportsTakeover,
			}).toEqual(EXPECTED_META[id]);
		}
		expect(Object.keys(EXPECTED_META).sort()).toEqual([...ENGINE_IDS].sort());
	});

	it("宿主引擎与能力查询从目录元数据推导", () => {
		expect(getNativeCliHostEngine()).toBe("pi");
		expect(getTakeoverHostEngine()).toBe("pi");
		expect(getFallbackAttachEngine()).toBe("pi");
		for (const id of ENGINE_IDS) {
			expect(engineRequiresProbe(id)).toBe(id !== "pi");
			expect(engineSupportsElsewhere(id)).toBe(id === "pi");
		}
	});
});

describe("selectBackgroundMountEngines", () => {
	it("默认排除活动引擎与同组低优先级分支（agy-acp），保持其余相对顺序且极简引擎排末尾", () => {
		expect(selectBackgroundMountEngines(ENGINE_IDS, "pi", new Set())).toEqual([
			"dsh",
			"claude",
			"codex",
			"agy",
			"durable",
			"codebuddy-acp",
			"qoder-acp",
			"cursor-acp",
			"agy-quick",
			"agy-q",
		]);
	});

	it("active=agy-acp 时跳过同组 agy，保留其他引擎", () => {
		const result = selectBackgroundMountEngines(ENGINE_IDS, "agy-acp", new Set());
		expect(result).not.toContain("agy-acp");
		expect(result).not.toContain("agy");
		expect(result).toEqual([
			"pi",
			"dsh",
			"claude",
			"codex",
			"durable",
			"codebuddy-acp",
			"qoder-acp",
			"cursor-acp",
			"agy-quick",
			"agy-q",
		]);
	});

	it("active=agy 时同样跳过同组 agy-acp", () => {
		const result = selectBackgroundMountEngines(ENGINE_IDS, "agy", new Set());
		expect(result).not.toContain("agy");
		expect(result).not.toContain("agy-acp");
		expect(result.slice(-2)).toEqual(["agy-quick", "agy-q"]);
	});

	it("隐藏 agy 时保留 agy-acp 承接同组存储", () => {
		const result = selectBackgroundMountEngines(ENGINE_IDS, "pi", new Set(["agy"]));
		expect(result).toContain("agy-acp");
		expect(result).not.toContain("agy");
		expect(result.indexOf("agy-acp")).toBeLessThan(result.indexOf("durable"));
	});

	it("跳过被隐藏的任意引擎", () => {
		const result = selectBackgroundMountEngines(ENGINE_IDS, "pi", new Set(["dsh", "codex", "agy-quick"]));
		expect(result).not.toContain("dsh");
		expect(result).not.toContain("codex");
		expect(result).not.toContain("agy-quick");
		expect(result).toContain("agy-q");
	});

	it("mountPriority 升序稳定排序：同优先级保持传入顺序", () => {
		const result = selectBackgroundMountEngines(["agy-q", "pi", "agy-quick", "dsh"], "pi", new Set());
		expect(result).toEqual(["dsh", "agy-q", "agy-quick"]);
	});
});

describe("resolveStorageGroupDelegate", () => {
	it("隐藏 agy 时委托给同组 agy-acp", () => {
		expect(resolveStorageGroupDelegate("agy", "pi", new Set(["agy"]))).toBe("agy-acp");
	});

	it("活动引擎即使被隐藏也不委托", () => {
		expect(resolveStorageGroupDelegate("agy", "agy", new Set(["agy"]))).toBe("agy");
	});

	it("同组全部隐藏时原样返回", () => {
		expect(resolveStorageGroupDelegate("agy", "pi", new Set(["agy", "agy-acp"]))).toBe("agy");
	});

	it("无存储组或未隐藏的引擎不委托", () => {
		expect(resolveStorageGroupDelegate("dsh", "pi", new Set(["dsh"]))).toBe("dsh");
		expect(resolveStorageGroupDelegate("agy", "pi", new Set())).toBe("agy");
	});

	it("默认隐藏 agy-acp 时绝不反向委托给 agy（保持单向委托与默认隐藏语义）", () => {
		expect(resolveStorageGroupDelegate("agy-acp", "pi", new Set(["agy-acp", "agy-quick"]))).toBe("agy-acp");
		expect(resolveStorageGroupDelegate("agy-acp", "pi", new Set(["agy-acp"]), ["agy-acp", "agy"])).toBe("agy-acp");
	});

	it("availableEngines 限定替代候选范围", () => {
		expect(resolveStorageGroupDelegate("agy", "pi", new Set(["agy"]), ["agy"])).toBe("agy");
		expect(resolveStorageGroupDelegate("agy", "pi", new Set(["agy"]), ["agy", "agy-acp"])).toBe("agy-acp");
	});

	it("未知/历史残留引擎 ID 在所有元数据辅助函数中安全降级不抛异常", () => {
		const bogus = "legacy-unknown-engine" as EngineId;
		expect(engineRequiresProbe(bogus)).toBe(true);
		expect(engineSupportsElsewhere(bogus)).toBe(false);
		expect(resolveStorageGroupDelegate(bogus, "pi", new Set([bogus]))).toBe(bogus);
		expect(selectBackgroundMountEngines(["pi", bogus, "dsh"], "pi", new Set())).toEqual(["dsh"]);
		expect(selectBackgroundMountEngines(["pi", "dsh"], bogus, new Set())).toEqual(["pi", "dsh"]);
	});
});

describe("EngineRoutingTable", () => {
	it("replaceEngineConversations 清理旧条目并同步重建 nativeCliConvIds", () => {
		const table = new EngineRoutingTable();
		table.replaceEngineConversations("pi", [{ id: "c1" }, { id: "c2", nativeCli: true }]);
		expect(table.getRawConversationEngine("c1")).toBe("pi");
		expect(table.getRawConversationEngine("c2")).toBe("pi");
		expect(table.isNativeCliConversation("c1")).toBe(false);
		expect(table.isNativeCliConversation("c2")).toBe(true);

		// 同一引擎再次替换：旧归属与旧原生 CLI 标记一并清除
		table.replaceEngineConversations("pi", [{ id: "c3", nativeCli: true }]);
		expect(table.getRawConversationEngine("c1")).toBeUndefined();
		expect(table.getRawConversationEngine("c2")).toBeUndefined();
		expect(table.getRawConversationEngine("c3")).toBe("pi");
		expect(table.isNativeCliConversation("c2")).toBe(false);
		expect(table.isNativeCliConversation("c3")).toBe(true);

		// 非原生 CLI 宿主替换只影响自身对话，不清空 pi 的 nativeCliConvIds
		table.replaceEngineConversations("dsh", [{ id: "d1" }]);
		expect(table.getRawConversationEngine("d1")).toBe("dsh");
		expect(table.isNativeCliConversation("c3")).toBe(true);
		table.replaceEngineConversations("dsh", [{ id: "d2" }]);
		expect(table.getRawConversationEngine("d1")).toBeUndefined();
		expect(table.getRawConversationEngine("d2")).toBe("dsh");
		expect(table.isNativeCliConversation("c3")).toBe(true);
	});

	it("registerConversationOwner 登记单条归属且空 ID 被忽略", () => {
		const table = new EngineRoutingTable();
		table.registerConversationOwner("peer-conv", "codex");
		expect(table.getRawConversationEngine("peer-conv")).toBe("codex");
		table.registerConversationOwner("", "codex");
		expect(table.getRawConversationEngine("")).toBeUndefined();
	});

	it("rememberSessionEngine 冲突时以活动引擎优先，否则保留原归属", () => {
		const table = new EngineRoutingTable();
		table.rememberSessionEngine("sess-1", "agy", "pi");
		// 非活动引擎写入冲突归属：保留原 agy
		table.rememberSessionEngine("sess-1", "agy-acp", "pi");
		expect(table.resolveSessionEngine("", { sessionId: "sess-1", activeEngine: "pi" })).toBe("agy");
		// 活动引擎写入：覆盖为活动引擎
		table.rememberSessionEngine("sess-1", "pi", "pi");
		expect(table.resolveSessionEngine("", { sessionId: "sess-1", activeEngine: "pi" })).toBe("pi");
		// 空键直接忽略
		table.rememberSessionEngine(undefined, "dsh", "pi");
		table.rememberSessionEngine("", "dsh", "pi");
		expect(table.resolveSessionEngine("", { activeEngine: "pi" })).toBeUndefined();
	});

	it("recordEngineSessions 批量记录路径键与 sessionId，并同步 nativeCliSessionKeys 增删", () => {
		const table = new EngineRoutingTable();
		const rawPath = "/tmp/sessions/./s1.jsonl";
		const canonicalPath = "/tmp/sessions/s1.jsonl";
		table.recordEngineSessions("pi", [{ path: rawPath, sessionId: "sid-1", nativeCli: true }], "pi");
		expect(table.resolveSessionEngine(canonicalPath, { activeEngine: "pi" })).toBe("pi");
		expect(table.resolveSessionEngine("/other.jsonl", { sessionId: "sid-1", activeEngine: "pi" })).toBe("pi");
		expect(table.isNativeCliSession(canonicalPath)).toBe(true);
		expect(table.isNativeCliSession("/other.jsonl", "sid-1")).toBe(true);

		// nativeCli=false 时从集合中删除路径键与 sessionId
		table.recordEngineSessions("pi", [{ path: rawPath, sessionId: "sid-1", nativeCli: false }], "pi");
		expect(table.isNativeCliSession(canonicalPath)).toBe(false);
		expect(table.isNativeCliSession("/other.jsonl", "sid-1")).toBe(false);
	});

	it("非原生 CLI 宿主引擎不维护 nativeCliSessionKeys", () => {
		const table = new EngineRoutingTable();
		table.recordEngineSessions("dsh", [{ path: "/tmp/sessions/d1.jsonl", sessionId: "dsh-1", nativeCli: true }], "pi");
		expect(table.isNativeCliSession("/tmp/sessions/d1.jsonl", "dsh-1")).toBe(false);
		expect(table.resolveSessionEngine("/tmp/sessions/d1.jsonl", { activeEngine: "pi" })).toBe("dsh");
	});

	it("recordVisibleSessions 写回归并引擎并遵守活动引擎冲突优先规则", () => {
		const table = new EngineRoutingTable();
		table.recordVisibleSessions(
			[
				{ path: "/tmp/sessions/v1.jsonl", sessionId: "v-1", engine: "agy" },
				{ path: "/tmp/sessions/v2.jsonl", sessionId: "v-2" },
			],
			"pi",
		);
		expect(table.resolveSessionEngine("/tmp/sessions/v1.jsonl", { activeEngine: "pi" })).toBe("agy");
		expect(table.resolveSessionEngine("/other.jsonl", { sessionId: "v-2", activeEngine: "pi" })).toBeUndefined();
		// 非活动引擎的可见条目冲突不覆盖原归属
		table.recordVisibleSessions([{ path: "/tmp/sessions/v1.jsonl", engine: "dsh" }], "pi");
		expect(table.resolveSessionEngine("/tmp/sessions/v1.jsonl", { activeEngine: "pi" })).toBe("agy");
		// 活动引擎的可见条目冲突覆盖原归属
		table.recordVisibleSessions([{ path: "/tmp/sessions/v1.jsonl", engine: "dsh" }], "dsh");
		expect(table.resolveSessionEngine("/tmp/sessions/v1.jsonl", { activeEngine: "dsh" })).toBe("dsh");
	});

	it("resolveSessionEngine 按 explicit → 路径键 → sessionId → fallback 顺序解析", () => {
		const table = new EngineRoutingTable();
		table.recordEngineSessions("dsh", [{ path: "/tmp/sessions/p1.jsonl", sessionId: "sid-p" }], "pi");
		table.recordEngineSessions("claude", [{ path: "/tmp/sessions/p2.jsonl", sessionId: "sid-p" }], "pi");
		const fallbackResolve = vi.fn((_path: string, _sessionId?: string) => "codex" as EngineId);

		// explicit 合法值最优先（即使非法值回落到路径键）
		expect(table.resolveSessionEngine("/tmp/sessions/p1.jsonl", { activeEngine: "pi", explicit: "claude" })).toBe(
			"claude",
		);
		expect(table.resolveSessionEngine("/tmp/sessions/p1.jsonl", { activeEngine: "pi", explicit: "bogus" })).toBe("dsh");
		// 路径键优先于 sessionId
		expect(
			table.resolveSessionEngine("/tmp/sessions/p1.jsonl", {
				sessionId: "sid-p",
				activeEngine: "pi",
				fallbackResolve,
			}),
		).toBe("dsh");
		// 路径未命中时查 sessionId（这里 p2 的 sessionId 被 dsh 先占用，未覆盖则仍为 dsh）
		expect(table.resolveSessionEngine("/tmp/sessions/unknown.jsonl", { sessionId: "sid-p", activeEngine: "pi" })).toBe(
			"dsh",
		);
		// 均未命中时调用 fallbackResolve 并透传参数
		expect(
			table.resolveSessionEngine("/tmp/sessions/unknown.jsonl", {
				sessionId: "sid-x",
				activeEngine: "pi",
				fallbackResolve,
			}),
		).toBe("codex");
		expect(fallbackResolve).toHaveBeenCalledWith("/tmp/sessions/unknown.jsonl", "sid-x");
		// 全部缺失返回 undefined
		expect(table.resolveSessionEngine("/tmp/sessions/none.jsonl", { activeEngine: "pi" })).toBeUndefined();
	});

	it("resolveSessionEngine 最终结果统一经存储组委托映射（含 explicit 与 fallback）", () => {
		const table = new EngineRoutingTable();
		const agyPath = "/tmp/sessions/agy.jsonl";
		table.rememberSessionEngine(normalizePathKey(agyPath), "agy", "pi");
		table.rememberSessionEngine("agy-sid", "agy", "pi");
		const hidden = new Set(["agy"]);

		expect(table.resolveSessionEngine(agyPath, { activeEngine: "pi", hiddenEngines: hidden })).toBe("agy-acp");
		expect(
			table.resolveSessionEngine("/other.jsonl", { sessionId: "agy-sid", activeEngine: "pi", hiddenEngines: hidden }),
		).toBe("agy-acp");
		expect(
			table.resolveSessionEngine("/none.jsonl", {
				activeEngine: "pi",
				hiddenEngines: hidden,
				explicit: "agy",
			}),
		).toBe("agy-acp");
		expect(
			table.resolveSessionEngine("/none.jsonl", {
				activeEngine: "pi",
				hiddenEngines: hidden,
				fallbackResolve: () => "agy",
			}),
		).toBe("agy-acp");
		// 活动引擎为 agy 时不委托
		expect(table.resolveSessionEngine(agyPath, { activeEngine: "agy", hiddenEngines: hidden })).toBe("agy");
		// availableEngines 限定无可用替代时不委托
		expect(
			table.resolveSessionEngine(agyPath, { activeEngine: "pi", hiddenEngines: hidden, availableEngines: ["agy"] }),
		).toBe("agy");
	});

	it("resolveConversationEngine 优先 explicit，其次归属表，并应用存储组委托", () => {
		const table = new EngineRoutingTable();
		table.registerConversationOwner("conv-1", "agy");
		expect(table.resolveConversationEngine("conv-1", { activeEngine: "pi" })).toBe("agy");
		expect(table.resolveConversationEngine("conv-1", { activeEngine: "pi", explicit: "codex" })).toBe("codex");
		expect(table.resolveConversationEngine("conv-1", { activeEngine: "pi", explicit: "bogus" })).toBe("agy");
		expect(table.resolveConversationEngine("missing", { activeEngine: "pi" })).toBeUndefined();
		const hidden = new Set(["agy"]);
		expect(table.resolveConversationEngine("conv-1", { activeEngine: "pi", hiddenEngines: hidden })).toBe("agy-acp");
		expect(table.resolveConversationEngine("conv-1", { activeEngine: "agy", hiddenEngines: hidden })).toBe("agy");
		expect(
			table.resolveConversationEngine("conv-1", {
				activeEngine: "pi",
				hiddenEngines: hidden,
				availableEngines: ["agy"],
			}),
		).toBe("agy");
	});

	it("isNativeCliSession 同时检查归一化路径键与 sessionId 任一命中", () => {
		const table = new EngineRoutingTable();
		table.recordEngineSessions("pi", [{ path: "/tmp/sessions/n1.jsonl", sessionId: "n-1", nativeCli: true }], "pi");
		expect(table.isNativeCliSession("/tmp/sessions/./n1.jsonl")).toBe(true);
		expect(table.isNativeCliSession("/other.jsonl", "n-1")).toBe(true);
		expect(table.isNativeCliSession("/other.jsonl", "nope")).toBe(false);
		expect(table.isNativeCliSession("")).toBe(false);
	});

	it("clear() 一次性清空 4 组内部状态", () => {
		const table = new EngineRoutingTable();
		table.replaceEngineConversations("pi", [{ id: "conv-1", nativeCli: true }]);
		table.registerConversationOwner("conv-2", "codex");
		const sessionPath = "/tmp/sessions/clear.jsonl";
		table.rememberSessionEngine(normalizePathKey(sessionPath), "dsh", "pi");
		table.recordEngineSessions("pi", [{ path: "/tmp/sessions/c1.jsonl", sessionId: "c-1", nativeCli: true }], "pi");
		expect(table.isNativeCliConversation("conv-1")).toBe(true);
		expect(table.isNativeCliSession("/tmp/sessions/c1.jsonl", "c-1")).toBe(true);

		table.clear();
		expect(table.getRawConversationEngine("conv-1")).toBeUndefined();
		expect(table.getRawConversationEngine("conv-2")).toBeUndefined();
		expect(table.resolveConversationEngine("conv-1", { activeEngine: "pi" })).toBeUndefined();
		expect(table.resolveSessionEngine(sessionPath, { activeEngine: "pi" })).toBeUndefined();
		expect(
			table.resolveSessionEngine("/tmp/sessions/c1.jsonl", { sessionId: "c-1", activeEngine: "pi" }),
		).toBeUndefined();
		expect(table.isNativeCliConversation("conv-1")).toBe(false);
		expect(table.isNativeCliSession("/tmp/sessions/c1.jsonl", "c-1")).toBe(false);
	});
});
