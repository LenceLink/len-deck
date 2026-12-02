import { describe, expect, it } from "vitest";
import {
	findTerminalManagerInHost,
	pushTerminalHostSnapshot,
	type TerminalManagerMinimal,
} from "../../server/domains/terminal-host.js";
import type { ServerMessage, TerminalInfo } from "../../server/protocol.js";

function makeFakeManager(
	items: TerminalInfo[],
	replays: Array<{ terminalId: string; data: string }> = [],
): TerminalManagerMinimal {
	const ids = new Set(items.map((i) => i.id));
	return {
		list: () => items,
		replay: () => replays,
		has: (id) => ids.has(id),
	};
}

function makeTerminalInfo(id: string, ownerKind: "client" | "conversation"): TerminalInfo {
	return {
		id,
		title: id,
		cwd: "/tmp",
		cols: 80,
		rows: 24,
		running: true,
		exitCode: null,
		ownerKind,
	};
}

describe("terminal-host domain", () => {
	it("merges client and conversation terminals and emits reset replay output", () => {
		const emitted: ServerMessage[] = [];
		const userMgr = makeFakeManager([makeTerminalInfo("u1", "client")], [{ terminalId: "u1", data: "hello\n" }]);
		const convMgr = makeFakeManager([makeTerminalInfo("c1", "conversation")], [{ terminalId: "c1", data: "world\n" }]);

		pushTerminalHostSnapshot({
			emit: (m) => emitted.push(m),
			conversationId: "conv-1",
			userTerminals: userMgr,
			convTerminals: convMgr,
		});

		expect(emitted).toHaveLength(3);
		expect(emitted[0]).toMatchObject({
			type: "terminal_list",
			conversationId: "conv-1",
			terminals: [expect.objectContaining({ id: "u1" }), expect.objectContaining({ id: "c1" })],
		});
		expect(emitted[1]).toMatchObject({
			type: "terminal_output",
			ownerKind: "client",
			terminalId: "u1",
			reset: true,
		});
		expect(emitted[2]).toMatchObject({
			type: "terminal_output",
			ownerKind: "conversation",
			terminalId: "c1",
			reset: true,
		});
	});

	it("resolves terminal manager respecting ownerKind and fallback scan", () => {
		const userMgr = makeFakeManager([makeTerminalInfo("u1", "client")]);
		const conv1 = makeFakeManager([makeTerminalInfo("c1", "conversation")]);
		const conv2 = makeFakeManager([makeTerminalInfo("c2", "conversation")]);

		const map = new Map<string, TerminalManagerMinimal>([
			["conv-1", conv1],
			["conv-2", conv2],
		]);

		expect(
			findTerminalManagerInHost({
				terminalId: "u1",
				ownerKind: "client",
				userTerminals: userMgr,
				getConvTerminals: (id) => (id ? map.get(id) : undefined),
				listConvTerminals: () => map.values(),
			}),
		).toBe(userMgr);

		expect(
			findTerminalManagerInHost({
				terminalId: "u1",
				ownerKind: "conversation",
				userTerminals: userMgr,
				getConvTerminals: (id) => (id ? map.get(id) : undefined),
				listConvTerminals: () => map.values(),
			}),
		).toBeUndefined();

		expect(
			findTerminalManagerInHost({
				terminalId: "c2",
				userTerminals: userMgr,
				activeConvTerminals: conv1,
				getConvTerminals: (id) => (id ? map.get(id) : undefined),
				listConvTerminals: () => map.values(),
			}),
		).toBe(conv2);
	});
});
