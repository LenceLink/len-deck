import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BaseAgentDriver,
	UniversalSessionStore,
	UniversalSession,
	type UniversalConversation,
	type AgentCapabilities,
	type AgentEventSink,
} from "../../server/universal/index.js";

/**
 * 复现 agy-acp 的真实流式顺序：正文块（billion-context 的 ACP 压缩提示）先到，
 * 随后模型才开始思考，且一段思考被网络切成多个 delta。
 *
 * 修复前 `onThinkingDelta` 把每块思考 splice 到末尾正文块之前，但 `content.at(-1)` 仍是正文块，
 * 于是每个 delta 各插一块，一段完整的思考被切成 9 张碎片卡片（标题只剩半个单词）。
 */
class FakeAgyAcpDriver extends BaseAgentDriver {
	readonly id = "agy-acp";
	readonly name = "Fake agy-acp";
	readonly capabilities: AgentCapabilities = {
		supportsTreeFork: false,
		supportsHistoryEdit: false,
		supportsToolPromptOverride: false,
		supportsModelSwitch: true,
		supportsThinkingLevels: true,
	};

	async createSession(): Promise<string> {
		return "fake-agy-session";
	}

	async resumeSession(_sessionId: string): Promise<void> {}

	async abort(): Promise<void> {}

	dispose(): void {}

	async sendPrompt(_prompt: string, _attachments: undefined, sink: AgentEventSink): Promise<void> {
		// 1) 正文块先到（真实场景是 ACP 压缩提示），思考块必须插在它前面
		sink.onTextDelta("📦 [ACP] Compressed m00002–m00178 → 1 block(s)");
		// 2) 模型开始思考，被切成多个 delta
		for (const chunk of ["Now I'm comparing", " pi's prompt against", " native agy."]) {
			sink.onThinkingDelta(chunk);
		}
		// 3) 正文开始吐字，上一段思考到此结束
		sink.onTextDelta("结论：没有重复。");
		// 4) 同一条消息里又出现一段思考，必须另起一块，不能续写进前一块
		for (const chunk of ["Second", " thought."]) {
			sink.onThinkingDelta(chunk);
		}
		sink.onTurnComplete();
	}
}

/** 轮询等待会话落盘（finalizeTurn 走排队写入，prompt() 返回时不一定已写完） */
async function waitForAssistantMessage(
	store: UniversalSessionStore,
	cwd: string,
): Promise<{ type: string; thinking?: string; text?: string; timestamp?: number; durationMs?: number }[]> {
	const root = join(cwd, "universal-sessions", "agy");
	const deadline = Date.now() + 3000;
	while (Date.now() < deadline) {
		await store.flush();
		if (existsSync(root)) {
			for (const sub of readdirSync(root, { withFileTypes: true })) {
				if (!sub.isDirectory()) continue;
				const dir = join(root, sub.name);
				for (const file of readdirSync(dir)) {
					if (!file.endsWith(".json")) continue;
					const conv = JSON.parse(readFileSync(join(dir, file), "utf8")) as UniversalConversation;
					const assistant = conv.messages.filter((m) => m.role === "assistant").at(-1);
					if (assistant && Array.isArray(assistant.content) && assistant.content.length > 0) {
						return assistant.content as {
							type: string;
							thinking?: string;
							text?: string;
							timestamp?: number;
							durationMs?: number;
						}[];
					}
				}
			}
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("会话未在超时内落盘");
}

describe("agy 流式思考分块", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-agy-thinking-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("正文块已在流中时，同一段思考的多个 delta 合并为一块，正文之后的思考另起一块", async () => {
		const store = new UniversalSessionStore(tempDir, "agy-acp");
		const session = new UniversalSession({
			clientId: "test-agy-thinking",
			cwd: tempDir,
			send: () => {},
			store,
			driver: new FakeAgyAcpDriver(tempDir),
		});

		await session.prompt("比起原生agy的话");
		const blocks = await waitForAssistantMessage(store, tempDir);

		const thinking = blocks.filter((b) => b.type === "thinking").map((b) => b.thinking);
		expect(thinking).toEqual(["Now I'm comparing pi's prompt against native agy.", "Second thought."]);
		// agy 流式思考块记录块级开始时间与真实耗时，不再沿用整轮父消息时间
		const thinkingBlocks = blocks.filter((b) => b.type === "thinking");
		for (const tb of thinkingBlocks) {
			expect(typeof tb.timestamp).toBe("number");
			expect(tb.timestamp!).toBeGreaterThan(0);
			expect(typeof tb.durationMs).toBe("number");
			expect(tb.durationMs!).toBeGreaterThanOrEqual(0);
		}
		// 两段思考的开始时间各自独立（第二段不早于第一段）
		expect(thinkingBlocks[1].timestamp!).toBeGreaterThanOrEqual(thinkingBlocks[0].timestamp!);

		// 思考块仍插在正文块之前，正文内容没有被拆开
		const firstTextIdx = blocks.findIndex((b) => b.type === "text");
		expect(blocks.slice(0, firstTextIdx).every((b) => b.type === "thinking")).toBe(true);
		const text = blocks
			.filter((b) => b.type === "text")
			.map((b) => b.text)
			.join("");
		expect(text).toContain("📦 [ACP] Compressed");
		expect(text).toContain("结论：没有重复。");

		session.dispose();
	});
});
