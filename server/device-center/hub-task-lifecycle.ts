import type {
	DeviceTaskClaim,
	DeviceTaskClaimResult,
	DeviceTaskLeaseRenew,
	DeviceTaskLeaseResult,
	DeviceTaskPlanReadyFrame,
	DeviceTaskToolLifecycleFrame,
} from "../protocol.js";
import { capEntries } from "../domains/session-common.js";
import type { HubLockManager } from "./hub-locks.js";
import { isTerminal, type DeviceHubStore, type HubState, type HubTask } from "./store.js";
import { validateTaskPlan } from "./task-plan.js";
import { hasTaskLease, isRecoveringTask } from "./task-settlement.js";
import { isTaskBotExecutionAllowed, resolveTaskBotConfig } from "./task-bot-snapshot.js";
import type { createTaskJournalManager } from "./task-journal.js";

/** 工具生命周期序号防重放表上限（避免 Hub 长驻无限膨胀，D-04）。 */
export const MAX_TOOL_LIFECYCLE_SEQS = 4096;

export interface HubTaskLifecycleDeps {
	store: DeviceHubStore;
	isSupersededContractTask: (state: HubState, task: HubTask) => boolean;
	liveInteractions: (roomId: string, accountId: string) => Array<{ taskId: string }>;
	lockManager: Pick<HubLockManager, "renewLocks">;
	taskJournalManager: ReturnType<typeof createTaskJournalManager>;
	/** 本机设备直调器探测：命中时跳过 WS 掉线恢复窗口。 */
	localFor: (deviceId: string) => { deviceId: string } | undefined;
	toolLifecycleSeqs: Map<string, number>;
}

/**
 * 设备任务生命周期回调：认领、续租、工具生命周期日志、计划就绪与断线恢复。
 * 通过强类型 Deps 注入共享状态，子模块不反向依赖 hub.ts。
 */
