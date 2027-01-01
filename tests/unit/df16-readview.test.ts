import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GroupTaskContext } from "../../server/device-center/group-context.js";
import { createBotQueueDispatcher } from "../../server/device-center/hub-task-queue.js";
import { DeviceHubStore, type HubTask, type Room } from "../../server/device-center/store.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openStore(): Promise<DeviceHubStore> {
	const dir = await mkdtemp(join(tmpdir(), "device-hub-df16-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	const store = await DeviceHubStore.open(dir);
	cleanups.push(() => store.close());
	return store;
}

describe("DF-16 Hub 只读路由 readView 迁移", () => {
	it("drain 走 readView 且派发前克隆任务与上下文，调用方变异不污染内存态", async () => {
		const store = await openStore();
		const room: Room = {
			id: "room-1",
			accountId: "acc-1",
			name: "Room 1",
			botIds: ["bot-1"],
			createdAt: 1,
		};
		const task: HubTask = {
			id: "task-1",
			attemptId: "attempt-1",
			botId: "bot-1",
			botRevision: 1,
			roomId: "room-1",
			accountId: "acc-1",
			deviceId: "device-1",
			text: "original",
			status: "queued",
			createdAt: 1,
			updatedAt: 1,
			queuePriority: 1,
			blockReason: "bot_busy",
		};
		await store.transact((draft) => {
			draft.rooms.push(room);
			draft.tasks.push(task);
		});
		const readViewSpy = vi.spyOn(store, "readView");
		const snapshotSpy = vi.spyOn(store, "snapshot");
		readViewSpy.mockClear();
		snapshotSpy.mockClear();
		const delivered: string[] = [];
		const dispatcher = createBotQueueDispatcher({
			store,
			deliveredTasks: new Set<string>(),
			taskContext: (targetRoom, state) => {
				const current = state.tasks.find((entry) => entry.id === "task-1");
				return {
					roomId: targetRoom.id,
					roomName: targetRoom.name,
					messages: [
						{
							id: "msg-1",
							text: current?.text ?? "",
							sender: { type: "human", id: "user-1", name: "User" },
							createdAt: 1,
							targetBotIds: targetRoom.botIds,
							textStart: 0,
							textEnd: current?.text.length ?? 0,
							fullTextLength: current?.text.length ?? 0,
						},
					],
					nextBefore: null,
					truncated: false,
					retentionLimit: 500,
					members: [],
					throughMessageId: null,
				} satisfies GroupTaskContext;
			},
			deliverTask: async (next, context) => {
				delivered.push(next.id);
				// 模拟设备派发路径原地修改任务与上下文：不得反向污染 store 活对象。
				next.text = "polluted";
				next.blockReason = "dependency";
				context?.messages[0]?.targetBotIds?.push("polluted");
				if (context) context.roomName = "polluted";
			},
		});
		await dispatcher.drain();
		dispatcher.dispose();

		expect(delivered).toEqual(["task-1"]);
		expect(readViewSpy).toHaveBeenCalled();
		expect(snapshotSpy).not.toHaveBeenCalled();
		const current = store.readView();
		expect(current.tasks[0]?.text).toBe("original");
		expect(current.tasks[0]?.blockReason).toBe("bot_busy");
		expect(current.rooms[0]?.name).toBe("Room 1");
		expect(current.rooms[0]?.botIds).toEqual(["bot-1"]);
	});
});
