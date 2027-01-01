import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientStateStore } from "../../server/client-state.js";
import { AgyConnectClient } from "../../server/universal/agy/agy-connect-client.js";
import {
	AgyAcpDriver,
	MockAgentDriver,
	UniversalSession,
	UniversalSessionStore,
} from "../../server/universal/index.js";
import { buildPromptEventSink } from "../../server/universal/universal-prompt-sink.js";
import type { UniversalPromptRunnerHost, UniversalTurn } from "../../server/universal/universal-prompt-types.js";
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
			onIdleUpdate: (msg: Record<string, unknown>) => void;
			suppressReplaySessionIds: Set<string>;
		};

		// 主回合已结束（activeTurns 为空）时到达的异步标题通知
		internals.onIdleUpdate({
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
		internals.onIdleUpdate({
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

	it("首轮结束优先走 watchSessionTitle 主动推送（非首轮历史会话不注册），dispose 后推送仍可回写标题", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "len-title-watch-"));
		tempDirs.push(dataDir);
		const cwd = "/tmp/proj-watch";
		const store = new UniversalSessionStore(dataDir, "agy");
		const stateStore = new ClientStateStore(join(dataDir, "client-state.json"));

		const fetchSessionTitle = vi.fn().mockResolvedValue("不应走轮询");
		let pushTitle: ((title: string) => void) | undefined;
		const unsub = vi.fn();
		const watchSessionTitle = vi.fn((_sid: string, cb: (title: string) => void) => {
			pushTitle = cb;
			return unsub;
		});
		const bgDriver = new MockAgentDriver(cwd);
		(bgDriver as unknown as { fetchSessionTitle: typeof fetchSessionTitle }).fetchSessionTitle = fetchSessionTitle;
		(bgDriver as unknown as { watchSessionTitle: typeof watchSessionTitle }).watchSessionTitle = watchSessionTitle;

		const session = new UniversalSession({
			clientId: "c-watch",
			cwd,
			dataDir,
			send: () => {},
			store,
			stateStore,
			driver: new MockAgentDriver(cwd),
			driverFactory: (nextCwd) => new MockAgentDriver(nextCwd),
			engine: "agy",
		});

		const makeConv = (id: string, sid: string): UniversalConversation => ({
			id,
			title: "初始标题",
			driverSessionId: sid,
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		});
		const makeTurn = (conv: UniversalConversation, isFirstTurn: boolean): UniversalTurn => ({
			conv,
			cwd,
			model: "agy-model",
			thinking: "off",
			driver: bgDriver,
			driverSessionId: conv.driverSessionId ?? null,
			isFirstTurn,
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

		const histConv = makeConv("uconv-hist-1", "cas-hist-1");
		const newConv = makeConv("uconv-new-1", "cas-new-1");
		(session as unknown as { bgTurns: Map<string, UniversalTurn> }).bgTurns.set(histConv.id, makeTurn(histConv, false));
		(session as unknown as { bgTurns: Map<string, UniversalTurn> }).bgTurns.set(newConv.id, makeTurn(newConv, true));

		// 非首轮历史会话不注册订阅
		session.finalizeTurn({ sessionId: "cas-hist-1" }, makeTurn(histConv, false));
		expect(watchSessionTitle).not.toHaveBeenCalled();

		// 新会话首轮结束注册订阅（不触发轮询），收到推送后立即回写并退订
		session.finalizeTurn({ sessionId: "cas-new-1" }, makeTurn(newConv, true));
		expect(watchSessionTitle).toHaveBeenCalledTimes(1);
		expect(watchSessionTitle).toHaveBeenCalledWith("cas-new-1", expect.any(Function));
		expect(fetchSessionTitle).not.toHaveBeenCalled();

		pushTitle!("主动推送的新标题");
		expect(unsub).toHaveBeenCalledTimes(1);
		expect(newConv.title).toBe("主动推送的新标题");
		expect(histConv.title).toBe("初始标题");
		expect(stateStore.getSessionTitle(cwd, newConv.id)).toBe("主动推送的新标题");

		await session.dispose();
	});

	it("AgyConnectClient.watchSessionTitle 仅向白名单新会话回调并忽略首帧历史会话，收到后自动关流", async () => {
		let abortSeen = false;
		const encodeFrame = (obj: unknown): Uint8Array => {
			const payload = Buffer.from(JSON.stringify(obj), "utf8");
			const frame = Buffer.alloc(5 + payload.length);
			frame[0] = 0;
			frame.writeUInt32BE(payload.length, 1);
			payload.copy(frame, 5);
			return new Uint8Array(frame);
		};
		let enqueueFrame!: (chunk: Uint8Array) => void;
		const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
			init?.signal?.addEventListener("abort", () => {
				abortSeen = true;
			});
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					enqueueFrame = (chunk) => controller.enqueue(chunk);
					// 首帧含历史会话标题（不应触发）及新会话空标题
					controller.enqueue(
						encodeFrame({
							updates: {
								"cas-hist-only": { summary: "历史旧会话标题" },
								"cas-new-target": { summary: "" },
							},
						}),
					);
				},
			});
			return new Response(stream, {
				status: 200,
				headers: { "Content-Type": "application/connect+json" },
			});
		});

		const client = new AgyConnectClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
		vi.spyOn(client, "discoverServer").mockResolvedValue({
			port: 36487,
			csrfToken: "tok-test",
			pid: 1,
		} as Awaited<ReturnType<AgyConnectClient["discoverServer"]>>);

		const received: string[] = [];
		client.watchSessionTitle("cas-new-target", (title) => received.push(title));

		await vi.waitFor(() => {
			expect(fetchImpl).toHaveBeenCalledTimes(1);
		});
		// 首帧历史会话不会触发新会话回调，且流仍保持打开等待新会话增量
		expect(received).toEqual([]);
		expect(abortSeen).toBe(false);

		// 增量帧推送新会话 annotations.title 后立刻回调并自动关闭长流
		enqueueFrame(
			encodeFrame({
				updates: {
					"cas-new-target": { annotations: { title: "Chinese Greeting" } },
				},
			}),
		);
		await vi.waitFor(() => {
			expect(received).toEqual(["Chinese Greeting"]);
		});
		expect(abortSeen).toBe(true);
	});

	it("首轮 onSessionStarted 拿到 sessionId 即实时订阅标题（运行中途即可出标题），不重复注册，中止时自动退订", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "len-title-early-watch-"));
		tempDirs.push(dataDir);
		const cwd = "/tmp/proj-early-watch";
		const store = new UniversalSessionStore(dataDir, "agy");
		const stateStore = new ClientStateStore(join(dataDir, "client-state.json"));

		const pushMap = new Map<string, (title: string) => void>();
		const unsubMap = new Map<string, ReturnType<typeof vi.fn>>();
		const watchSessionTitle = vi.fn((sid: string, cb: (title: string) => void) => {
			pushMap.set(sid, cb);
			const unsub = vi.fn();
			unsubMap.set(sid, unsub);
			return unsub;
		});
		const driver = new MockAgentDriver(cwd);
		(driver as unknown as { watchSessionTitle: typeof watchSessionTitle }).watchSessionTitle = watchSessionTitle;

		const session = new UniversalSession({
			clientId: "c-early",
			cwd,
			dataDir,
			send: () => {},
			store,
			stateStore,
			driver,
			driverFactory: (nextCwd) => new MockAgentDriver(nextCwd),
			engine: "agy",
		});

		const makeConv = (id: string): UniversalConversation => ({
			id,
			title: "首句截断",
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		});
		const makeTurn = (conv: UniversalConversation, isFirstTurn: boolean): UniversalTurn => ({
			conv,
			cwd,
			model: "agy-model",
			thinking: "off",
			driver,
			driverSessionId: null,
			isFirstTurn,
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

		// 1) 非首轮历史会话 onSessionStarted 不注册
		const histConv = makeConv("uconv-early-hist");
		const histTurn = makeTurn(histConv, false);
		const histSink = buildPromptEventSink(session as unknown as UniversalPromptRunnerHost, {
			turn: histTurn,
			conv: histConv,
			turnDriver: driver,
			isForeground: () => true,
		});
		histSink.onSessionStarted?.("cas-early-hist");
		expect(watchSessionTitle).not.toHaveBeenCalled();

		// 2) 新会话首轮 onSessionStarted 立即注册，未结束前就能实时回写标题，finalizeTurn 不重复注册
		const liveConv = makeConv("uconv-early-live");
		const liveTurn = makeTurn(liveConv, true);
		const liveSink = buildPromptEventSink(session as unknown as UniversalPromptRunnerHost, {
			turn: liveTurn,
			conv: liveConv,
			turnDriver: driver,
			isForeground: () => true,
		});
		liveSink.onSessionStarted?.("cas-early-live");
		expect(watchSessionTitle).toHaveBeenCalledTimes(1);
		expect(watchSessionTitle).toHaveBeenCalledWith("cas-early-live", expect.any(Function));

		pushMap.get("cas-early-live")!("运行中途实时标题");
		expect(liveConv.title).toBe("运行中途实时标题");
		expect(unsubMap.get("cas-early-live")).toHaveBeenCalledTimes(1);

		session.finalizeTurn({ sessionId: "cas-early-live" }, liveTurn);
		expect(watchSessionTitle).toHaveBeenCalledTimes(1);

		// 3) 新会话首轮未出标题前被用户中止，finalizeTurn 自动退订清理
		const abortConv = makeConv("uconv-early-abort");
		const abortTurn = makeTurn(abortConv, true);
		const abortSink = buildPromptEventSink(session as unknown as UniversalPromptRunnerHost, {
			turn: abortTurn,
			conv: abortConv,
			turnDriver: driver,
			isForeground: () => true,
		});
		abortSink.onSessionStarted?.("cas-early-abort");
		expect(watchSessionTitle).toHaveBeenCalledTimes(2);
		session.finalizeTurn({ sessionId: "cas-early-abort" }, abortTurn, { aborted: true, stopReason: "aborted" });
		expect(unsubMap.get("cas-early-abort")).toHaveBeenCalledTimes(1);

		await session.dispose();
	});

	it("首轮运行中切走项目（conversations 已清空）后收到 driver 推送标题，仍按原 cwd 落盘", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "len-title-bg-push-"));
		tempDirs.push(dataDir);
		const cwdA = "/tmp/proj-bg-title-a";
		const cwdB = "/tmp/proj-bg-title-b";
		const store = new UniversalSessionStore(dataDir, "agy");
		const stateStore = new ClientStateStore(join(dataDir, "client-state.json"));

		let titleListener: ((sid: string, title: string) => void) | undefined;
		const driverA = new MockAgentDriver(cwdA);
		(
			driverA as unknown as { onSessionTitleUpdate: (fn: (sid: string, title: string) => void) => void }
		).onSessionTitleUpdate = (fn) => {
			titleListener = fn;
		};

		const session = new UniversalSession({
			clientId: "c-bg-title",
			cwd: cwdB,
			dataDir,
			send: () => {},
			store,
			stateStore,
			driver: driverA,
			driverFactory: (nextCwd) => new MockAgentDriver(nextCwd),
			engine: "agy",
		});

		const convA: UniversalConversation = {
			id: "uconv-bg-title-1",
			title: "默认首句",
			driverSessionId: "sid-bg-1",
			cwd: cwdA,
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		};
		const bgTurn: UniversalTurn = {
			conv: convA,
			cwd: cwdA,
			model: "agy-model",
			thinking: "off",
			driver: driverA,
			driverSessionId: "sid-bg-1",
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
		// 模拟 setCwd 切走项目后：conversations 已清空，运行中的会话只留在 bgTurns
		(session as unknown as { bgTurns: Map<string, UniversalTurn> }).bgTurns.set(convA.id, bgTurn);
		expect(
			(session as unknown as { conversations: Map<string, UniversalConversation> }).conversations.has(convA.id),
		).toBe(false);

		titleListener!("sid-bg-1", "跨项目后台推送标题");
		expect(convA.title).toBe("跨项目后台推送标题");
		await vi.waitFor(() => {
			expect(store.loadConversation(cwdA, convA.id)?.title).toBe("跨项目后台推送标题");
		});
		expect(stateStore.getSessionTitle(cwdA, convA.id)).toBe("跨项目后台推送标题");
		expect(stateStore.getSessionTitle(cwdB, convA.id)).toBeUndefined();

		await session.dispose();
	});

	it("driver 声明不支持标题订阅（如 Magpie 路由）时，首轮开始与结束兜底都不再注册无效 watch", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "len-title-no-sync-"));
		tempDirs.push(dataDir);
		const cwd = "/tmp/proj-no-title-sync";
		const store = new UniversalSessionStore(dataDir, "agy");

		const watchSessionTitle = vi.fn(() => () => {});
		const fetchSessionTitle = vi.fn().mockResolvedValue(null);
		const driver = new MockAgentDriver(cwd);
		(
			driver as unknown as {
				watchSessionTitle: typeof watchSessionTitle;
				fetchSessionTitle: typeof fetchSessionTitle;
				supportsSessionTitleSync: () => boolean;
			}
		).watchSessionTitle = watchSessionTitle;
		(driver as unknown as { fetchSessionTitle: typeof fetchSessionTitle }).fetchSessionTitle = fetchSessionTitle;
		(driver as unknown as { supportsSessionTitleSync: () => boolean }).supportsSessionTitleSync = () => false;

		const session = new UniversalSession({
			clientId: "c-no-sync",
			cwd,
			dataDir,
			send: () => {},
			store,
			driver,
			driverFactory: (nextCwd) => new MockAgentDriver(nextCwd),
			engine: "agy",
		});

		const conv: UniversalConversation = {
			id: "uconv-no-sync-1",
			title: "首句截断",
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		};
		const turn: UniversalTurn = {
			conv,
			cwd,
			model: "agy-model",
			thinking: "off",
			driver,
			driverSessionId: null,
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

		const sink = buildPromptEventSink(session as unknown as UniversalPromptRunnerHost, {
			turn,
			conv,
			turnDriver: driver,
			isForeground: () => true,
		});
		sink.onSessionStarted?.("cas-no-sync");
		expect(watchSessionTitle).not.toHaveBeenCalled();
		expect(turn.titleSyncStarted).toBeUndefined();

		session.finalizeTurn({ sessionId: "cas-no-sync" }, turn);
		expect(watchSessionTitle).not.toHaveBeenCalled();
		expect(fetchSessionTitle).not.toHaveBeenCalled();

		await session.dispose();
	});
});
