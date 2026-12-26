import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientMessage, UiTurnDiff } from "../../server/protocol.js";

const mock = vi.hoisted(() => ({ sent: [] as ClientMessage[], ok: true }));
vi.mock("../../web/src/app-globals", () => ({
	appSend: (msg: ClientMessage) => {
		if (!mock.ok) return false;
		mock.sent.push(msg);
		return true;
	},
}));

import {
	fetchTurnDiff,
	getTurnDiffEntry,
	receiveTurnDiff,
	resetLoadingTurnDiffs,
	resetTurnDiffCacheForTest,
} from "../../web/src/turn-diff-state.js";

describe("turn-diff-state 按需拉取缓存", () => {
	beforeEach(() => {
		mock.sent.length = 0;
		mock.ok = true;
		resetTurnDiffCacheForTest();
	});

	it("fetchTurnDiff 幂等发送 get_turn_diff，receiveTurnDiff 写入完整 patch 缓存", () => {
		expect(getTurnDiffEntry("td-1").status).toBe("idle");

		fetchTurnDiff("td-1", "conv-a");
		fetchTurnDiff("td-1", "conv-a");
		expect(mock.sent).toEqual([{ type: "get_turn_diff", turnId: "td-1", conversationId: "conv-a" }]);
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
		expect(mock.sent).toHaveLength(1);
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
		expect(mock.sent).toHaveLength(2);
		expect(getTurnDiffEntry("td-err").status).toBe("loading");
	});

	it("appSend 返回 false 时直接置 error，不卡 loading", () => {
		mock.ok = false;
		fetchTurnDiff("td-offline", "conv-a");
		expect(mock.sent).toHaveLength(0);
		const entry = getTurnDiffEntry("td-offline");
		expect(entry.status).toBe("error");
		expect(entry.error).toBeTruthy();
	});

	it("resetLoadingTurnDiffs 把 loading 条目转为 error，ready/idle 保持不变且可重试", () => {
		fetchTurnDiff("td-loading", "conv-a");
		fetchTurnDiff("td-ready", "conv-a");
		const full: UiTurnDiff = { turnId: "td-ready", createdAt: 100, files: [] };
		receiveTurnDiff({ type: "turn_diff_result", turnId: "td-ready", conversationId: "conv-a", turnDiff: full });
		resetLoadingTurnDiffs();
		expect(getTurnDiffEntry("td-loading").status).toBe("error");
		expect(getTurnDiffEntry("td-loading").error).toBeTruthy();
		expect(getTurnDiffEntry("td-ready")).toEqual({ status: "ready", turnDiff: full });
		expect(getTurnDiffEntry("td-idle").status).toBe("idle");

		// 转为 error 后可重新拉取
		fetchTurnDiff("td-loading", "conv-a");
		expect(getTurnDiffEntry("td-loading").status).toBe("loading");
		expect(mock.sent.filter((m) => m.type === "get_turn_diff" && m.turnId === "td-loading")).toHaveLength(2);
	});
});
