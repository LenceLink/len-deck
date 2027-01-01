import { describe, expect, it, vi } from "vitest";
import { UniversalSession } from "../../server/universal/universal-session.js";
import {
	bindAgyNativeDriverListeners,
	onAgyExternalInteractionResolved,
	onAgyExternalModelChanged,
	parseUpdateStepsArgs,
	retireSupersededAgyDriverSession,
	scheduleAgySessionTitleSync,
	syncAgyBackgroundTasks,
	syncAgyPlanSteps,
	type AgySessionAdapterHost,
} from "../../server/universal/agy/agy-session-adapter.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

function makeConv(id: string, extra: Partial<UniversalConversation> = {}): UniversalConversation {
	return {
		id,
		title: "测试会话",
		messages: [],
		createdAt: 1,
		updatedAt: 1,
		...extra,
	} as unknown as UniversalConversation;
}

function makeHost(overrides: Partial<AgySessionAdapterHost> = {}): AgySessionAdapterHost {
	const host: AgySessionAdapterHost = {
		cwd: "/ws",
		engine: "agy",
		driver: { id: "agy" },
		activeConvId: "active",
		disposed: false,
		isStreaming: false,
		turnConvId: null,
		currentModel: "agy/model-a",
		thinkingLevel: "medium",
		clientId: "client-1",
		conversations: new Map(),
		agyBgTasks: new Map(),
		agyOneShotTimers: new Set(),
		agyRollbackSyncSuppressed: new Set(),
		store: {
			queueWrite: vi.fn(),
			saveConversation: vi.fn(),
			deleteConversation: vi.fn(async () => {}),
		},
		approvalCoordinator: { resolve: vi.fn(() => true) },
		pendingQuestions: new Map(),
		isConvStreaming: vi.fn(() => false),
		pushLocalBgTasksChanged: vi.fn(),
		ensureAgyBgPoll: vi.fn(),
		applyPlanStepsToBoard: vi.fn(),
		convCwdFor: vi.fn(() => "/ws"),
		emitConvEvent: vi.fn(),
		emitQuestionQueue: vi.fn(),
		pushSessionsForCwd: vi.fn(async () => {}),
		notifyPeerViewers: vi.fn(),
		restoreConversationModel: vi.fn(async () => {}),
		reconcileAgyStatsFromMessages: vi.fn(() => false),
		flushSnapshot: vi.fn(),
		emitNotice: vi.fn(),
		findConversationByDriverSessionId: vi.fn(() => undefined),
		requestApproval: vi.fn(),
		requestQuestion: vi.fn(),
		applyAgyNativeExternalSnapshot: vi.fn(),
		watchAgyTranscript: vi.fn(),
		syncAgyWakeupForConv: vi.fn(() => false),
		isConvStreamingLocal: vi.fn(() => false),
		scheduleThrottledSnapshot: vi.fn(),
		applyContextUsageUpdate: vi.fn(),
		...overrides,
	};
	return host;
}

