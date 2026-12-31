import { describe, expect, it, vi } from "vitest";
import { isConcurrentHostCommand } from "../../server/domains/command-routing.js";
import { MultiEngineBroker } from "../../server/multi-engine.js";
import { computeStructuredDigest } from "../../server/multi-engine-merge.js";
import type { DispatchSession, EngineService } from "../../server/engine-service.js";
import type { EngineId, ServerMessage } from "../../server/protocol.js";

function makeFakeSession(engine: EngineId): DispatchSession {
	return {
		cwd: "/tmp/proj",
		flushSnapshot: vi.fn(),
		pushProjects: vi.fn(async () => {}),
		listSessions: vi.fn(async () => {}),
		searchSessions: vi.fn(async () => {}),
		setActive: vi.fn(),
	} as unknown as DispatchSession;
}

function makeFakeService(engine: EngineId, session: DispatchSession, onAttach?: () => Promise<void>): EngineService {
	let attached = false;
	return {
		engine,
		get: vi.fn(() => (attached ? session : undefined)),
		attach: vi.fn(async () => {
			if (onAttach) await onAttach();
			attached = true;
			return session;
		}),
		detach: vi.fn(),
		getSettingsSnapshot: vi.fn(() => ({})),
	} as unknown as EngineService;
}

describe("DF-02 队列串行协调、并发直通与流式 digest", () => {
	it("switch_engine 经 runSerialized 挂起期间，并发发出的 prompt / switch_session 必须等待切引擎完成后路由到新引擎", async () => {
		let releaseAttach!: () => void;
		const attachGate = new Promise<void>((r) => {
			releaseAttach = r;
		});
		const piSession = makeFakeSession("pi");
		const codexSession = makeFakeSession("codex");
		const piSvc = makeFakeService("pi", piSession);
		const codexSvc = makeFakeService("codex", codexSession, () => attachGate);
		const sent: ServerMessage[] = [];
		const broker = new MultiEngineBroker({
			clientId: "c-race",
			initialEngine: "pi",
			allEngines: ["pi", "codex"],
			ensureEngine: (e) => (e === "codex" ? codexSvc : piSvc),
			probeEngine: async () => ({ installed: true }),
			send: (m) => {
				sent.push(m);
			},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine }) as unknown as ServerMessage,
			onEngineChanged: vi.fn(),
		});

		await broker.attachInitial();
		expect(broker.getActiveEngine()).toBe("pi");

		const events: string[] = [];
		// 模拟 switch_engine 走 runSerialized 并在 codex attach 上挂起
		const switchPromise = broker.runSerialized(async () => {
			events.push("switch:start");
			await broker.switchActiveEngine("codex");
			events.push("switch:done");
		});

		// 切引擎尚未完成时立刻发出 prompt 与 switch_session
		const promptPromise = broker.routeMessage({ type: "prompt", text: "hi" } as any).then((res) => {
			events.push(`prompt:${res.targetCs === codexSession ? "codex" : "pi"}`);
			return res;
		});
		const switchSessionPromise = broker
			.routeMessage({ type: "switch_session", path: "/tmp/s1.jsonl" } as any)
			.then((res) => {
				events.push(`switch_session:${res.targetCs === codexSession ? "codex" : "pi"}`);
				return res;
			});

		// 放行切引擎
		await Promise.resolve();
		releaseAttach();

		const [, promptRes, sessionRes] = await Promise.all([switchPromise, promptPromise, switchSessionPromise]);
		expect(broker.getActiveEngine()).toBe("codex");
		expect(promptRes.targetCs).toBe(codexSession);
		expect(sessionRes.targetCs).toBe(codexSession);
		expect(events).toEqual(["switch:start", "switch:done", "prompt:codex", "switch_session:codex"]);
	});

	it("list_sessions / search_sessions / list_projects 为并发只读命令，不被挂起的 routeTail 阻塞", async () => {
		expect(isConcurrentHostCommand("list_sessions")).toBe(true);
		expect(isConcurrentHostCommand("search_sessions")).toBe(true);
		expect(isConcurrentHostCommand("list_projects")).toBe(true);
		expect(isConcurrentHostCommand("prompt")).toBe(false);

		let releaseBlocker!: () => void;
		const blocker = new Promise<void>((r) => {
			releaseBlocker = r;
		});
		const piSession = makeFakeSession("pi");
		const piSvc = makeFakeService("pi", piSession);
		const broker = new MultiEngineBroker({
			clientId: "c-concurrent",
			initialEngine: "pi",
			allEngines: ["pi"],
			ensureEngine: () => piSvc,
			probeEngine: async () => ({ installed: true }),
			send: () => {},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine }) as unknown as ServerMessage,
			onEngineChanged: vi.fn(),
		});
		await broker.attachInitial();

		const blocked = broker.runSerialized(async () => {
			await blocker;
		});

		// routeTail 被占住时，list_projects 仍可立即返回
		const res = await broker.routeMessage({ type: "list_projects" });
		expect(res.handled).toBe(false);
		expect(res.targetCs).toBe(piSession);

		releaseBlocker();
		await blocked;
	});

	it("computeStructuredDigest 对深层字段变更敏感，并忽略 undefined 属性", () => {
		const a = computeStructuredDigest({
			type: "conversations",
			activeId: "c1",
			conversations: [{ id: "c1", title: "A", count: 1, extra: undefined }],
		});
		const b = computeStructuredDigest({
			type: "conversations",
			activeId: "c1",
			conversations: [{ id: "c1", title: "A", count: 1 }],
		});
		const c = computeStructuredDigest({
			type: "conversations",
			activeId: "c1",
			conversations: [{ id: "c1", title: "A", count: 2 }],
		});
		expect(a).toBe(b);
		expect(a).not.toBe(c);
	});
});
