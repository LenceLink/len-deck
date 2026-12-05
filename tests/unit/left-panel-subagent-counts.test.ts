import { describe, expect, it } from "vitest";
import type { ConversationSummary } from "../../web/src/types";
import {
	countFinishedSubagents,
	countRunningSubagentDescendants,
	countScopeSubagents,
} from "../../web/src/components/left-panel/subagent-counts";

/** 构造最小会话摘要，只填计数逻辑关心的字段 */
function conv(id: string, extra: Partial<ConversationSummary> = {}): ConversationSummary {
	return { id, ...extra } as ConversationSummary;
}

describe("left-panel 子代理计数", () => {
	const tree = [
		conv("root", { isSubagent: true }),
		conv("child", { parentId: "root", isSubagent: true, isStreaming: true }),
		conv("grand", { parentId: "child", isSubagent: true }),
		conv("other", { isSubagent: true, isStreaming: true }),
		conv("plain", {}),
	];

	it("无 scopeId 时：finished 只数非流式子代理且排除当前会话", () => {
		expect(countFinishedSubagents(tree, undefined, undefined)).toBe(2);
		expect(countFinishedSubagents(tree, undefined, "grand")).toBe(1);
	});

	it("有 scopeId 时：只数该子树的子代理，scope 自身按其 isSubagent 计入", () => {
		expect(countScopeSubagents(tree, "root")).toBe(3);
		expect(countScopeSubagents(tree, "child")).toBe(2);
		expect(countScopeSubagents(tree, "plain")).toBe(0);
		expect(countScopeSubagents(tree, undefined)).toBe(4);
	});

	it("运行中后代：只数子树里正在流式的子代理，scope 自身不算", () => {
		expect(countRunningSubagentDescendants(tree, "root")).toBe(1);
		expect(countRunningSubagentDescendants(tree, "child")).toBe(0);
		expect(countRunningSubagentDescendants(tree, undefined)).toBe(0);
	});

	it("父链成环时不死循环", () => {
		const loop = [conv("a", { parentId: "b", isSubagent: true }), conv("b", { parentId: "a", isSubagent: true })];
		expect(countScopeSubagents(loop, "root")).toBe(0);
		expect(countRunningSubagentDescendants(loop, "root")).toBe(0);
	});
});
