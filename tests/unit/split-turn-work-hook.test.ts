// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { splitTurnWork } from "../../web/src/components/MessageList.js";

type UiMessage = Parameters<typeof splitTurnWork>[0][number];

describe("splitTurnWork hook handling", () => {
	it("moves trailing inline hook toolCall into work and keeps final text as fin", () => {
		const msgs: UiMessage[] = [
			{
				id: "a1",
				role: "assistant",
				timestamp: 1,
				content: [
					{ type: "toolCall", id: "tc-1", name: "run_command", arguments: {} },
					{ type: "text", text: "最终回答正文" },
					{ type: "toolCall", id: "agy-hook-tc-10", name: "hook", arguments: { hook: "PreInvocation" } },
				],
			},
		];
		const res = splitTurnWork(msgs);
		expect(res.fin?.content).toEqual([{ type: "text", text: "最终回答正文" }]);
		expect(res.work).toHaveLength(1);
		expect(res.work[0].content).toEqual([
			{ type: "toolCall", id: "tc-1", name: "run_command", arguments: {} },
			{ type: "toolCall", id: "agy-hook-tc-10", name: "hook", arguments: { hook: "PreInvocation" } },
		]);
	});

	it("moves trailing standalone hook message into work and extracts preceding text as fin", () => {
		const msgs: UiMessage[] = [
			{
				id: "a1",
				role: "assistant",
				timestamp: 1,
				content: [{ type: "text", text: "最终回答正文" }],
			},
			{
				id: "a2",
				role: "assistant",
				timestamp: 2,
				content: [{ type: "toolCall", id: "agy-hook-tc-11", name: "hook", arguments: { hook: "PostInvocation" } }],
			},
		];
		const res = splitTurnWork(msgs);
		expect(res.fin?.content).toEqual([{ type: "text", text: "最终回答正文" }]);
		expect(res.work).toHaveLength(1);
		expect(res.work[0].id).toBe("a2");
	});

	it("keeps hook-only message in work when no substantive text exists", () => {
		const msgs: UiMessage[] = [
			{
				id: "a1",
				role: "assistant",
				timestamp: 1,
				content: [{ type: "toolCall", id: "agy-hook-tc-12", name: "hook", arguments: { hook: "PreInvocation" } }],
			},
		];
		const res = splitTurnWork(msgs);
		expect(res.fin).toBeNull();
		expect(res.work).toHaveLength(1);
	});
});