export function createHubTaskLifecycleHandlers(deps: HubTaskLifecycleDeps) {
	const {
		store,
		isSupersededContractTask,
		liveInteractions,
		lockManager,
		taskJournalManager,
		localFor,
		toolLifecycleSeqs,
	} = deps;

	async function claimTask(deviceId: string, claim: DeviceTaskClaim): Promise<DeviceTaskClaimResult> {
		if (
			!claim ||
			typeof claim.taskId !== "string" ||
			typeof claim.attemptId !== "string" ||
			typeof claim.botId !== "string" ||
			typeof claim.leaseToken !== "string" ||
			!claim.leaseToken
		) {
			return {
				taskId: claim?.taskId ?? "",
				attemptId: claim?.attemptId ?? "",
				accepted: false,
				reason: "Invalid claim payload or missing leaseToken",
			};
		}
		return await store.transact((draft) => {
			const device = draft.devices.find((d) => d.id === deviceId);
			const task = draft.tasks.find(
				(t) =>
					t.id === claim.taskId &&
					t.deviceId === deviceId &&
					t.botId === claim.botId &&
					t.attemptId === claim.attemptId &&
					t.accountId === device?.accountId,
			);
			if (!task || !device) {
				return { taskId: claim.taskId, attemptId: claim.attemptId, accepted: false, reason: "Task not found" };
			}
			if (isSupersededContractTask(draft, task))
				return {
					taskId: claim.taskId,
					attemptId: claim.attemptId,
					accepted: false,
					reason: "Contract revision superseded",
				};
			if (task.recoveryUntil !== undefined && Date.now() > task.recoveryUntil)
				return { taskId: claim.taskId, attemptId: claim.attemptId, accepted: false, reason: "Recovery window expired" };
			const inRecovery = isRecoveringTask(task, Date.now());
			if (task.outcomeFingerprint || (isTerminal(task.status) && !inRecovery)) {
				return {
					taskId: claim.taskId,
					attemptId: claim.attemptId,
					accepted: false,
					reason: "Task already terminated",
				};
			}
			if (task.cancelRequested || task.stopConfirmed) {
				return { taskId: claim.taskId, attemptId: claim.attemptId, accepted: false, reason: "Task stop requested" };
			}
			const bot = draft.bots.find(
				(b) => b.id === task.botId && b.deviceId === deviceId && b.accountId === device.accountId,
			);
			if (!isTaskBotExecutionAllowed(task, bot)) {
				return {
					taskId: claim.taskId,
					attemptId: claim.attemptId,
					accepted: false,
					reason: "Bot configuration changed or disabled",
				};
			}
			const room = draft.rooms.find((r) => r.id === task.roomId && r.botIds.includes(task.botId));
			if (!room) {
				return {
					taskId: claim.taskId,
					attemptId: claim.attemptId,
					accepted: false,
					reason: "Bot no longer member of room",
				};
			}
			if (task.leaseToken !== claim.leaseToken) {
				return { taskId: claim.taskId, attemptId: claim.attemptId, accepted: false, reason: "Lease token mismatch" };
			}
			if (task.leaseGeneration !== undefined && claim.leaseGeneration !== task.leaseGeneration) {
				return {
					taskId: claim.taskId,
					attemptId: claim.attemptId,
					accepted: false,
					reason: "Lease generation mismatch",
				};
			}

			if (task.status !== "running" && !(task.status === "queued" && hasTaskLease(task)) && !inRecovery) {
				return {
					taskId: claim.taskId,
					attemptId: claim.attemptId,
					accepted: false,
					reason: "Task not running or recovery window closed",
				};
			}

			delete task.recoveryUntil;
			task.status = "running";
			task.updatedAt = Date.now();
			task.lastHeartbeatAt = Date.now();
			return { taskId: claim.taskId, attemptId: claim.attemptId, accepted: true };
		});
	}

	async function renewTaskLease(deviceId: string, renew: DeviceTaskLeaseRenew): Promise<DeviceTaskLeaseResult> {
		if (
			!renew ||
			typeof renew.taskId !== "string" ||
			typeof renew.attemptId !== "string" ||
			typeof renew.botId !== "string" ||
			typeof renew.leaseToken !== "string" ||
			!renew.leaseToken
		) {
			return {
				taskId: renew?.taskId ?? "",
				attemptId: renew?.attemptId ?? "",
				accepted: false,
				reason: "Invalid renew payload or missing leaseToken",
			};
		}
		// 事务内部结果额外带 roomId 供续锁使用，返回协议前会剥离该内部字段。
		type LeaseTransactionResult = DeviceTaskLeaseResult & { roomId?: string };
		const result = await store.transact<LeaseTransactionResult>((draft) => {
			const device = draft.devices.find((d) => d.id === deviceId);
			const task = draft.tasks.find(
				(t) =>
					t.id === renew.taskId &&
					t.deviceId === deviceId &&
					t.botId === renew.botId &&
					t.attemptId === renew.attemptId &&
					t.accountId === device?.accountId,
			);
			if (!task || !device || task.status !== "running") {
				return { taskId: renew.taskId, attemptId: renew.attemptId, accepted: false, reason: "Task not running" };
			}
			if (isSupersededContractTask(draft, task))
				return {
					taskId: renew.taskId,
					attemptId: renew.attemptId,
					accepted: false,
					reason: "Contract revision superseded",
				};
			if (task.cancelRequested || task.stopConfirmed) {
				return { taskId: renew.taskId, attemptId: renew.attemptId, accepted: false, reason: "Task stop requested" };
			}
			if (task.recoveryUntil !== undefined && Date.now() > task.recoveryUntil)
				return { taskId: renew.taskId, attemptId: renew.attemptId, accepted: false, reason: "Recovery window expired" };
			if (task.leaseToken !== renew.leaseToken) {
				return { taskId: renew.taskId, attemptId: renew.attemptId, accepted: false, reason: "Lease token mismatch" };
			}
			if (task.leaseGeneration !== undefined && renew.leaseGeneration !== task.leaseGeneration) {
				return {
					taskId: renew.taskId,
					attemptId: renew.attemptId,
					accepted: false,
					reason: "Lease generation mismatch",
				};
			}
			const bot = draft.bots.find(
				(b) => b.id === task.botId && b.deviceId === deviceId && b.accountId === device.accountId,
			);
			if (!isTaskBotExecutionAllowed(task, bot)) {
				return {
					taskId: renew.taskId,
					attemptId: renew.attemptId,
					accepted: false,
					reason: "Bot configuration changed or disabled",
				};
			}
			const room = draft.rooms.find((r) => r.id === task.roomId && r.botIds.includes(task.botId));
			if (!room) {
				return {
					taskId: renew.taskId,
					attemptId: renew.attemptId,
					accepted: false,
					reason: "Bot no longer member of room",
				};
			}

			const hasActiveInteraction = liveInteractions(task.roomId, task.accountId).some((i) => i.taskId === task.id);
			const now = Date.now();
			// 续租本身就是"执行端确实接手了"的证据：即使本轮没有新活动（模型在长时间思考），
			// 也要记下来，否则无法把"在跑但很安静"与"派发出去后从未启动"区分开。
			task.lastLeaseRenewAt = now;
			if (renew.hasActivity || hasActiveInteraction) {
				task.lastHeartbeatAt = now;
				task.updatedAt = now;
			}
			return { taskId: renew.taskId, attemptId: renew.attemptId, accepted: true, roomId: task.roomId };
		});
		if (result.accepted && result.roomId) {
			// 运行中任务续租即续锁：长任务（>10min TTL）不因锁到期被静默摘锁、互斥不中断。
			try {
				await lockManager.renewLocks(result.roomId, renew.taskId);
			} catch (err) {
				console.warn(
					`[device-center] renewLocks failed for task=${renew.taskId} room=${result.roomId}:`,
					err instanceof Error ? err.message : String(err),
				);
			}
		}
		// transact 返回含内部 roomId，协议只允许 taskId/attemptId/accepted/reason，剥离后再返回。
		return {
			taskId: result.taskId,
			attemptId: result.attemptId,
			accepted: result.accepted,
			...(result.reason === undefined ? {} : { reason: result.reason }),
		};
	}

	async function acceptTaskToolLifecycle(deviceId: string, frame: DeviceTaskToolLifecycleFrame): Promise<void> {
		const state = store.readView();
		const device = state.devices.find((d) => d.id === deviceId);
		const task = state.tasks.find(
			(t) =>
				t.id === frame.taskId &&
				t.deviceId === deviceId &&
				t.botId === frame.botId &&
				t.attemptId === frame.attemptId &&
				t.accountId === device?.accountId,
		);
		if (!task || !device) return;
		const room = state.rooms.find((r) => r.id === task.roomId && r.accountId === task.accountId);
		if (!room) return;

		if (typeof frame.sequence === "number" && Number.isSafeInteger(frame.sequence)) {
			const seqKey = `${task.id}:${task.attemptId}`;
			const prevSeq = toolLifecycleSeqs.get(seqKey);
			if (prevSeq !== undefined && frame.sequence <= prevSeq) return;
			// 刷新插入序并施加容量上限，避免活跃任务被误淘汰的同时限制长期驻留内存（D-04）。
			if (prevSeq !== undefined) toolLifecycleSeqs.delete(seqKey);
			toolLifecycleSeqs.set(seqKey, frame.sequence);
			capEntries(toolLifecycleSeqs, MAX_TOOL_LIFECYCLE_SEQS);
		}

		const typeMapping = {
			start: "tool_start" as const,
			progress: "tool_progress" as const,
			end: "tool_end" as const,
			failed: "tool_failed" as const,
		};
		const entryType = typeMapping[frame.phase] || "tool_progress";

		await taskJournalManager
			.append(
				task.id,
				{
					botId: task.botId,
					attemptId: task.attemptId,
					type: entryType,
					phase: "running",
					toolName: frame.toolName,
					toolCallId: frame.callId,
					summary: frame.summary,
					parametersPreview: frame.parametersPreview,
					output: frame.outputSnippet,
				},
				{ roomId: task.roomId, accountId: task.accountId },
			)
			.catch((err) => {
				console.warn(`[TaskJournal] Tool lifecycle append error for ${task.id}:`, err);
			});
	}

	async function acceptTaskPlanReady(deviceId: string, frame: DeviceTaskPlanReadyFrame): Promise<boolean> {
		if (
			!frame ||
			typeof frame.taskId !== "string" ||
			typeof frame.botId !== "string" ||
			typeof frame.attemptId !== "string"
		)
			return false;
		const plan = validateTaskPlan(frame.plan);
		if (!plan) return false;
		return store.transact((draft) => {
			const device = draft.devices.find((d) => d.id === deviceId);
			const task = draft.tasks.find(
				(t) =>
					t.id === frame.taskId &&
					t.deviceId === deviceId &&
					t.botId === frame.botId &&
					t.attemptId === frame.attemptId &&
					t.accountId === device?.accountId,
			);
			if (!device || !task) return false;
			const bot = draft.bots.find(
				(b) => b.id === frame.botId && b.deviceId === deviceId && b.accountId === device.accountId,
			);
			if (!bot || !isTaskBotExecutionAllowed(task, bot)) return false;
			const room = draft.rooms.find(
				(r) => r.id === task.roomId && r.accountId === task.accountId && r.botIds.includes(bot.id),
			);
			const effectiveTools = resolveTaskBotConfig(task, bot)?.tools;
			if (
				!room ||
				!task.planOnly ||
				task.status !== "running" ||
				task.plan?.state === "approved" ||
				(effectiveTools && !effectiveTools.includes("plan_update"))
			)
				return false;
			if (task.plan?.state === "ready") return JSON.stringify(task.plan) === JSON.stringify(plan);
			task.plan = plan;
			task.updatedAt = Date.now();
			return true;
		});
	}

	async function onTaskDisconnect(deviceId: string, taskId: string, attemptId: string): Promise<void> {
		// 本机设备的 WS 掉了不等于设备掉了：任务就跑在这个进程里。把它的在飞任务推进
		// recovery 窗口只会在一次重连抖动后误中断对话框。
		if (localFor(deviceId)) return;
		const now = Date.now();
		const recoveryGraceMs = 60_000;
		await store.transact((draft) => {
			const task = draft.tasks.find((t) => t.id === taskId && t.deviceId === deviceId && t.attemptId === attemptId);
			if (
				task &&
				!task.outcomeFingerprint &&
				(task.status === "running" || (task.status === "queued" && hasTaskLease(task)))
			) {
				task.recoveryUntil ??= now + recoveryGraceMs;
				task.updatedAt = now;
			}
		});
	}

	return {
		claimTask,
		renewTaskLease,
		acceptTaskToolLifecycle,
		acceptTaskPlanReady,
		onTaskDisconnect,
	};
}
