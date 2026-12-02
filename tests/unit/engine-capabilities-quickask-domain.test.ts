import { describe, expect, it } from "vitest";
import {
	DEFAULT_DURABLE_CAPABILITIES,
	DEFAULT_UNIVERSAL_CAPABILITIES,
	mapDriverCapabilitiesToEngine,
} from "../../server/engine-capabilities.js";
import { resolveQuickAskConversation } from "../../server/domains/quick-ask.js";

describe("mapDriverCapabilitiesToEngine", () => {
	it("maps driver capabilities and steerAsQueue onto wire EngineCapabilities", () => {
		const mapped = mapDriverCapabilitiesToEngine(
			{
				supportsTreeFork: true,
				supportsHistoryEdit: true,
				supportsToolPromptOverride: false,
				supportsSubagents: false,
				steerAsQueue: true,
			},
			DEFAULT_UNIVERSAL_CAPABILITIES,
		);
		expect(mapped.treeFork).toBe(true);
		expect(mapped.messageEdit).toBe(true);
		expect(mapped.toolPromptOverride).toBe(false);
		expect(mapped.subagents).toBe(false);
		expect(mapped.steer).toBe(false);
	});

	it("preserves durable base flags when mapping durable capabilities", () => {
		const mapped = mapDriverCapabilitiesToEngine(
			{
				supportsTreeFork: true,
				supportsHistoryEdit: true,
				supportsSubagents: true,
			},
			DEFAULT_DURABLE_CAPABILITIES,
		);
		expect(mapped.workspaceRoots).toBe(true);
		expect(mapped.presentFiles).toBe(true);
		expect(mapped.steer).toBe(true);
	});
});

describe("resolveQuickAskConversation", () => {
	it("prefers memory conversation and rejects mismatched sessionFile", async () => {
		const ac = new AbortController();
		const hit = await resolveQuickAskConversation(
			{ kind: "conversation", conversationId: "c1", sessionFile: "/tmp/a.jsonl" },
			ac.signal,
			{
				findInMemory: () => ({
					title: "Demo",
					sessionFile: "/tmp/a.jsonl",
					messages: [{ role: "user", content: "hi" }],
					cwd: "/tmp",
				}),
			},
		);
		expect(hit?.name).toBe("Demo");
		expect(hit?.messages).toHaveLength(1);

		const mismatch = await resolveQuickAskConversation(
			{ kind: "conversation", conversationId: "c1", sessionFile: "/tmp/other.jsonl" },
			ac.signal,
			{
				findInMemory: () => ({
					title: "Demo",
					sessionFile: "/tmp/a.jsonl",
					messages: [{ role: "user", content: "hi" }],
				}),
			},
		);
		expect(mismatch).toBeUndefined();
	});

	it("falls back to disk when memory misses", async () => {
		const ac = new AbortController();
		const diskHit = await resolveQuickAskConversation(
			{ kind: "conversation", sessionFile: "/tmp/hist.jsonl" },
			ac.signal,
			{
				findInMemory: () => undefined,
				readFromDisk: async () => ({
					title: "FromDisk",
					messages: [{ role: "assistant", content: "ok" }],
					cwd: "/tmp",
				}),
			},
		);
		expect(diskHit?.name).toBe("FromDisk");
		expect(diskHit?.path).toBe("/tmp/hist.jsonl");
	});
});