describe("agy-session-adapter 纯等价抽离", () => {
	describe("retireSupersededAgyDriverSession", () => {
		it("屏蔽旧分叉镜像：从内存移除并删除持久化镜像会话", async () => {
			const mirror = makeConv("agy-old-sid");
			const conversations = new Map<string, UniversalConversation>([[mirror.id, mirror]]);
			const host = makeHost({ conversations });
			await retireSupersededAgyDriverSession(host, makeConv("uconv-1"), "old-sid");
			expect(conversations.has("agy-old-sid")).toBe(false);
			expect(host.store.deleteConversation).toHaveBeenCalledWith("/ws", "agy-old-sid");
		});

		it("当前会话自身就是原生 agy-<sid> 镜像时不得误删自己", async () => {
			const mirror = makeConv("agy-old-sid");
			const conversations = new Map<string, UniversalConversation>([[mirror.id, mirror]]);
			const host = makeHost({ conversations });
			await retireSupersededAgyDriverSession(host, mirror, "old-sid");
			expect(conversations.has("agy-old-sid")).toBe(true);
			expect(host.store.deleteConversation).not.toHaveBeenCalled();
		});

		it("旧会话正被激活或流式使用时只删持久化，不删内存副本", async () => {
			const mirror = makeConv("agy-old-sid");
			const conversations = new Map<string, UniversalConversation>([[mirror.id, mirror]]);
			const host = makeHost({ conversations, activeConvId: "agy-old-sid" });
			await retireSupersededAgyDriverSession(host, makeConv("uconv-1"), "old-sid");
			expect(conversations.has("agy-old-sid")).toBe(true);
			expect(host.store.deleteConversation).toHaveBeenCalledWith("/ws", "agy-old-sid");
		});

		it("空 sessionId / 非 agy 驱动直接跳过", async () => {
			const host = makeHost();
			await retireSupersededAgyDriverSession(host, makeConv("uconv-1"), undefined);
			await retireSupersededAgyDriverSession(host, makeConv("uconv-1"), "");
			expect(host.store.deleteConversation).not.toHaveBeenCalled();

			const nonAgy = makeHost({ driver: { id: "claude-code" } });
			await retireSupersededAgyDriverSession(nonAgy, makeConv("uconv-1"), "old-sid");
			expect(nonAgy.store.deleteConversation).not.toHaveBeenCalled();
		});

		it("持久化删除失败时吞掉异常并告警，不阻断回滚流程", async () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const host = makeHost({
				store: {
					queueWrite: vi.fn(),
					saveConversation: vi.fn(),
					deleteConversation: vi.fn(async () => {
						throw new Error("disk full");
					}),
				},
			});
			await expect(retireSupersededAgyDriverSession(host, makeConv("uconv-1"), "old-sid")).resolves.toBeUndefined();
			expect(warn).toHaveBeenCalled();
			warn.mockRestore();
		});
	});

	describe("syncAgyPlanSteps", () => {
		it("规范化 update_steps 参数并同步到任务看板", () => {
			const host = makeHost();
			syncAgyPlanSteps(host, "conv-1", [
				{ title: "第一步", status: "in_progress" },
				{ title: "第二步", status: "completed" },
				{ title: "第三步", status: "failed" },
				{ title: "第四步", status: "unknown" },
			]);
			expect(host.applyPlanStepsToBoard).toHaveBeenCalledWith("conv-1", { cwd: "/ws" }, [
				{ id: "step-1", title: "第一步", status: "in_progress" },
				{ id: "step-2", title: "第二步", status: "done" },
				{ id: "step-3", title: "第三步", status: "failed" },
				{ id: "step-4", title: "第四步", status: "pending" },
			]);
		});

		it("空值 / 非数组 / 空数组不触发看板更新", () => {
			const host = makeHost();
			syncAgyPlanSteps(host, "conv-1", null);
			syncAgyPlanSteps(host, "conv-1", "not-array");
			syncAgyPlanSteps(host, "conv-1", []);
			syncAgyPlanSteps(host, "conv-1", [null, 1, "x"]);
			expect(host.applyPlanStepsToBoard).not.toHaveBeenCalled();
		});

		it("parseUpdateStepsArgs 忽略非法项并兼容 skipped", () => {
			expect(parseUpdateStepsArgs([{ title: "跳过", status: "skipped" }])).toEqual([
				{ id: "step-1", title: "跳过", status: "done" },
			]);
		});
	});

	describe("syncAgyBackgroundTasks", () => {
		it("同步新增任务并保留会话标题与日志路径，重复同步不重复通知", () => {
			const conv = makeConv("conv-1", { title: "构建会话" });
			const host = makeHost({ conversations: new Map([[conv.id, conv]]) });
			const tasks = [{ taskId: "t1", name: "构建", command: "npm run build", logPath: "/tmp/build.log" }];

			syncAgyBackgroundTasks(host, "conv-1", tasks);
			const item = host.agyBgTasks.get("t1");
			expect(item).toMatchObject({
				taskId: "t1",
				name: "构建",
				command: "npm run build",
				status: "agy-readonly",
				origin: "conv-1",
				originTitle: "构建会话",
				originCwd: "/ws",
				logPath: "/tmp/build.log",
			});
			expect(host.pushLocalBgTasksChanged).toHaveBeenCalledTimes(1);

			syncAgyBackgroundTasks(host, "conv-1", tasks);
			expect(host.pushLocalBgTasksChanged).toHaveBeenCalledTimes(1);
		});

		it("远端任务列表移除后清理对应任务与一次性定时器", () => {
			const host = makeHost();
			host.agyBgTasks.set("t1", {
				taskId: "t1",
				kind: "job",
				name: "构建",
				status: "agy-readonly",
				origin: "conv-1",
			} as never);
			host.agyOneShotTimers.add("t1");
			host.agyBgTasks.set("other", {
				taskId: "other",
				kind: "job",
				name: "其他会话任务",
				status: "agy-readonly",
				origin: "conv-2",
			} as never);

			syncAgyBackgroundTasks(host, "conv-1", []);
			expect(host.agyBgTasks.has("t1")).toBe(false);
			expect(host.agyOneShotTimers.has("t1")).toBe(false);
			expect(host.agyBgTasks.has("other")).toBe(true);
			expect(host.pushLocalBgTasksChanged).toHaveBeenCalledTimes(1);
		});

		it("空值任务与缺少 taskId 的条目被忽略且不触发变更", () => {
			const host = makeHost();
			syncAgyBackgroundTasks(host, "conv-1", null as never);
			syncAgyBackgroundTasks(host, "conv-1", [{ taskId: "", name: "bad" }]);
			expect(host.agyBgTasks.size).toBe(0);
			expect(host.pushLocalBgTasksChanged).not.toHaveBeenCalled();
		});

		it("跨工作区切换后保留已有任务 originCwd，并允许显式传入 originCwd 与刷新 originTitle", () => {
			const conv = makeConv("conv-1", { title: "旧标题" });
			const host = makeHost({ cwd: "/ws-a", conversations: new Map([[conv.id, conv]]) });
			syncAgyBackgroundTasks(host, "conv-1", [{ taskId: "t1", name: "构建" }], "/ws-a");
			expect(host.agyBgTasks.get("t1")?.originCwd).toBe("/ws-a");

			// 模拟用户切换到工作区 B 后再收到该会话的后台任务更新，且未显式传入 originCwd
			host.cwd = "/ws-b";
			conv.title = "新标题";
			syncAgyBackgroundTasks(host, "conv-1", [{ taskId: "t1", name: "构建" }]);
			expect(host.agyBgTasks.get("t1")?.originCwd).toBe("/ws-a");
			expect(host.agyBgTasks.get("t1")?.originTitle).toBe("新标题");
			expect(host.pushLocalBgTasksChanged).toHaveBeenCalledTimes(2);
		});
	});

	describe("scheduleAgySessionTitleSync", () => {
		it("摘要流超时后自动退订并回退单次 fetchTitle，同时刷新在跑后台任务 originTitle", async () => {
			vi.useFakeTimers();
			try {
				const conv = makeConv("uconv-1", { title: "" });
				const host = makeHost({ cwd: "/ws-a", conversations: new Map([[conv.id, conv]]) });
				host.agyBgTasks.set("t1", {
					taskId: "t1",
					kind: "job",
					name: "长构建",
					status: "agy-readonly",
					origin: conv.id,
					originTitle: undefined,
					originCwd: "/ws-a",
				} as never);

				const unsub = vi.fn();
				const watchTitle = vi.fn(() => unsub);
				const fetchTitle = vi.fn(async () => "自动生成的新标题");

				scheduleAgySessionTitleSync(host, {
					conv,
					turnCwd: "/ws-a",
					sessionId: "sid-1",
					watchTitle,
					fetchTitle,
					watchTimeoutMs: 5000,
				});

				expect(watchTitle).toHaveBeenCalledTimes(1);
				expect(unsub).not.toHaveBeenCalled();

				await vi.advanceTimersByTimeAsync(5000);
				expect(unsub).toHaveBeenCalledTimes(1);
				expect(fetchTitle).toHaveBeenCalledWith("sid-1");
				expect(conv.title).toBe("自动生成的新标题");
				expect(host.agyBgTasks.get("t1")?.originTitle).toBe("自动生成的新标题");
				expect(host.pushLocalBgTasksChanged).toHaveBeenCalledTimes(1);
			} finally {
				vi.useRealTimers();
			}
		});
	});

	describe("onAgyExternalModelChanged", () => {
		it("活跃会话恢复模型后若模型/思考强度变化则强制刷新快照", async () => {
			const conv = makeConv("conv-1");
			const host = makeHost({ activeConvId: "conv-1" });
			host.restoreConversationModel = vi.fn(async () => {
				host.currentModel = "agy/model-b";
				host.thinkingLevel = "high";
			});
			onAgyExternalModelChanged(host, conv);
			await Promise.resolve();
			await Promise.resolve();
			expect(host.restoreConversationModel).toHaveBeenCalledWith(conv, { silent: true });
			expect(host.flushSnapshot).toHaveBeenCalledWith(true);
		});

		it("已销毁 / 非活跃会话 / 前台正跑其他会话时直接跳过", () => {
			const conv = makeConv("conv-1");
			onAgyExternalModelChanged(makeHost({ disposed: true, activeConvId: "conv-1" }), conv);
			onAgyExternalModelChanged(makeHost({ activeConvId: "other" }), conv);
			onAgyExternalModelChanged(makeHost({ activeConvId: "conv-1", isStreaming: true, turnConvId: "other" }), conv);
			const host = makeHost({ activeConvId: "conv-1", isStreaming: true, turnConvId: "conv-1" });
			onAgyExternalModelChanged(host, conv);
			expect(host.restoreConversationModel).toHaveBeenCalledTimes(1);
		});

		it("恢复模型失败时不抛出异常且不刷新快照", async () => {
			const conv = makeConv("conv-1");
			const host = makeHost({
				activeConvId: "conv-1",
				restoreConversationModel: vi.fn(async () => {
					throw new Error("restore failed");
				}),
			});
			onAgyExternalModelChanged(host, conv);
			await Promise.resolve();
			await Promise.resolve();
			expect(host.flushSnapshot).not.toHaveBeenCalled();
		});
	});

	describe("onAgyExternalInteractionResolved", () => {
		it("审批交互按 deny 结算并标记 resolved externally", () => {
			const host = makeHost();
			onAgyExternalInteractionResolved(host, "conv-1", "req-1", "approval");
			expect(host.approvalCoordinator.resolve).toHaveBeenCalledWith(
				"ua-req-1",
				"deny",
				undefined,
				"resolved externally",
			);
		});

		it("问卷交互撤回本地待答项并同步事件与队列", () => {
			const host = makeHost();
			host.pendingQuestions.set("uq-req-2", { requestId: "req-2" });
			host.convCwdFor = vi.fn(() => "/ws/target");
			onAgyExternalInteractionResolved(host, "conv-1", "req-2", "question");
			expect(host.pendingQuestions.has("uq-req-2")).toBe(false);
			expect(host.emitConvEvent).toHaveBeenCalledWith(
				"/ws/target",
				"conv-1",
				{ type: "question_retracted", id: "uq-req-2" },
				{ local: true },
			);
			expect(host.emitQuestionQueue).toHaveBeenCalledTimes(1);
			expect(host.pushSessionsForCwd).toHaveBeenCalledWith("/ws");
			expect(host.notifyPeerViewers).toHaveBeenCalledWith("/ws/target", "conv-1");
		});

		it("待答项已不存在时不重复推送事件", () => {
			const host = makeHost();
			onAgyExternalInteractionResolved(host, "conv-1", "req-missing", "question");
			expect(host.emitConvEvent).not.toHaveBeenCalled();
			expect(host.emitQuestionQueue).not.toHaveBeenCalled();
		});

		it("会话列表推送失败时安全吞掉异常", async () => {
			const host = makeHost({
				pushSessionsForCwd: vi.fn(async () => {
					throw new Error("push failed");
				}),
			});
			host.pendingQuestions.set("uq-req-3", { requestId: "req-3" });
			expect(() => onAgyExternalInteractionResolved(host, "conv-1", "req-3", "question")).not.toThrow();
			await Promise.resolve();
		});
	});

	describe("UniversalSession 宿主接线回归守卫", () => {
		it("UniversalSession 原型具备 AgySessionAdapterHost 所需的关键宿主方法", () => {
			const proto = UniversalSession.prototype as unknown as Record<string, unknown>;
			for (const method of [
				"applyAgyNativeExternalSnapshot",
				"watchAgyTranscript",
				"syncAgyPlanSteps",
				"syncAgyBackgroundTasks",
				"onAgyExternalModelChanged",
				"onAgyExternalInteractionResolved",
				"retireSupersededAgyDriverSession",
			]) {
				expect(typeof proto[method], `UniversalSession.${method} 必须存在`).toBe("function");
			}
		});

		it("bindAgyNativeDriverListeners 外部快照回调与断流兜底正确透传 forceTranscriptFallback", () => {
			let snapshotCb: ((cascadeId: string, snap: unknown) => void) | undefined;
			let sideEffects: { onStreamFallback?: (cascadeId: string) => void } | undefined;
			const driver = {
				id: "agy",
				setExternalStateListener: (cb: (cascadeId: string, snap: unknown) => void) => {
					snapshotCb = cb;
				},
				setExternalSideEffectsListener: (listener: { onStreamFallback?: (cascadeId: string) => void }) => {
					sideEffects = listener;
				},
			};
			const conv = {
				id: "conv-native",
				cwd: "/ws/native",
				driverSessionId: "cascade-1",
				messages: [],
			};
			const host = makeHost({
				conversations: new Map([["conv-native", conv]]) as any,
				findConversationByDriverSessionId: vi.fn(() => conv) as any,
			});
			bindAgyNativeDriverListeners(host, driver as any);
			const snap = { messages: [] };
			snapshotCb?.("cascade-1", snap);
			expect(host.applyAgyNativeExternalSnapshot).toHaveBeenCalledWith("cascade-1", snap);

			sideEffects?.onStreamFallback?.("cascade-1");
			expect(host.watchAgyTranscript).toHaveBeenCalledWith(conv, "/ws/native", { forceTranscriptFallback: true });
		});
	});
});
