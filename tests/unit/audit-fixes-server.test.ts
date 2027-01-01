import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientSession } from "../../server/agent-service.js";
import { createBotQueueDispatcher } from "../../server/device-center/hub-task-queue.js";
import type { DeviceHubStore, HubState, HubTask } from "../../server/device-center/store.js";
import { TerminalManager } from "../../server/terminals.js";
import { fakeClientSession } from "../helpers/fake-session.js";

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

function fakeTask(id: string, botId: string): HubTask {
	return {
		id,
		botId,
		attemptId: `attempt-${id}`,
		roomId: "room-1",
		accountId: "acc",
		deviceId: "device-1",
		text: "",
		status: "queued",
		createdAt: 1,
		updatedAt: 1,
		botRevision: 1,
		blockReason: "bot_busy",
		queuePriority: 1,
		origin: "human",
	};
}

describe("迟到回包不误抛共享会话归属错误", () => {
	it("resolvePhoneCall / resolvePageCall 对已超时或不存在的 id 静默返回", () => {
		const cs = fakeClientSession() as unknown as Record<string, unknown>;
		cs.pendingPhoneCalls = new Map();
		cs.pendingPageCalls = new Map();
		const session = cs as unknown as ClientSession;
		expect(() => session.interaction.resolvePhoneCall?.("ph-missing", true, {}, undefined, "conv-1")).not.toThrow();
		expect(() => session.interaction.resolvePageCall?.("p-missing", true, {}, undefined, "conv-1")).not.toThrow();
		// 仍在挂起但归属不匹配时仍要拒绝
		(cs.pendingPageCalls as Map<string, unknown>).set("p-live", {
			conversationId: "conv-1",
			resolve: () => {},
			timer: setTimeout(() => {}, 60_000),
		});
		expect(() => session.interaction.resolvePageCall?.("p-live", true, {}, undefined, "conv-2")).toThrow(
			"shared conversation",
		);
		for (const entry of (cs.pendingPageCalls as Map<string, { timer: ReturnType<typeof setTimeout> }>).values())
			clearTimeout(entry.timer);
	});
});

describe("hub-task-queue 派发隔离", () => {
	it("单个 bot 派发抛错不阻断其他 bot，且不产生 unhandledRejection", async () => {
		const state = {
			tasks: [fakeTask("t-a", "bot-a"), fakeTask("t-b", "bot-b")],
			rooms: [],
			bots: [],
			messages: [],
		} as unknown as HubState;
		const store = {
			snapshot: () => structuredClone(state),
			transact: async (update: (draft: HubState) => unknown) => update(structuredClone(state)),
		} as unknown as DeviceHubStore;
		const delivered: string[] = [];
		const deliveredTasks = new Set<string>();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			const dispatcher = createBotQueueDispatcher({
				store,
				deliveredTasks,
				deliverTask: async (next) => {
					if (next.botId === "bot-a") throw new Error("boom");
					deliveredTasks.add(next.id);
					delivered.push(next.id);
				},
				taskContext: () => undefined,
			});
			await dispatcher.drain();
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(delivered).toEqual(["t-b"]);
			expect(errorSpy).toHaveBeenCalled();
			expect(unhandled).toEqual([]);
			dispatcher.dispose();
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});

describe("waitForOutput 预中止 signal", () => {
	it("signal 已中止时立即返回且不注册 waiter / 定时器", async () => {
		vi.useFakeTimers();
		const manager = new TerminalManager(() => {}, tmpdir(), undefined, "client");
		const entry = {
			id: "t1",
			output: "abc",
			outputOffset: 0,
			exited: false,
			exitCode: null,
			sentinelPending: false,
			waiters: new Set<() => void>(),
		};
		(manager as any).terms.set("t1", entry);
		const controller = new AbortController();
		controller.abort();
		let settled = false;
		const pending = manager.waitForOutput("t1", 3, 60_000, controller.signal).then(() => {
			settled = true;
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(settled).toBe(true);
		expect(entry.waiters.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
		await pending;
	});
});
