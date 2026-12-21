import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientStateStore } from "../../server/client-state.js";
import {
	AgyAcpDriver,
	MockAgentDriver,
	UniversalSession,
	UniversalSessionStore,
} from "../../server/universal/index.js";
import type { UniversalTurn } from "../../server/universal/universal-prompt-types.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

describe("ACP session_info_update 异步标题回写", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("AgyAcpDriver 在 activeTurns 为空时仍能拦截 session_info_update 并触发回调，回放抑制期间忽略", () => {
		const driver = new AgyAcpDriver("/tmp");
		const received: Array<{ sid: string; title: string }> = [];
		driver.onSessionTitleUpdate((sid, title) => {
			received.push({ sid, title });
		});

		const internals = driver as unknown as {
			handleAcpMessage: (proc: unknown, msg: Record<string, unknown>) => void;
			suppressReplaySessionIds: Set<string>;
		};
		const proc = { pid: 12345 };

		// 主回合已结束（activeTurns 为空）时到达的异步标题通知
		internals.handleAcpMessage(proc, {
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "sid-async-1",
				update: {
					sessionUpdate: "session_info_update",
					title: "简单问候",
				},
			},
		});
		expect(received).toEqual([{ sid: "sid-async-1", title: "简单问候" }]);

		// session/load 回放抑制期间应跳过
		internals.suppressReplaySessionIds.add("sid-replay-1");
		internals.handleAcpMessage(proc, {
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "sid-replay-1",
				update: {
					sessionUpdate: "session_info_update",
					title: "不应触发",
				},
			},
		});
		expect(received).toEqual([{ sid: "sid-async-1", title: "简单问候" }]);
	});

	it("UniversalSession 收到引擎推送的标题后更新 uconv-*，但跳过手动重命名、子代理与原生 agy-* 会话", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "len-title-update-"));
		tempDirs.push(dataDir);
		const cwd = "/tmp";
		const store = new UniversalSessionStore(dataDir, "agy-quick");

		let titleListener: ((sid: string, title: string) => void) | undefined;
		const driver = new MockAgentDriver(cwd);
		(
			driver as unknown as { onSessionTitleUpdate: (fn: (sid: string, title: string) => void) => void }
		).onSessionTitleUpdate = (fn) => {
			titleListener = fn;
		};

		const sent: unknown[] = [];
		const session = new UniversalSession({
			clientId: "c-test",
			cwd,
			dataDir,
			send: (msg) => sent.push(msg),
			store,
			driver,
			driverFactory: () => new MockAgentDriver(cwd),
			engine: "agy-quick",
		});

		const convUconv: UniversalConversation = {
			id: "uconv-1000-abcd",
			title: "你好",
			driverSessionId: "drv-sid-1",
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		};
		const convAgy = {
			id: "agy-drv-sid-2",
			title: "旧标题",
			driverSessionId: "drv-sid-2",
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		};
		const convSubagent = {
			id: "uconv-sub-1",
			title: "子代理任务",
			driverSessionId: "drv-sid-3",
			isSubagent: true,
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		};

		const internals = session as unknown as {
			conversations: Map<string, typeof convUconv>;
			activeConvId: string;
		};
		internals.conversations.set(convUconv.id, convUconv);
		internals.conversations.set(convAgy.id, convAgy);
		internals.conversations.set(convSubagent.id, convSubagent);
		internals.activeConvId = convUconv.id;

		expect(titleListener).toBeDefined();
		titleListener!("drv-sid-1", "User Says Hello");
		expect(convUconv.title).toBe("User Says Hello");

		// 原生 agy-* 与子代理不被修改
		titleListener!("drv-sid-2", "不应覆盖原生");
		titleListener!("drv-sid-3", "不应覆盖子代理");
		expect(convAgy.title).toBe("旧标题");
		expect(convSubagent.title).toBe("子代理任务");

		// 手动重命名后，后续推送不再覆盖
		await session.renameConversation(convUconv.id, "我的自定义标题");
		expect(convUconv.titleManual).toBe(true);
		titleListener!("drv-sid-1", "再次推送的标题");
		expect(convUconv.title).toBe("我的自定义标题");

		await session.dispose();
	});

	it("首轮后台结束（!isFg）且 turnDriver 同步 dispose 后，3s/8s 两档补查仍能回写 summary 标题", async () => {
		vi.useFakeTimers();
		try {
			const dataDir = mkdtempSync(join(tmpdir(), "len-title-bg-"));
			tempDirs.push(dataDir);
			const cwd = "/tmp/proj-bg";
			const store = new UniversalSessionStore(dataDir, "agy");
			const stateStore = new ClientStateStore(join(dataDir, "client-state.json"));

			let disposed = false;
			const fetchSessionTitle = vi
				.fn()
				.mockResolvedValueOnce(null)
				.mockResolvedValueOnce(null)
				.mockResolvedValueOnce("后台首轮自动标题");
			const bgDriver = new MockAgentDriver(cwd);
			(bgDriver as unknown as { fetchSessionTitle: (sid: string) => Promise<string | null> }).fetchSessionTitle =
				fetchSessionTitle;
			const origDispose = bgDriver.dispose.bind(bgDriver);
			bgDriver.dispose = () => {
				disposed = true;
				origDispose();
			};

			const session = new UniversalSession({
				clientId: "c-bg",
				cwd,
				dataDir,
				send: () => {},
				store,
				stateStore,
				driver: new MockAgentDriver(cwd),
				driverFactory: (nextCwd) => new MockAgentDriver(nextCwd),
				engine: "agy",
			});

			const conv: UniversalConversation = {
				id: "uconv-bg-1",
				title: "临时首句",
				driverSessionId: "cas-bg-1",
				createdAt: 1000,
				updatedAt: 1000,
				messages: [],
				isEphemeral: false,
			};
			const bgTurn: UniversalTurn = {
				conv,
				cwd,
				model: "agy-model",
				thinking: "off",
				driver: bgDriver,
				driverSessionId: "cas-bg-1",
				isFirstTurn: true,
				contextWindow: 128000,
				firstTokenAt: null,
				segStartAt: null,
				segLastAt: null,
				activeGenMs: 0,
				streamChunkCount: 0,
				inToolWait: false,
				streamingMessage: null,
				streamingThinking: "",
				streamingText: "",
				pendingToolResults: [],
				steeringQueue: [],
				invocationAnchors: [],
				awaitingInvocationAnchor: false,
				pendingThinkingBlock: null,
				activeThinkingBlock: null,
			};
			const internals = session as unknown as {
				conversations: Map<string, UniversalConversation>;
				bgTurns: Map<string, UniversalTurn>;
			};
			internals.conversations.set(conv.id, conv);
			internals.bgTurns.set(conv.id, bgTurn);

			session.finalizeTurn({ sessionId: "cas-bg-1" }, bgTurn);
			// 后台收尾同步释放了 turnDriver，但标题拉取挂在会话层不受影响
			expect(disposed).toBe(true);
			await Promise.resolve();
			expect(fetchSessionTitle).toHaveBeenCalledTimes(1);
			expect(conv.title).toBe("临时首句");

			await vi.advanceTimersByTimeAsync(3000);
			await Promise.resolve();
			expect(fetchSessionTitle).toHaveBeenCalledTimes(2);
			expect(conv.title).toBe("临时首句");

			await vi.advanceTimersByTimeAsync(8000);
			await Promise.resolve();
			expect(fetchSessionTitle).toHaveBeenCalledTimes(3);
			expect(conv.title).toBe("后台首轮自动标题");
			expect(stateStore.getSessionTitle(cwd, conv.id)).toBe("后台首轮自动标题");

			await session.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("首轮跨工作区结束（turn.cwd !== this.cwd）时，标题按原 turn.cwd 落盘并通知协同端", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "len-title-cross-cwd-"));
		tempDirs.push(dataDir);
		const cwdA = "/tmp/proj-a";
		const cwdB = "/tmp/proj-b";
		const store = new UniversalSessionStore(dataDir, "agy");
		const stateStore = new ClientStateStore(join(dataDir, "client-state.json"));
		const peerNotified: Array<{ cwd: string; convId: string; title?: string }> = [];

		const bgDriver = new MockAgentDriver(cwdA);
		(bgDriver as unknown as { fetchSessionTitle: (sid: string) => Promise<string | null> }).fetchSessionTitle = vi
			.fn()
			.mockResolvedValue("跨目录自动标题");

		const session = new UniversalSession({
			clientId: "c-cross",
			cwd: cwdB,
			dataDir,
			send: () => {},
			store,
			stateStore,
			driver: new MockAgentDriver(cwdB),
			driverFactory: (nextCwd) => new MockAgentDriver(nextCwd),
			engine: "agy",
			notifyPeerViewers: (targetCwd, convId, opts) => {
				peerNotified.push({ cwd: targetCwd, convId, title: opts?.conv?.title });
			},
		});

		const conv: UniversalConversation = {
			id: "uconv-cross-1",
			title: "原始首句",
			driverSessionId: "cas-cross-1",
			cwd: cwdA,
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		};
		const bgTurn: UniversalTurn = {
			conv,
			cwd: cwdA,
			model: "agy-model",
			thinking: "off",
			driver: bgDriver,
			driverSessionId: "cas-cross-1",
			isFirstTurn: true,
			contextWindow: 128000,
			firstTokenAt: null,
			segStartAt: null,
			segLastAt: null,
			activeGenMs: 0,
			streamChunkCount: 0,
			inToolWait: false,
			streamingMessage: null,
			streamingThinking: "",
			streamingText: "",
			pendingToolResults: [],
			steeringQueue: [],
			invocationAnchors: [],
			awaitingInvocationAnchor: false,
			pendingThinkingBlock: null,
			activeThinkingBlock: null,
		};
		(session as unknown as { bgTurns: Map<string, UniversalTurn> }).bgTurns.set(conv.id, bgTurn);

		session.finalizeTurn({ sessionId: "cas-cross-1" }, bgTurn);
		await vi.waitFor(() => {
			expect(conv.title).toBe("跨目录自动标题");
		});
		await store.flush();

		expect(stateStore.getSessionTitle(cwdA, conv.id)).toBe("跨目录自动标题");
		expect(stateStore.getSessionTitle(cwdB, conv.id)).toBeUndefined();
		expect(store.loadConversation(cwdA, conv.id)?.title).toBe("跨目录自动标题");
		expect(peerNotified.some((p) => p.cwd === cwdA && p.convId === conv.id && p.title === "跨目录自动标题")).toBe(true);

		await session.dispose();
	});

	it("switchDriverSlot 复用旧 driver 时重新绑定监听，标题回调落到新会话而非旧会话", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "len-title-reuse-"));
		tempDirs.push(dataDir);
		const cwdA = "/tmp/proj-reuse-a";
		const cwdB = "/tmp/proj-reuse-b";
		const store = new UniversalSessionStore(dataDir, "agy");

		let currentListener: ((sid: string, title: string) => void) | undefined;
		const reusableDriver = new MockAgentDriver(cwdB);
		(reusableDriver as unknown as { hasLiveProcess: () => boolean }).hasLiveProcess = () => true;
		(
			reusableDriver as unknown as { onSessionTitleUpdate: (fn: (sid: string, title: string) => void) => void }
		).onSessionTitleUpdate = (fn) => {
			currentListener = fn;
		};
		// 模拟该 driver 之前曾绑定过另一个旧 session 的监听
		const staleReceived: string[] = [];
		reusableDriver.onSessionTitleUpdate?.((_sid, title) => staleReceived.push(title));

		const session = new UniversalSession({
			clientId: "c-reuse",
			cwd: cwdA,
			dataDir,
			send: () => {},
			store,
			driver: new MockAgentDriver(cwdA),
			driverFactory: (nextCwd) => new MockAgentDriver(nextCwd),
			engine: "agy",
		});

		const convB: UniversalConversation = {
			id: "uconv-reuse-b",
			title: "初始标题",
			driverSessionId: "cas-reuse-b",
			cwd: cwdB,
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		};
		const internals = session as unknown as {
			conversations: Map<string, UniversalConversation>;
			driverSlots: Map<string, MockAgentDriver>;
			resolveDriverSlotKey: (cwd: string, model?: string) => string;
		};
		internals.conversations.set(convB.id, convB);
		const slotKeyB = internals.resolveDriverSlotKey(cwdB);
		internals.driverSlots.set(slotKeyB, reusableDriver);

		session.switchDriverSlot(cwdB, undefined, convB);
		expect(currentListener).toBeDefined();
		currentListener!("cas-reuse-b", "复用后归属新会话的标题");

		expect(staleReceived).toEqual([]);
		expect(convB.title).toBe("复用后归属新会话的标题");

		await session.dispose();
	});

	it("手动改名或首轮中止时，不发起标题拉取也不覆盖标题", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "len-title-guard-"));
		tempDirs.push(dataDir);
		const cwd = "/tmp/proj-guard";
		const store = new UniversalSessionStore(dataDir, "agy");
		const fetchSessionTitle = vi.fn().mockResolvedValue("不应写入的标题");
		const driver = new MockAgentDriver(cwd);
		(driver as unknown as { fetchSessionTitle: (sid: string) => Promise<string | null> }).fetchSessionTitle =
			fetchSessionTitle;

		const session = new UniversalSession({
			clientId: "c-guard",
			cwd,
			dataDir,
			send: () => {},
			store,
			driver,
			driverFactory: (nextCwd) => new MockAgentDriver(nextCwd),
			engine: "agy",
		});

		const manualConv: UniversalConversation = {
			id: "uconv-guard-1",
			title: "用户手动标题",
			titleManual: true,
			driverSessionId: "cas-guard-1",
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		};
		const abortedConv: UniversalConversation = {
			id: "uconv-guard-2",
			title: "中止前标题",
			driverSessionId: "cas-guard-2",
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		};
		const makeTurn = (conv: UniversalConversation): UniversalTurn => ({
			conv,
			cwd,
			model: "agy-model",
			thinking: "off",
			driver,
			driverSessionId: conv.driverSessionId ?? null,
			isFirstTurn: true,
			contextWindow: 128000,
			firstTokenAt: null,
			segStartAt: null,
			segLastAt: null,
			activeGenMs: 0,
			streamChunkCount: 0,
			inToolWait: false,
			streamingMessage: null,
			streamingThinking: "",
			streamingText: "",
			pendingToolResults: [],
			steeringQueue: [],
			invocationAnchors: [],
			awaitingInvocationAnchor: false,
			pendingThinkingBlock: null,
			activeThinkingBlock: null,
		});

		session.finalizeTurn({ sessionId: "cas-guard-1" }, makeTurn(manualConv));
		session.finalizeTurn({ sessionId: "cas-guard-2" }, makeTurn(abortedConv), { aborted: true, stopReason: "aborted" });
		await Promise.resolve();

		expect(fetchSessionTitle).not.toHaveBeenCalled();
		expect(manualConv.title).toBe("用户手动标题");
		expect(abortedConv.title).toBe("中止前标题");

		await session.dispose();
	});
});
