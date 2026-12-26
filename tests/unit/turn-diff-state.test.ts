import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientMessage, UiTurnDiff } from "../../server/protocol.js";

const sent: ClientMessage[] = [];
vi.mock("../../web/src/app-globals", () => ({
	appSend: (msg: ClientMessage) => sent.push(msg),
}));

import {
	fetchTurnDiff,
	getTurnDiffEntry,
	receiveTurnDiff,
	resetTurnDiffCacheForTest,
} from "../../web/src/turn-diff-state.js";

describe("turn-diff-state 按需拉取缓存", () => {
	beforeEach(() => {
		sent.length = 0;
		resetTurnDiffCacheForTest();
	});

	it("fetchTurnDiff 幂等发送 get_turn_diff，receiveTurnDiff 写入完整 patch 缓存", () => {
		expect(getTurnDiffEntry("td-1").status).toBe("idle");

		fetchTurnDiff("td-1", "conv-a");
		fetchTurnDiff("td-1", "conv-a");
		expect(sent).toEqual([{ type: "get_turn_diff", turnId: "td-1", conversationId: "conv-a" }]);
		expect(getTurnDiffEntry("td-1").status).toBe("loading");

		const full: UiTurnDiff = {
			turnId: "td-1",
			createdAt: 100,
			files: [
				{
					path: "a.ts",
					displayPath: "a.ts",
					status: "modified",
					additions: 1,
					deletions: 1,
					patch: "@@ -1 +1 @@\n-a\n+b\n",
				},
			],
		};
		receiveTurnDiff({ type: "turn_diff_result", turnId: "td-1", conversationId: "conv-a", turnDiff: full });
		expect(getTurnDiffEntry("td-1")).toEqual({ status: "ready", turnDiff: full });

		// ready 后再次调用不重复发包
		fetchTurnDiff("td-1", "conv-a");
		expect(sent).toHaveLength(1);
	});

	it("服务端返回错误时记录 error 态，并支持 force=true 重试", () => {
		fetchTurnDiff("td-err");
		receiveTurnDiff({
			type: "turn_diff_result",
			turnId: "td-err",
			conversationId: "conv-a",
			error: "Turn diff not found",
		});
		expect(getTurnDiffEntry("td-err")).toEqual({ status: "error", error: "Turn diff not found" });

		// 默认重试（非 force）在 error 态也允许重新拉取，force=true 同样触发
		fetchTurnDiff("td-err", undefined, true);
		expect(sent).toHaveLength(2);
		expect(getTurnDiffEntry("td-err").status).toBe("loading");
	});
});
