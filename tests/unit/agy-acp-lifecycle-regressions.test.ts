import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEventSink } from "../../server/universal/driver-base.js";

const { spawnMock, resolveProxyMock, maybeCleanupMock, resolveGeminiRouteMock } = vi.hoisted(() => ({
	spawnMock: vi.fn(),
	resolveProxyMock: vi.fn(async () => ({ proxyKey: "proxy-a", env: { TEST_PROXY: "1" } })),
	maybeCleanupMock: vi.fn(),
	resolveGeminiRouteMock: vi.fn((model?: string) =>
		model && model.includes("magpie")
			? { routeKey: "magpie", geminiDir: "/tmp/.gemini-magpie" }
			: { routeKey: "official", geminiDir: null },
	),
}));

vi.mock("../../server/spawn-child.js", () => ({
	spawnChildPiped: (...args: unknown[]) => spawnMock(...args),
}));

vi.mock("../../server/engine-cli.js", () => ({
	resolveEngineCliLaunch: (_engine: string, opts?: { executablePath?: string }) => ({
		file: opts?.executablePath || "fake-agy",
		args: [],
	}),
}));

vi.mock("../../server/domains/billion-context-proxy.js", () => ({
	registerBillionContextDriver: () => () => {},
	maybeCleanupAfterAgyTurn: (driver: unknown) => maybeCleanupMock(driver),
	resolveAgyProxyEnv: () => resolveProxyMock(),
}));

vi.mock("../../server/domains/agy-magpie-route.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../server/domains/agy-magpie-route.js")>();
	return {
		...actual,
		resolveAgyGeminiRoute: (model?: string) => resolveGeminiRouteMock(model),
	};
});

import { AgyAcpDriver } from "../../server/universal/drivers/agy-acp.js";

type FakeChild = EventEmitter & {
	pid: number;
	stdin: PassThrough;
	stdout: PassThrough;
	stderr: PassThrough;
	killed: boolean;
	exitCode: number | null;
	kill: ReturnType<typeof vi.fn>;
	messages: any[];
	emitJson: (payload: Record<string, unknown>) => void;
};

function makeFakeChild(
	handler: (msg: any, child: FakeChild) => unknown | Promise<unknown>,
	pid = 5000 + Math.floor(Math.random() * 1000),
): { child: FakeChild; kill: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> } {
	const child = new EventEmitter() as FakeChild;
	child.pid = pid;
	child.stdin = new PassThrough();
	child.stdout = new PassThrough();
	child.stderr = new PassThrough();
	child.killed = false;
	child.exitCode = null;
	child.messages = [];
	const closeNow = () => {
		if (child.killed) return;
		child.killed = true;
		child.exitCode = 0;
		queueMicrotask(() => child.emit("close", 0, null));
	};
	child.kill = vi.fn(() => {
		closeNow();
		return true;
	});
	const stop = vi.fn(async () => {
		closeNow();
	});
	child.stdin.on("end", () => closeNow());
	child.emitJson = (payload: Record<string, unknown>) => {
		child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
	};
	let buf = "";
	child.stdin.on("data", (chunk: Buffer | string) => {
		buf += String(chunk);
		let idx: number;
		while ((idx = buf.indexOf("\n")) >= 0) {
			const line = buf.slice(0, idx).trim();
			buf = buf.slice(idx + 1);
			if (!line) continue;
			const msg = JSON.parse(line);
			child.messages.push(msg);
			Promise.resolve(handler(msg, child))
				.then((result) => {
					if (msg.id !== undefined && result !== undefined) {
						child.emitJson({ id: msg.id, result: result as Record<string, unknown> });
					}
				})
				.catch((err) => {
					if (msg.id !== undefined) {
						child.emitJson({
							id: msg.id,
							error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
						});
					}
				});
		}
	});
	return { child, kill: child.kill, stop };
}

