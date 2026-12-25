import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeClientSession } from "../helpers/fake-session.js";

const mocks = vi.hoisted(() => ({
	openSessionManagerAsync: vi.fn(async () => ({
		getEntries: () => [],
		getLeafId: () => null,
		branch: () => {},
		getCwd: () => "/tmp",
	})),
	createAgentSessionRuntime: vi.fn(async () => ({
		session: {},
		dispose: async () => {},
	})),
}));

vi.mock("../../server/session-open.js", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, openSessionManagerAsync: mocks.openSessionManagerAsync };
});

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, createAgentSessionRuntime: mocks.createAgentSessionRuntime };
});

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
	vi.clearAllMocks();
});

function tempAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-allowed-tools-"));
	roots.push(dir);
	return dir;
}

function fakeToolSession(sessionId: string, sessionFile = "") {
	return {
		sessionId,
		sessionFile,
		getAllTools: () => ["read", "grep", "bash"].map((name) => ({ name })),
		getActiveToolNames: () => ["read", "grep", "bash"],
		setActiveToolsByName: vi.fn(),
	};
}

describe("switchSession 会话级白名单", () => {
	it("按 sessionId 复用且未传 allowedTools 时保留已有白名单", async () => {
		const conv: any = {
			id: "c1",
			agentPreset: "standard",
			sessionAllowedTools: new Set(["read", "grep"]),
			session: fakeToolSession("sid-1"),
		};
		const svc: any = fakeClientSession({
			convs: new Map([["c1", conv]]),
			activeId: "c1",
			quiesceBlocked: () => false,
			applyToolGating: vi.fn(),
			switchConversation: vi.fn(async () => {}),
			emit: vi.fn(),
			flushSnapshot: vi.fn(),
		});
		await svc.switchSession("", "sid-1");
		expect([...conv.sessionAllowedTools].sort()).toEqual(["grep", "read"]);
		expect(svc.applyToolGating).toHaveBeenCalledTimes(1);
		// 显式传入白名单时才覆盖
		await svc.switchSession("", "sid-1", undefined, ["read"]);
		expect([...conv.sessionAllowedTools]).toEqual(["read"]);
		expect(svc.applyToolGating).toHaveBeenCalledTimes(2);
	});

	it("按路径复用且未传 allowedTools 时保留已有白名单，传入则覆盖", async () => {
		const agentDir = tempAgentDir();
		mkdirSync(join(agentDir, "sessions", "proj"), { recursive: true });
		const file = join(agentDir, "sessions", "proj", "s1.jsonl");
		writeFileSync(file, "");
		const conv: any = {
			id: "c2",
			agentPreset: "standard",
			sessionAllowedTools: new Set(["read"]),
			session: fakeToolSession("sid-2", file),
		};
		const svc: any = fakeClientSession({
			agentDir,
			convs: new Map([["c2", conv]]),
			activeId: "c2",
			quiesceBlocked: () => false,
			isTranscriptStaleForConv: () => false,
			applyToolGating: vi.fn(),
			switchConversation: vi.fn(async () => {}),
			emit: vi.fn(),
			flushSnapshot: vi.fn(),
		});
		await svc.switchSession(file);
		expect([...conv.sessionAllowedTools]).toEqual(["read"]);
		await svc.switchSession(file, undefined, undefined, ["read", "grep"]);
		expect([...conv.sessionAllowedTools].sort()).toEqual(["grep", "read"]);
	});

	it("新建路径在 convs.set 之后才调用 applyToolGating，且写入传入的白名单", async () => {
		const agentDir = tempAgentDir();
		mkdirSync(join(agentDir, "sessions", "proj"), { recursive: true });
		const file = join(agentDir, "sessions", "proj", "s3.jsonl");
		writeFileSync(
			file,
			`${JSON.stringify({ type: "session", version: 3, id: "s3", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" })}\n`,
		);
		const conv: any = {
			id: "conv-new",
			agentPreset: "standard",
			session: {},
			listed: false,
			viewOnly: false,
			promptedSinceActive: false,
			lastActiveAt: 0,
		};
		const seen: boolean[] = [];
		const refreshTranscriptSig = vi.fn();
		const appendCustomEntry = vi.fn();
		// 新建路径会读取当前活跃会话（this.conv.listed），先放一个旧会话保证有活跃上下文
		const oldConv: any = { id: "old", listed: true, cwd: "/tmp", session: fakeToolSession("old-sid") };
		const svc: any = fakeClientSession({
			agentDir,
			cwd: "/tmp",
			disposed: false,
			convs: new Map([["old", oldConv]]),
			activeId: "old",
			webUi: { refresh: vi.fn() },
			files: { unwatchGit: vi.fn() },
			goalSvc: { emitGoalStatus: vi.fn() },
			quiesceBlocked: () => false,
			repairTranscriptFileBeforeOpen: vi.fn(async () => {}),
			extractTranscriptPreview: () => ({ totalMessages: 0, previewMessages: [], idSeed: undefined }),
			nextConversationId: () => "conv-new",
			makeRoomForConversation: () => true,
			makeTerminalManager: () => ({ killAll: vi.fn() }),
			makeRuntimeFactory: () => ({}),
			displaceActive: () => null,
			projectedOpenSlots: () => 0,
			makeConversation: () => conv,
			seedConversationIds: vi.fn(),
			noticeInterruptedCompaction: vi.fn(),
			applyToolGating: vi.fn(() => {
				seen.push(svc.convs.has(conv.id));
			}),
			refreshTranscriptSig,
			bindSession: vi.fn(async () => {}),
			removeConversation: vi.fn(),
			applyCwdSideEffects: vi.fn(),
			restoreProjectProviderKeysForCwd: vi.fn(async () => {}),
			restoreProjectModelForCwd: vi.fn(async () => {}),
			flushSnapshot: vi.fn(),
			emit: vi.fn(),
			emitConversations: vi.fn(),
			pushTerminals: vi.fn(),
			pushSlashCommands: vi.fn(async () => {}),
			notifyConversationChanged: vi.fn(),
			pushSettings: vi.fn(),
			emitNotice: vi.fn(),
		});
		// 让 appendCustomEntry 可观测：independent=false 时新建路径会写入该标记
		conv.session = { sessionManager: { appendCustomEntry } };
		await svc.switchSession(file, undefined, false, ["read", "grep"]);
		expect(appendCustomEntry).toHaveBeenCalledWith("webui/independent", { independent: false });
		expect(refreshTranscriptSig).toHaveBeenCalledTimes(1);
		expect(seen).toEqual([true]);
		expect([...conv.sessionAllowedTools].sort()).toEqual(["grep", "read"]);
		expect(svc.convs.get("conv-new")).toBe(conv);
	});
});
