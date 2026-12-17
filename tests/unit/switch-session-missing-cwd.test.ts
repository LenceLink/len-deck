import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import { fakeClientSession } from "../helpers/fake-session.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const sdk = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	return { ...sdk, createAgentSessionRuntime: vi.fn() };
});

const dirs: string[] = [];

afterEach(() => {
	vi.mocked(createAgentSessionRuntime).mockReset();
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});

function writeTranscript(dir: string, sessionId: string, storedCwd: string): string {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `2026-12-17T20-52-38-831Z_${sessionId}.jsonl`);
	writeFileSync(
		file,
		[
			JSON.stringify({
				type: "session",
				version: 3,
				id: sessionId,
				timestamp: "2026-12-17T20:52:38.831Z",
				cwd: storedCwd,
			}),
			JSON.stringify({
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-12-17T20:52:40.000Z",
				message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
			}),
			"",
		].join("\n"),
		"utf8",
	);
	return file;
}

function setup(work: string, agentDir: string, dataDir: string): any {
	return fakeClientSession({
		agentDir,
		cwd: work,
		convs: new Map(),
		activeId: "",
		openingSessions: new Map(),
		stateStore: { dataDir, isSessionPinned: () => false },
		quiesceBlocked: () => false,
		repairTranscriptFileBeforeOpen: vi.fn(async () => null),
		makeTerminalManager: vi.fn(() => ({ killAll: vi.fn(), list: () => [] })),
		makeRoomForConversation: vi.fn(() => true),
		emit: vi.fn(),
		flushSnapshot: vi.fn(),
	});
}

describe("switchSession 原工作目录已不存在时的回退", () => {
	it("stored cwd 缺失时以当前可用目录打开会话，不再因 MissingSessionCwdError 切不过去", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-switch-missing-cwd-"));
		dirs.push(root);
		const agentDir = join(root, "agent");
		const work = join(root, "work");
		const dataDir = join(root, "data");
		mkdirSync(work, { recursive: true });
		mkdirSync(dataDir, { recursive: true });
		const sessionId = "01a285c7-452f-77bd-bde3-d4f56ca0ab82";
		const transcript = writeTranscript(
			join(agentDir, "sessions", "--removed-worktree--"),
			sessionId,
			join(root, "removed-worktree"),
		);
		const cs = setup(work, agentDir, dataDir);
		let captured: any;
		vi.mocked(createAgentSessionRuntime).mockImplementation(async (_factory, options) => {
			captured = options;
			throw new Error("stop-after-runtime-options");
		});

		await cs.switchSession(transcript);

		expect(captured).toBeDefined();
		const openedCwd = captured.sessionManager.getCwd();
		expect(openedCwd).toBe(resolve(work));
		expect(existsSync(openedCwd)).toBe(true);
		expect(captured.cwd).toBe(resolve(work));
		expect(captured.sessionManager.getSessionId()).toBe(sessionId);
		expect(captured.sessionManager.getEntries()).toHaveLength(1);
		// 回退提示为 info，错误来自 mock 哨兵而非 MissingSessionCwdError
		expect(cs.emit).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "notice",
				level: "info",
				text: expect.stringContaining("原工作目录已不存在"),
			}),
		);
		expect(cs.emit).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "transition_progress",
				kind: "session",
				phase: "error",
				text: expect.stringContaining("stop-after-runtime-options"),
			}),
		);
	});

	it("stored cwd 仍存在时保持会话原工作目录，不触发回退提示", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-switch-valid-cwd-"));
		dirs.push(root);
		const agentDir = join(root, "agent");
		const work = join(root, "work");
		const other = join(root, "other");
		const dataDir = join(root, "data");
		mkdirSync(work, { recursive: true });
		mkdirSync(other, { recursive: true });
		mkdirSync(dataDir, { recursive: true });
		const sessionId = "01a285c7-4655-77bd-bde3-d4fac8cfcd09";
		const transcript = writeTranscript(join(agentDir, "sessions", "--work--"), sessionId, work);
		const cs = setup(other, agentDir, dataDir);
		let captured: any;
		vi.mocked(createAgentSessionRuntime).mockImplementation(async (_factory, options) => {
			captured = options;
			throw new Error("stop-after-runtime-options");
		});

		await cs.switchSession(transcript);

		expect(captured.sessionManager.getCwd()).toBe(resolve(work));
		expect(captured.cwd).toBe(resolve(work));
		expect(cs.emit).not.toHaveBeenCalledWith(
			expect.objectContaining({ type: "notice", level: "info", text: expect.stringContaining("原工作目录已不存在") }),
		);
	});
});
