import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeClientSession } from "../helpers/fake-session.js";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});

function setup() {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-stale-reload-"));
	dirs.push(agentDir);
	const sessionDir = join(agentDir, "sessions", "--proj--");
	mkdirSync(sessionDir, { recursive: true });
	const target = resolve(join(sessionDir, "2026-01-01T00-00-00-000Z_s.jsonl"));
	writeFileSync(target, '{"type":"session","id":"s"}\n');
	const cs: any = fakeClientSession();
	cs.agentDir = agentDir;
	cs.quiesceBlocked = () => false;
	cs.convs = new Map();
	cs.activeId = "old";
	cs.openingSessions = new Map();
	cs.emit = vi.fn();
	cs.flushSnapshot = vi.fn();
	cs.applyToolGating = vi.fn();
	cs.switchConversation = vi.fn(async (id: string) => {
		cs.activeId = id;
	});
	cs.repairTranscriptFileBeforeOpen = vi.fn(async () => {
		throw new Error("RELOAD_SENTINEL");
	});
	const conv = {
		id: "old",
		cwd: "/proj",
		session: {
			sessionId: "s",
			sessionFile: target,
			isStreaming: false,
			isIdle: true,
			agent: { state: { messages: [] } },
			getAvailableThinkingLevels: () => [],
		},
		uiMessageCache: new Map(),
		msgIds: new Map(),
		userSeqByTs: new Map(),
		messageClientTurnIds: new Map(),
		nextMsgId: 1,
		transcriptSig: "stale:1",
	};
	cs.convs.set("old", conv);
	return { cs, target, conv };
}

describe("switchSession / switchConversation 磁盘转录变化检测", () => {
	it("同文件内存会话的磁盘指纹变化时放弃复用并重新打开磁盘转录", async () => {
		const { cs, target } = setup();
		await cs.switchSession(target);
		expect(cs.repairTranscriptFileBeforeOpen).toHaveBeenCalledWith(target);
		expect(cs.switchConversation).not.toHaveBeenCalled();
		expect(cs.emit).toHaveBeenCalledWith(
			expect.objectContaining({ type: "notice", level: "error", text: expect.stringContaining("RELOAD_SENTINEL") }),
		);
		expect(cs.openingSessions.size).toBe(0);
	});

	it("磁盘指纹未变化时继续复用内存会话", async () => {
		const { cs, target, conv } = setup();
		conv.transcriptSig = cs.transcriptFileSig(target);
		await cs.switchSession(target);
		expect(cs.switchConversation).toHaveBeenCalledWith("old");
		expect(cs.repairTranscriptFileBeforeOpen).not.toHaveBeenCalled();
	});

	it("会话正在运行时即使磁盘变化也不重载，避免打断轮次", async () => {
		const { cs, target, conv } = setup();
		conv.session.isStreaming = true;
		await cs.switchSession(target);
		expect(cs.switchConversation).toHaveBeenCalledWith("old");
		expect(cs.repairTranscriptFileBeforeOpen).not.toHaveBeenCalled();
	});

	it("按 sessionId 打开时发现陈旧也转入磁盘重载", async () => {
		const { cs, target } = setup();
		cs.loadSessionInfos = vi.fn(async () => [{ id: "s", path: target }]);
		await cs.switchSession("", "s");
		expect(cs.repairTranscriptFileBeforeOpen).toHaveBeenCalledWith(target);
		expect(cs.switchConversation).not.toHaveBeenCalled();
	});

	it("switchConversation 命中陈旧内存会话时转由 switchSession 重载（含当前活动会话）", async () => {
		const { cs, target } = setup();
		delete cs.switchConversation;
		cs.switchSession = vi.fn(async () => {});
		await cs.switchConversation("old");
		expect(cs.switchSession).toHaveBeenCalledWith(target);
		expect(cs.flushSnapshot).not.toHaveBeenCalled();
	});

	it("非活动的陈旧会话在重载前被清理", async () => {
		const { cs, target } = setup();
		cs.activeId = "other";
		cs.removeConversation = vi.fn((id: string) => {
			cs.convs.delete(id);
		});
		await cs.switchSession(target);
		expect(cs.removeConversation).toHaveBeenCalledWith("old");
		expect(cs.repairTranscriptFileBeforeOpen).toHaveBeenCalledWith(target);
	});
});
