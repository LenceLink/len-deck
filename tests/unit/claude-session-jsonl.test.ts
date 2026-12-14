import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	encodeClaudeProjectDir,
	findClaudeSessionJsonlPath,
	revertClaudeSessionJsonl,
} from "../../server/universal/drivers/claude-session-jsonl.js";

describe("claude-session-jsonl", () => {
	let tempRoot: string;
	let projectsDir: string;
	const cwd = "/root/lbrain/.mode-quick";
	const sessionId = "11111111-2222-3333-4444-555555555555";

	beforeEach(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "claude-jsonl-test-"));
		projectsDir = path.join(tempRoot, "projects");
		fs.mkdirSync(projectsDir, { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(tempRoot, { recursive: true, force: true });
	});

	function writeSampleSession(dirName = encodeClaudeProjectDir(cwd)): string {
		const dir = path.join(projectsDir, dirName);
		fs.mkdirSync(dir, { recursive: true });
		const filePath = path.join(dir, `${sessionId}.jsonl`);
		const records = [
			{ type: "queue-operation", operation: "enqueue" },
			{ type: "user", isMeta: true, message: { role: "user", content: "meta init" } },
			{ type: "user", uuid: "u0", message: { role: "user", content: [{ type: "text", text: "第一轮问题" }] } },
			{ type: "assistant", uuid: "a0", message: { role: "assistant", content: [{ type: "tool_use", id: "t1" }] } },
			{
				type: "user",
				uuid: "tr0",
				message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
			},
			{
				type: "assistant",
				uuid: "a0-end",
				message: { role: "assistant", content: [{ type: "text", text: "第一轮回答" }] },
			},
			{ type: "user", uuid: "u1", message: { role: "user", content: [{ type: "text", text: "第二轮问题" }] } },
			{
				type: "assistant",
				uuid: "a1",
				message: { role: "assistant", content: [{ type: "text", text: "第二轮回答" }] },
			},
			{ type: "last-prompt", lastPrompt: "第二轮问题" },
		];
		fs.writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
		return filePath;
	}

	it("encodes cwd and finds session jsonl with fallback scan", () => {
		expect(encodeClaudeProjectDir("/root/lbrain/.mode-quick")).toBe("-root-lbrain--mode-quick");
		const fallbackPath = writeSampleSession("-custom-other-dir");
		expect(findClaudeSessionJsonlPath(sessionId, cwd, projectsDir)).toBe(fallbackPath);
	});

	it("truncates before target user turn when inclusive is false (ignoring meta and tool_result)", async () => {
		const filePath = writeSampleSession();
		const res = await revertClaudeSessionJsonl(sessionId, cwd, {
			userTurnIndex: 1,
			messageText: "第二轮问题",
			inclusive: false,
			projectsDir,
		});
		expect(res.ok).toBe(true);
		expect(res.keptLines).toBe(6);
		expect(res.removedLines).toBe(3);

		const lines = fs
			.readFileSync(filePath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(lines.map((l) => l.uuid)).toEqual([undefined, undefined, "u0", "a0", "tr0", "a0-end"]);
	});

	it("keeps target user turn and drops subsequent assistant turns when inclusive is true", async () => {
		const filePath = writeSampleSession();
		const res = await revertClaudeSessionJsonl(sessionId, cwd, {
			userTurnIndex: 1,
			messageText: "第二轮问题",
			inclusive: true,
			projectsDir,
		});
		expect(res.ok).toBe(true);
		expect(res.keptLines).toBe(7);

		const lines = fs
			.readFileSync(filePath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(lines[lines.length - 1]?.uuid).toBe("u1");
	});

	/**
	 * 多轮出现同一句「继续」的会话，并插入一条非 meta 的注入 user 记录（会让 UI 轮次与文件轮次错位）。
	 * 真实用户轮次：继续(0) / 注入记录(1) / 问题A(2) / 继续(3) / 继续(4)。
	 */
	function writeDuplicateTextSession(): string {
		const dir = path.join(projectsDir, encodeClaudeProjectDir(cwd));
		fs.mkdirSync(dir, { recursive: true });
		const filePath = path.join(dir, `${sessionId}.jsonl`);
		const records = [
			{ type: "queue-operation", operation: "enqueue" },
			{ type: "user", isMeta: true, message: { role: "user", content: "meta init" } },
			{ type: "user", uuid: "u0", message: { role: "user", content: [{ type: "text", text: "继续" }] } },
			{ type: "assistant", uuid: "a0", message: { role: "assistant", content: [{ type: "text", text: "答0" }] } },
			{
				type: "user",
				uuid: "inj0",
				message: { role: "user", content: [{ type: "text", text: "自动注入的历史摘要" }] },
			},
			{ type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "答1" }] } },
			{ type: "user", uuid: "u1", message: { role: "user", content: [{ type: "text", text: "问题A" }] } },
			{ type: "assistant", uuid: "a2", message: { role: "assistant", content: [{ type: "text", text: "答2" }] } },
			{ type: "user", uuid: "u2", message: { role: "user", content: [{ type: "text", text: "继续" }] } },
			{ type: "assistant", uuid: "a3", message: { role: "assistant", content: [{ type: "text", text: "答3" }] } },
			{ type: "user", uuid: "u3", message: { role: "user", content: [{ type: "text", text: "继续" }] } },
			{ type: "assistant", uuid: "a4", message: { role: "assistant", content: [{ type: "text", text: "答4" }] } },
		];
		fs.writeFileSync(filePath, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
		return filePath;
	}

	it("重复文本（多轮「继续」）在索引偏移时按邻近距离匹配，不误删早期历史", async () => {
		const filePath = writeDuplicateTextSession();
		// UI 不计注入记录，第三条「继续」的 UI 索引是 2；文件里同一索引落在「问题A」上，需文本兜底
		const res = await revertClaudeSessionJsonl(sessionId, cwd, {
			userTurnIndex: 2,
			messageText: "继续",
			inclusive: false,
			projectsDir,
		});

		expect(res.ok).toBe(true);
		// 命中文件里最近的「继续」（第 8 行）而不是最早的 u0（第 2 行）
		expect(res.keptLines).toBe(8);

		const lines = fs
			.readFileSync(filePath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(lines.map((l) => l.uuid)).toEqual([undefined, undefined, "u0", "a0", "inj0", "a1", "u1", "a2"]);
		// 早期「继续」及其回答必须保留
		expect(lines.some((l) => l.uuid === "u0")).toBe(true);
	});

	it("邻近窗口内无匹配时保持按轮次索引截断", async () => {
		const filePath = writeSampleSession();
		const res = await revertClaudeSessionJsonl(sessionId, cwd, {
			userTurnIndex: 1,
			messageText: "完全无关的文本",
			inclusive: false,
			projectsDir,
		});

		expect(res.ok).toBe(true);
		expect(res.keptLines).toBe(6);
		const lines = fs.readFileSync(filePath, "utf8").trim().split("\n");
		expect(lines[lines.length - 1]).toContain("a0-end");
	});

	it("fails gracefully on out-of-range turn or missing session file", async () => {
		const filePath = writeSampleSession();
		const before = fs.readFileSync(filePath, "utf8");
		const badTurn = await revertClaudeSessionJsonl(sessionId, cwd, {
			userTurnIndex: 5,
			projectsDir,
		});
		expect(badTurn.ok).toBe(false);
		expect(fs.readFileSync(filePath, "utf8")).toBe(before);

		const missing = await revertClaudeSessionJsonl("non-existent-sid", cwd, {
			userTurnIndex: 0,
			projectsDir,
		});
		expect(missing.ok).toBe(false);
	});
});
