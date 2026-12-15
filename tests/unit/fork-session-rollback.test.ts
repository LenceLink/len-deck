import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { ClientSession } from "../../server/agent-service.js";
import { fakeClientSession } from "../helpers/fake-session.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const sdk = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	return { ...sdk, createAgentSessionRuntime: vi.fn() };
});

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function targetConversation() {
	const session = {
		sessionFile: undefined,
		thinkingLevel: null,
		agent: { state: { model: null } },
		sessionManager: {
			isPersisted: () => false,
			getBranch: () => [],
		},
	};
	return {
		id: "target",
		cwd: "/tmp/fork-project",
		title: "Target",
		listed: true,
		session,
		runtime: { session, dispose: vi.fn(async () => {}) },
		terminals: { killAll: vi.fn() },
	};
}

function makeSession() {
	const target = targetConversation();
	const displaced = { id: "displaced", cwd: target.cwd, listed: true };
	const terminals = { killAll: vi.fn() };
	const runtime = { session: target.session, dispose: vi.fn(async () => {}) };
	const cs = fakeClientSession({
		activeId: target.id,
		convs: new Map([[target.id, target]]),
		agentDir: "/tmp/fork-agent",
		stateStore: { dataDir: "/tmp/fork-data" },
		settingsSvc: { current: {} },
		quiesceBlocked: vi.fn(() => false),
		resolveMessageEntry: vi.fn(() => ({ id: "entry-1", type: "message" })),
		nextConversationId: vi.fn(() => "forked"),
		makeTerminalManager: vi.fn(() => terminals),
		makeRuntimeFactory: vi.fn(() => ({})),
		makeConversation: vi.fn((rt: unknown, id: string) => ({
			id,
			cwd: target.cwd,
			title: "Forked",
			listed: true,
			runtime: rt,
			session: target.session,
			terminals,
		})),
		displaceActive: vi.fn(() => displaced),
		projectedOpenSlots: vi.fn(() => 1),
		removeConversation: vi.fn(),
		bindSession: vi.fn(async () => {}),
		invalidateSessionInfos: vi.fn(),
		scheduleSessionsRefresh: vi.fn(),
		emit: vi.fn(),
		flushSnapshot: vi.fn(),
	}) as any;
	return { cs, target, displaced, terminals, runtime };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("forkSession 发布顺序与 bindSession 失败回滚", () => {
	it("bindSession 失败时不发布新会话、不移除旧会话，并回滚 activeId", async () => {
		const { cs, target, terminals, runtime } = makeSession();
		vi.spyOn(SessionManager, "create").mockReturnValue({} as any);
		vi.mocked(createAgentSessionRuntime).mockResolvedValue(runtime as any);
		cs.bindSession.mockRejectedValue(new Error("bind failed"));

		await cs.forkSession("entry-1", "at");

		expect(cs.convs.has("forked")).toBe(false);
		expect(cs.convs.get(target.id)).toBe(target);
		expect(cs.activeId).toBe(target.id);
		expect(cs.removeConversation).not.toHaveBeenCalled();
		expect(runtime.dispose).toHaveBeenCalledTimes(1);
		expect(terminals.killAll).toHaveBeenCalledTimes(1);
		expect(cs.emit).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "notice",
				level: "error",
				text: expect.stringContaining("bind failed"),
			}),
		);
	});

	it("bindSession 成功后才发布新会话并移除被顶替会话", async () => {
		const { cs, displaced, terminals, runtime } = makeSession();
		vi.spyOn(SessionManager, "create").mockReturnValue({} as any);
		vi.mocked(createAgentSessionRuntime).mockResolvedValue(runtime as any);
		const gate = deferred<void>();
		cs.bindSession.mockReturnValue(gate.promise);

		const pending = cs.forkSession("entry-1", "at");
		await vi.waitFor(() => expect(cs.bindSession).toHaveBeenCalledTimes(1));
		expect(cs.convs.has("forked")).toBe(true);
		expect(cs.activeId).toBe("forked");
		expect(cs.removeConversation).not.toHaveBeenCalled();

		gate.resolve();
		await pending;
		expect(cs.convs.has("forked")).toBe(true);
		expect(cs.activeId).toBe("forked");
		expect(cs.removeConversation).toHaveBeenCalledExactlyOnceWith(displaced.id);
		expect(runtime.dispose).not.toHaveBeenCalled();
		expect(terminals.killAll).not.toHaveBeenCalled();
	});
});