function makeSink(overrides: Partial<AgentEventSink> = {}): AgentEventSink & {
	texts: string[];
	errors: Array<string | Error>;
	completes: any[];
	steerRejections: Array<{ text: string; reason: string }>;
} {
	const texts: string[] = [];
	const errors: Array<string | Error> = [];
	const completes: any[] = [];
	const steerRejections: Array<{ text: string; reason: string }> = [];
	return {
		texts,
		errors,
		completes,
		steerRejections,
		onThinkingDelta: vi.fn(),
		onTextDelta: vi.fn((d: string) => texts.push(d)),
		onToolStart: vi.fn(),
		onToolEnd: vi.fn(),
		onTurnComplete: vi.fn((meta?: any) => completes.push(meta)),
		onError: vi.fn((err: string | Error) => errors.push(err)),
		onSteerRejected: vi.fn((text: string, reason: string) => steerRejections.push({ text, reason })),
		...overrides,
	};
}

describe("AgyAcpDriver 真实生命周期回归（经真实 AcpAgentDriver + 假子进程）", () => {
	beforeEach(() => {
		spawnMock.mockReset();
		resolveProxyMock.mockResolvedValue({ proxyKey: "proxy-a", env: { TEST_PROXY: "1" } });
		maybeCleanupMock.mockReset();
		resolveGeminiRouteMock.mockClear();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("P0-1：切非 bypass 权限重建常驻进程后，activeSkipPermissions 与 activeProxyKey 保持新值不误杀新进程", async () => {
		const first = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "s-p01" };
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return undefined;
		});
		const second = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/resume") return { sessionId: "s-p01" };
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return undefined;
		});
		spawnMock.mockReturnValueOnce(first).mockReturnValueOnce(second);

		const driver = new AgyAcpDriver("/tmp/ws-p01");
		const sink1 = makeSink();
		await driver.sendPrompt("turn 1", undefined, sink1);
		expect(driver.getActiveProxyKey()).toBe("proxy-a");
		expect(driver.hasLiveProcess()).toBe(true);

		// 切到 default（skipPermissions=false）后发第二轮，重建新进程；旧进程 stop 钩子绝不能覆盖新进程配置
		driver.setPermissionMode("default");
		const sink2 = makeSink();
		await driver.sendPrompt("turn 2", undefined, sink2);
		expect(spawnMock).toHaveBeenCalledTimes(2);
		expect(driver.getActiveProxyKey()).toBe("proxy-a");
		expect(driver.activeSkipPermissions).toBe(false);
		expect(driver.hasLiveProcess()).toBe(true);
		expect(second.child.killed).toBe(false);
		await driver.dispose();
	});

	it("P0-2：并发 ensurePersistentConnection 严格串行去重，只启动一个常驻进程", async () => {
		const spawned = makeFakeChild(async (msg) => {
			if (msg.method === "initialize") {
				await new Promise((r) => setTimeout(r, 20));
				return { protocolVersion: 1 };
			}
			return undefined;
		});
		spawnMock.mockReturnValue(spawned);

		const driver = new AgyAcpDriver("/tmp/ws-p02");
		const ensure = () => (driver as any).ensurePersistentConnection();
		const [c1, c2] = await Promise.all([ensure(), ensure()]);
		expect(c1).toBe(c2);
		expect(spawnMock).toHaveBeenCalledTimes(1);
		await driver.dispose();
	});

	it("P0-3 + P1-3：compact 期间处理权限请求且阻塞并发 sendPrompt 直到压缩结束不串 sink", async () => {
		let releaseCompact!: () => void;
		const order: string[] = [];
		const fake = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/resume") return { sessionId: "s-p03" };
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/prompt") {
				const text = msg.params?.prompt?.[0]?.text ?? "";
				if (text.startsWith("/compact")) {
					order.push("compact-start");
					// compact 期间发权限请求，应走 onCustomRequest 而非被 idle 拒绝为 -32601
					c.emitJson({
						id: "compact-perm-1",
						method: "session/request_permission",
						params: {
							sessionId: "s-p03",
							toolCall: { toolCallId: "tc-1", title: "bash" },
							options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow" }],
						},
					});
					c.emitJson({
						method: "session/update",
						params: {
							sessionId: "s-p03",
							update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "摘要完成" } },
						},
					});
					return new Promise((resolve) => {
						releaseCompact = () => {
							order.push("compact-end");
							resolve({ stopReason: "end_turn" });
						};
					});
				}
				order.push("normal-prompt");
				c.emitJson({
					method: "session/update",
					params: {
						sessionId: "s-p03",
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "普通回复" } },
					},
				});
				return { stopReason: "end_turn" };
			}
			return undefined;
		});
		spawnMock.mockReturnValue(fake);

		const driver = new AgyAcpDriver("/tmp/ws-p03");
		driver.setPermissionMode("autoPick");
		await driver.resumeSession("s-p03");
		const compactPromise = driver.compactSession();
		await vi.waitFor(() => expect(order).toContain("compact-start"));
		// 核验权限请求被 bypass 模式正常响应而非 -32601 报错
		await vi.waitFor(() => {
			const resp = fake.child.messages.find((m) => m.id === "compact-perm-1" && m.method === undefined);
			expect(resp?.result).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
		});

		const normalSink = makeSink();
		const normalPromise = driver.sendPrompt("hello", undefined, normalSink);
		await new Promise((r) => setTimeout(r, 25));
		// compact 未结束前，普通消息绝不提前发出
		expect(order).not.toContain("normal-prompt");

		releaseCompact();
		const compactRes = await compactPromise;
		await normalPromise;
		expect(compactRes.ok).toBe(true);
		expect(order).toEqual(["compact-start", "compact-end", "normal-prompt"]);
		expect(normalSink.texts.join("")).toBe("普通回复");
		expect(normalSink.completes).toHaveLength(1);
		await driver.dispose();
	});

	it("P0-4：beforeFinishTurn 抛错时通过 sink.onError 发出终态，不再静默吞错", async () => {
		const fake = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "s-p04" };
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/prompt") {
				// 模拟正常 end_turn 返回时 closingProcess 已被外部置为 true
				(driver as any).closingProcess = true;
				return { stopReason: "end_turn" };
			}
			return undefined;
		});
		spawnMock.mockReturnValue(fake);

		const driver = new AgyAcpDriver("/tmp/ws-p04");
		const sink = makeSink();
		await driver.sendPrompt("hi", undefined, sink);
		expect(sink.errors).toHaveLength(1);
		expect(String(sink.errors[0])).toContain("进程已停止");
		expect(sink.completes).toHaveLength(0);
		await driver.dispose();
	});

	it("P1-2：空闲 configureSession 权限模式切换失败时，不留下僵尸 activeTurn", async () => {
		const fake = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/resume") return { sessionId: "s-p12" };
			if (msg.method === "session/set_mode") throw new Error("mode rejected");
			return undefined;
		});
		spawnMock.mockReturnValue(fake);

		const driver = new AgyAcpDriver("/tmp/ws-p12");
		driver.setPermissionMode("plan");
		await driver.resumeSession("s-p12");
		const res = await driver.compactSession();
		expect(res.ok).toBe(false);
		expect(driver.activeTurns.size).toBe(0);
		expect(driver.hasActiveTurn()).toBe(false);
		await driver.dispose();
	});

	it("P1-4：快速双 steer 拒绝后不触发 unhandledRejection 且前序回合正常收口", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (err: unknown) => unhandled.push(err);
		process.on("unhandledRejection", onUnhandled);
		let promptCount = 0;
		let finishFirst!: () => void;
		let rejectSecond!: (err: Error) => void;
		let finishThird!: () => void;
		const fake = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "s-p14" };
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/prompt") {
				promptCount++;
				if (promptCount === 1) {
					return new Promise((resolve) => {
						finishFirst = () => resolve({ stopReason: "end_turn" });
					});
				}
				if (promptCount === 2) {
					return new Promise((_resolve, reject) => {
						rejectSecond = reject;
					});
				}
				return new Promise((resolve) => {
					finishThird = () => resolve({ stopReason: "end_turn" });
				});
			}
			return undefined;
		});
		spawnMock.mockReturnValue(fake);

		try {
			const driver = new AgyAcpDriver("/tmp/ws-p14");
			const sink = makeSink();
			const turnDone = driver.sendPrompt("base", undefined, sink);
			await vi.waitFor(() => expect(promptCount).toBe(1));

			const s1 = driver.steerTurn("s-p14", "steer-1");
			await vi.waitFor(() => expect(promptCount).toBe(2));
			const s2 = driver.steerTurn("s-p14", "steer-2");
			await vi.waitFor(() => expect(promptCount).toBe(3));

			// 被覆盖的第二个 steer 随后拒绝，绝不能变成 unhandledRejection
			rejectSecond(new Error("busy"));
			finishFirst();
			finishThird();
			await Promise.all([s1, s2, turnDone]);
			await new Promise((r) => setTimeout(r, 20));
			expect(unhandled).toEqual([]);
			expect(sink.completes).toHaveLength(1);
			await driver.dispose();
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("P1-5 + P2-1：非 dispose 的 abort 在引擎响应 cancel 时保留常驻进程复用，且活跃回合不丢失其他会话标题更新", async () => {
		let resolvePrompt!: (v: unknown) => void;
		const fake = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "s-p15" };
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/prompt") {
				// 活跃期间收到另一会话的标题更新，应照常转发给 sessionTitleListener
				c.emitJson({
					method: "session/update",
					params: {
						sessionId: "other-session-bg",
						update: { sessionUpdate: "session_info_update", title: "后台会话新标题" },
					},
				});
				return new Promise((resolve) => {
					resolvePrompt = resolve;
				});
			}
			if (msg.method === "session/cancel") {
				resolvePrompt?.({ stopReason: "cancelled" });
			}
			return undefined;
		});
		spawnMock.mockReturnValue(fake);

		const driver = new AgyAcpDriver("/tmp/ws-p15");
		const titles: Array<{ sid: string; title: string }> = [];
		driver.onSessionTitleUpdate((sid, title) => titles.push({ sid, title }));

		const sink = makeSink();
		const turnPromise = driver.sendPrompt("long task", undefined, sink);
		await vi.waitFor(() => expect(resolvePrompt).toBeDefined());
		await vi.waitFor(() => expect(titles).toEqual([{ sid: "other-session-bg", title: "后台会话新标题" }]));

		await driver.abort();
		await turnPromise;
		// 优雅 cancel 在宽限内收口：保留常驻进程，不再强杀
		expect(fake.child.killed).toBe(false);
		expect(driver.hasLiveProcess()).toBe(true);
		// dispose 才会强杀常驻进程
		await driver.dispose();
		expect(fake.child.killed).toBe(true);
	});

	it("R2-P0-1：旧连接延迟退出时，setPermissionMode 后立刻开启的新回合状态不被旧 stopPersistent 回调清空", async () => {
		const first = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "s-r2p01" };
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/prompt") return { stopReason: "end_turn" };
			return undefined;
		});
		// 模拟旧进程停止需要 60ms（远慢于新回合拉起）
		let releaseOldStop!: () => void;
		first.child.stdin.removeAllListeners("end");
		first.stop.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					releaseOldStop = () => {
						first.child.killed = true;
						first.child.exitCode = 0;
						first.child.emit("close", 0, null);
						resolve();
					};
				}),
		);
		let finishSecondPrompt!: () => void;
		const second = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/resume") return { sessionId: "s-r2p01" };
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/prompt") {
				return new Promise((resolve) => {
					finishSecondPrompt = () => {
						c.emitJson({
							method: "session/update",
							params: {
								sessionId: "s-r2p01",
								update: { sessionUpdate: "agent_message_chunk", content: { text: "after-old-stop" } },
							},
						});
						resolve({ stopReason: "end_turn" });
					};
				});
			}
			return undefined;
		});
		spawnMock.mockReturnValueOnce(first).mockReturnValueOnce(second);

		const driver = new AgyAcpDriver("/tmp/ws-r2p01");
		await driver.sendPrompt("turn 1", undefined, makeSink());

		// 切权限触发异步 stopPersistent（不等待旧进程退出），紧接着发起新回合
		driver.setPermissionMode("default");
		const sink2 = makeSink();
		const turn2 = driver.sendPrompt("turn 2", undefined, sink2);
		await vi.waitFor(() => expect(finishSecondPrompt).toBeDefined());

		// 此时释放旧进程停止 promise，旧回调绝不能清空新回合的 activeTurns
		releaseOldStop?.();
		await new Promise((r) => setTimeout(r, 20));
		finishSecondPrompt();
		await turn2;
		expect(sink2.texts.join("")).toBe("after-old-stop");
		expect(sink2.completes).toHaveLength(1);
		await driver.dispose();
	});

	it("R2-P0-2 + P0-3：随手问空闲连续复用同进程不重拉，切 Magpie 模型时透传 resolvedModel 路由并切进程", async () => {
		const spawnArgsList: string[][] = [];
		const makeQaChild = (prefix: string) =>
			makeFakeChild((msg, c) => {
				if (msg.method === "initialize") return { protocolVersion: 1 };
				if (msg.method === "session/new") return { sessionId: `${prefix}-${Date.now()}` };
				if (msg.method === "session/set_model") return {};
				if (msg.method === "session/close") return {};
				if (msg.method === "session/prompt") {
					c.emitJson({
						method: "session/update",
						params: {
							sessionId: msg.params.sessionId,
							update: { sessionUpdate: "agent_message_chunk", content: { text: `ans-${prefix}` } },
						},
					});
					return { stopReason: "end_turn" };
				}
				return undefined;
			});
		const officialChild = makeQaChild("official");
		const magpieChild = makeQaChild("magpie");
		spawnMock.mockImplementation((opts: { args: string[] }) => {
			spawnArgsList.push(opts.args);
			return spawnArgsList.length === 1 ? officialChild : magpieChild;
		});

		const driver = new AgyAcpDriver("/tmp/ws-r2p02", { extraArgs: ["--agent", "quick-ask"] });
		// 连续两次官方随手问：空闲状态下必须复用同一进程（只 spawn 1 次）
		const r1 = await driver.runEphemeralPrompt({ messages: [{ role: "user", content: "q1" }] });
		const r2 = await driver.runEphemeralPrompt({ messages: [{ role: "user", content: "q2" }] });
		expect(r1.text).toBe("ans-official");
		expect(r2.text).toBe("ans-official");
		expect(spawnMock).toHaveBeenCalledTimes(1);

		// 切 Magpie 模型：必须按 resolvedModel 计算路由，重启并带入 --gemini-dir
		const r3 = await driver.runEphemeralPrompt({
			messages: [{ role: "user", content: "q3" }],
			model: "agy-acp/magpie-pro",
		});
		expect(r3.text).toBe("ans-magpie");
		expect(spawnMock).toHaveBeenCalledTimes(2);
		expect(spawnArgsList[1]).toContain("/tmp/.gemini-magpie");
		await driver.dispose();
	});

	it("R2-P0-3 + P0-5：主回合流式生成期间，并发 forkSession 与 runEphemeralPrompt 不误杀进程且随手问完整收到正文", async () => {
		let finishMain!: () => void;
		const fake = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") {
				return { sessionId: msg.params?.cwd === "/tmp/ws-r2p05" ? "s-main" : "s-ephemeral" };
			}
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/fork") return { sessionId: "s-forked" };
			if (msg.method === "session/close") return {};
			if (msg.method === "session/prompt") {
				if (msg.params.sessionId === "s-main") {
					return new Promise((resolve) => {
						finishMain = () => {
							c.emitJson({
								method: "session/update",
								params: {
									sessionId: "s-main",
									update: { sessionUpdate: "agent_message_chunk", content: { text: "main-reply" } },
								},
							});
							resolve({ stopReason: "end_turn" });
						};
					});
				}
				c.emitJson({
					method: "session/update",
					params: {
						sessionId: msg.params.sessionId,
						update: { sessionUpdate: "agent_message_chunk", content: { text: "qa-concurrent-ok" } },
					},
				});
				return { stopReason: "end_turn" };
			}
			return undefined;
		});
		spawnMock.mockReturnValue(fake);

		const driver = new AgyAcpDriver("/tmp/ws-r2p05");
		const mainSink = makeSink();
		const mainPromise = driver.sendPrompt("main prompt", undefined, mainSink);
		await vi.waitFor(() => expect(finishMain).toBeDefined());

		// 主回合运行期间并发 forkSession + runEphemeralPrompt
		const forked = await driver.forkSession("s-main");
		expect(forked).toBe("s-forked");
		const qaRes = await driver.runEphemeralPrompt({ messages: [{ role: "user", content: "side question" }] });
		expect(qaRes.text).toBe("qa-concurrent-ok");
		expect(spawnMock).toHaveBeenCalledTimes(1);
		expect(fake.child.killed).toBe(false);

		finishMain();
		await mainPromise;
		expect(mainSink.texts.join("")).toBe("main-reply");
		expect(mainSink.completes).toHaveLength(1);
		await driver.dispose();
	});

	it("R2-P0-4：abort(false) 优雅宽限期内调用 dispose() 立即强杀子进程，不遗留孤儿连接", async () => {
		let resolvePrompt!: (v: unknown) => void;
		const fake = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "s-r2p04" };
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/prompt") {
				return new Promise((resolve) => {
					resolvePrompt = resolve;
				});
			}
			// 延迟 40ms 才响应 cancel，使 abort(false) 处于优雅宽限等待中
			if (msg.method === "session/cancel") {
				setTimeout(() => resolvePrompt?.({ stopReason: "cancelled" }), 40);
			}
			return undefined;
		});
		spawnMock.mockReturnValue(fake);

		const driver = new AgyAcpDriver("/tmp/ws-r2p04");
		const turnPromise = driver.sendPrompt("long", undefined, makeSink());
		await vi.waitFor(() => expect(resolvePrompt).toBeDefined());

		const gracefulAbort = driver.abort(false);
		await new Promise((r) => setTimeout(r, 5));
		await driver.dispose();
		await Promise.all([gracefulAbort, turnPromise]);

		expect(fake.child.killed).toBe(true);
		expect(driver.hasLiveProcess()).toBe(false);
	});

	it("R2-P1-1：主 RPC 未返回时快速连续双 steer，中间 RPC 的用量与两次插话气泡全部保留", async () => {
		let promptCount = 0;
		let finish1!: () => void;
		let finish2!: () => void;
		let finish3!: () => void;
		const fake = makeFakeChild((msg) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "s-r2p11" };
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/prompt") {
				promptCount++;
				if (promptCount === 1) {
					return new Promise((resolve) => {
						finish1 = () => resolve({ stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10 } });
					});
				}
				if (promptCount === 2) {
					return new Promise((resolve) => {
						finish2 = () => resolve({ stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 20 } });
					});
				}
				return new Promise((resolve) => {
					finish3 = () => resolve({ stopReason: "end_turn", usage: { inputTokens: 300, outputTokens: 30 } });
				});
			}
			return undefined;
		});
		spawnMock.mockReturnValue(fake);

		const userChunks: string[] = [];
		const sink = makeSink({ onUserMessageChunk: (text) => userChunks.push(text) });
		const driver = new AgyAcpDriver("/tmp/ws-r2p11");
		const turnDone = driver.sendPrompt("base", undefined, sink);
		await vi.waitFor(() => expect(promptCount).toBe(1));

		const s1 = driver.steerTurn("s-r2p11", "插话一");
		await vi.waitFor(() => expect(promptCount).toBe(2));
		const s2 = driver.steerTurn("s-r2p11", "插话二");
		await vi.waitFor(() => expect(promptCount).toBe(3));

		// 主 RPC 返回后中间 steer1 也随后返回，最后 steer2 结束
		finish1();
		await new Promise((r) => setTimeout(r, 10));
		finish2();
		await new Promise((r) => setTimeout(r, 10));
		finish3();
		await Promise.all([s1, s2, turnDone]);

		expect(userChunks).toEqual(["插话一", "插话二"]);
		expect(sink.completes).toHaveLength(1);
		expect(sink.completes[0].usage).toMatchObject({ inputTokens: 600, outputTokens: 60 });
		await driver.dispose();
	});

	it("R2-P1-2：elicitation/create 携带不匹配 sessionId 时返回 -32601 拒绝，不弹给当前活跃会话", async () => {
		let finishPrompt!: () => void;
		const fake = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "s-active" };
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/prompt") {
				c.emitJson({
					id: 901,
					method: "elicitation/create",
					params: {
						sessionId: "s-other-session",
						requestedSchema: { properties: { choice: { type: "string", enum: ["a", "b"] } } },
					},
				});
				return new Promise((resolve) => {
					finishPrompt = () => resolve({ stopReason: "end_turn" });
				});
			}
			return undefined;
		});
		spawnMock.mockReturnValue(fake);

		const onQuestionRequest = vi.fn();
		const sink = makeSink({ supportsQuestion: true, onQuestionRequest });
		const driver = new AgyAcpDriver("/tmp/ws-r2p12");
		const turnPromise = driver.sendPrompt("hello", undefined, sink);
		await vi.waitFor(() => expect(finishPrompt).toBeDefined());
		await vi.waitFor(() =>
			expect(fake.child.messages.some((m) => m.id === 901 && m.error?.code === -32601)).toBe(true),
		);
		expect(onQuestionRequest).not.toHaveBeenCalled();

		finishPrompt();
		await turnPromise;
		await driver.dispose();
	});

	it("R2-P1-3：主回合与随手问收尾调用 maybeCleanupAfterAgyTurn 时 hasActiveTurn 均已为 false", async () => {
		const fake = makeFakeChild((msg, c) => {
			if (msg.method === "initialize") return { protocolVersion: 1 };
			if (msg.method === "session/new") return { sessionId: "s-r2p13" };
			if (msg.method === "session/set_mode") return {};
			if (msg.method === "session/close") return {};
			if (msg.method === "session/prompt") {
				c.emitJson({
					method: "session/update",
					params: {
						sessionId: msg.params.sessionId,
						update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } },
					},
				});
				return { stopReason: "end_turn" };
			}
			return undefined;
		});
		spawnMock.mockReturnValue(fake);

		const activeStatesAtCleanup: boolean[] = [];
		const driver = new AgyAcpDriver("/tmp/ws-r2p13");
		maybeCleanupMock.mockImplementation((drv: AgyAcpDriver) => {
			activeStatesAtCleanup.push(drv.hasActiveTurn());
		});

		await driver.sendPrompt("hello", undefined, makeSink());
		await driver.runEphemeralPrompt({ messages: [{ role: "user", content: "qa" }] });
		expect(activeStatesAtCleanup).toEqual([false, false]);
		await driver.dispose();
	});
});
