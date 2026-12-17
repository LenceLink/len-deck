import { mkdtempSync, mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UniversalSession, UniversalSessionStore, MockAgentDriver } from "../../server/universal/index.js";
import type { AgentEventSink } from "../../server/universal/driver-base.js";
import type { ServerMessage } from "../../server/protocol.js";

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
		await new Promise((r) => setTimeout(r, 5));
	}
}

describe("Universal 压缩门（CompactionGate）：压缩期入队、结束后自动排空不丢消息", () => {
	let root: string;
	let cwd: string;
	let session: UniversalSession;
	let sentMessages: ServerMessage[];
	let sentPrompts: Array<{ text: string; sink: AgentEventSink }>;
	let compactingStarted: boolean;
	let releaseCompaction: () => void;
	let compactionGate: Promise<void>;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "universal-compaction-gate-"));
		cwd = join(root, "ws");
		mkdirSync(cwd, { recursive: true });
		const store = new UniversalSessionStore(root, "mock");
		sentMessages = [];
		sentPrompts = [];
		compactingStarted = false;
		compactionGate = new Promise<void>((resolve) => {
			releaseCompaction = resolve;
		});
		const driver = new MockAgentDriver(cwd);
		// 正常回合立即完结，压缩会话拿到 driverSessionId 且回到空闲态
		driver.sendPrompt = async (text, _attachments, sink) => {
			sentPrompts.push({ text, sink });
			sink.onTextDelta("ok");
			sink.onTurnComplete();
		};
		(driver as any).compactSession = async () => {
			compactingStarted = true;
			await compactionGate;
			return { ok: true, summary: "压缩完成", tokensBefore: 100, tokensAfter: 40 };
		};
		session = new UniversalSession({
			clientId: "compaction-gate",
			cwd,
			dataDir: root,
			agentDir: root,
			store,
			driver,
			send: (msg: ServerMessage) => sentMessages.push(msg),
		});
		await session.prompt("first message");
		await waitFor(() => sentPrompts.length === 1 && !session.isStreaming);
		sentMessages.length = 0;
	});

	afterEach(async () => {
		session.dispose();
		await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});

	it("压缩期间消息 parked 到 delivery 队列并回发 prompt_queued，压缩结束 finally 自动排空", async () => {
		const compactPromise = session.compactActiveConversation("重点保留结论");
		await waitFor(() => compactingStarted);

		const conv = (session as any).activeConv;
		expect(conv.compaction).toBeTruthy();

		await session.prompt("compaction queued message");
		expect(sentPrompts).toHaveLength(1);
		expect(conv.delivery?.size).toBe(1);
		expect(
			sentMessages.some(
				(m) => m.type === "prompt_queued" && m.conversationId === conv.id && m.text === "compaction queued message",
			),
		).toBe(true);

		releaseCompaction();
		await compactPromise;
		await waitFor(() => sentPrompts.length === 2);
		expect(sentPrompts[1]!.text).toBe("compaction queued message");
		expect(conv.compaction ?? null).toBeNull();
		await waitFor(() => (conv.delivery?.size ?? 0) === 0);
		expect((conv.messages as Array<{ role: string }>).some((m) => m.role === "compactionSummary")).toBe(true);
		expect(
			(conv.messages as Array<{ role: string; content: Array<{ text?: string }> }>).some(
				(m) => m.role === "user" && m.content.some((b) => b.text === "compaction queued message"),
			),
		).toBe(true);
	});
	it("并发 /compact 被直接拒绝且不提前开闸，首次压缩结束后才排空停泊消息", async () => {
		const compactPromise = session.compactActiveConversation("第一次");
		await waitFor(() => compactingStarted);
		const conv = (session as any).activeConv;
		expect(conv.compaction).toBeTruthy();
		sentMessages.length = 0;

		await session.compactActiveConversation("第二次");
		expect(conv.compaction).toBeTruthy();
		expect(
			sentMessages.some(
				(m) =>
					m.type === "notice" && m.level === "warning" && String(m.textEn ?? m.text).includes("already in progress"),
			),
		).toBe(true);

		await session.prompt("并发压缩期排队消息");
		expect(sentPrompts).toHaveLength(1);
		expect(conv.delivery?.size).toBe(1);

		releaseCompaction();
		await compactPromise;
		await waitFor(() => sentPrompts.length === 2);
		expect(sentPrompts[1]!.text).toBe("并发压缩期排队消息");
		expect(conv.compaction ?? null).toBeNull();
	});

	it("压缩 token 不匹配时 endCompaction 不释放新压缩门", async () => {
		const gate = (session as any).deliveryGate;
		const conv = (session as any).activeConv;
		const token1 = gate.beginCompaction(conv, "manual");
		const token2 = gate.beginCompaction(conv, "manual");
		gate.endCompaction(conv, token1);
		expect(conv.compaction).toBeTruthy();
		gate.endCompaction(conv, token2);
		expect(conv.compaction ?? null).toBeNull();
	});
});
