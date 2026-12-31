import { afterEach, describe, expect, it } from "vitest";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CONVERSATION_MESSAGE_MEMORY_RETENTION,
	DeviceHubStore,
	type ConversationMessage,
	type HubState,
} from "../../server/device-center/store.js";
import { conversationPage } from "../../server/device-center/hub-conversations.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function dataDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "device-hub-df03-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function seedState(draft: HubState): void {
	draft.accounts.push({ id: "account-1", username: "alice", passwordHash: "", createdAt: 1 });
	draft.devices.push({
		id: "device-1",
		accountId: "account-1",
		name: "Laptop",
		remark: "initial",
		credentialHash: "hash",
		createdAt: 1,
	});
	draft.rooms.push({
		id: "room-1",
		accountId: "account-1",
		name: "Room 1",
		botIds: ["bot-1"],
		createdAt: 1,
	});
}

function conversationFixture(id: string) {
	return {
		id,
		accountId: "account-1",
		roomId: "room-1",
		botId: "bot-1",
		deviceId: "device-1",
		botRevision: 1,
		name: id,
		rootTaskId: `task-${id}`,
		dispatchDepth: 0,
		latestTaskId: `task-${id}`,
		createdAt: 1,
		updatedAt: 1,
	};
}

function conversationMessage(conversationId: string, index: number): ConversationMessage {
	return {
		id: `msg-${String(index).padStart(4, "0")}`,
		conversationId,
		taskId: `task-${conversationId}`,
		kind: "message",
		text: `transcript ${index}`,
		createdAt: index,
	};
}

describe("DF-03 store 事务回滚、消息冷归档与性能基线", () => {
	it("事务原地修改 draft 集合元素后抛错零脏写回滚", async () => {
		const dir = await dataDir();
		const store = await DeviceHubStore.open(dir);
		await store.transact((draft) => {
			seedState(draft);
		});
		const before = store.snapshot();
		const indexBefore = await readFile(store.path, "utf8");
		const walBefore = await readFile(store.wal.walPath, "utf8");

		await expect(
			store.transact((draft) => {
				// 原地修改数组元素及其嵌套数组/对象，随后抛错：任何改动都不得污染 this.state 或落盘
				draft.devices[0]!.name = "mutated-name";
				draft.devices[0]!.remark = "mutated-remark";
				draft.devices.push({
					id: "device-dirty",
					accountId: "account-1",
					name: "Dirty",
					credentialHash: "hash",
					createdAt: 2,
				});
				draft.rooms[0]!.botIds.push("bot-dirty");
				draft.rooms[0]!.name = "mutated-room";
				draft.accounts[0]!.username = "mutated-account";
				throw new Error("boom after in-place mutation");
			}),
		).rejects.toThrow("boom after in-place mutation");

		expect(store.readView()).toEqual(before);
		expect(store.snapshot()).toEqual(before);
		expect(await readFile(store.path, "utf8")).toBe(indexBefore);
		expect(await readFile(store.wal.walPath, "utf8")).toBe(walBefore);

		await store.close();
		const reopened = await DeviceHubStore.open(dir);
		expect(reopened.snapshot()).toEqual(before);
		await reopened.close();
	});

	it("conversationMessages 超过内存保留上限后仅裁剪热窗口，磁盘保留全部且重启后可完整翻页找回", async () => {
		const dir = await dataDir();
		const conversationId = "conversation-archive";
		const total = CONVERSATION_MESSAGE_MEMORY_RETENTION + 40;
		expect(total).toBe(540);
		const store = await DeviceHubStore.open(dir);
		await store.transact((draft) => {
			seedState(draft);
			draft.conversations.push(conversationFixture(conversationId));
			for (let i = 1; i <= total; i++) draft.conversationMessages.push(conversationMessage(conversationId, i));
		});

		const expectedIds = Array.from({ length: total }, (_, i) => `msg-${String(i + 1).padStart(4, "0")}`);
		const hotIds = (state: HubState) => state.conversationMessages.map((message) => message.id);

		// 内存热窗口裁剪至 500 条（保留最新的 500 条）
		expect(store.readView().conversationMessages).toHaveLength(CONVERSATION_MESSAGE_MEMORY_RETENTION);
		expect(hotIds(store.readView())).toEqual(expectedIds.slice(total - CONVERSATION_MESSAGE_MEMORY_RETENTION));
		expect(store.hasArchivedConversationMessages(conversationId)).toBe(true);

		// 磁盘 append log 保留全部 540 条 upsert，且没有任何 del 记录
		const logFile = join(dir, "hub-log", "conversation-messages", `${conversationId}.jsonl`);
		const diskLines = (await readFile(logFile, "utf8")).split("\n").filter(Boolean);
		expect(diskLines).toHaveLength(total);
		expect(diskLines.some((line) => JSON.parse(line).op === "del")).toBe(false);

		// 冷归档读取合并磁盘与内存，完整返回 540 条（含首条）
		const allMessages = await store.readConversationMessages(conversationId);
		expect(allMessages).toHaveLength(total);
		expect(allMessages[0]!.id).toBe(expectedIds[0]);

		await store.close();
		const reopened = await DeviceHubStore.open(dir);
		expect(reopened.readView().conversationMessages).toHaveLength(CONVERSATION_MESSAGE_MEMORY_RETENTION);
		expect(hotIds(reopened.readView())).toEqual(expectedIds.slice(total - CONVERSATION_MESSAGE_MEMORY_RETENTION));
		expect(reopened.hasArchivedConversationMessages(conversationId)).toBe(true);

		// 重启后磁盘记录仍为 540 条，未被 rewrite 删除
		const reopenedLines = (await readFile(logFile, "utf8")).split("\n").filter(Boolean);
		expect(reopenedLines).toHaveLength(total);

		// 通过 readConversationMessages + conversationPage 向前翻页找回全部 540 条
		const restored = await reopened.readConversationMessages(conversationId);
		expect(restored).toHaveLength(total);
		const state = reopened.readView();
		const pages: (readonly ConversationMessage[])[] = [];
		let before: string | undefined;
		for (let guard = 0; guard < 20; guard++) {
			const page = conversationPage(state, conversationId, before, restored);
			pages.push(page.messages);
			if (!page.hasMore) break;
			before = page.nextBefore;
		}
		const pagedIds = pages
			.reverse()
			.flat()
			.map((message) => message.id);
		expect(pagedIds).toHaveLength(total);
		expect(pagedIds).toEqual(expectedIds);
		expect(pagedIds[0]).toBe("msg-0001");
		expect(new Set(pagedIds).size).toBe(total);
		await reopened.close();
	});

	it("固定大数据集下 1,000 次仅更新 devices 的 transact() 性能基线（warmup + 3 轮中位数）", async () => {
		const dir = await dataDir();
		const store = await DeviceHubStore.open(dir);
		await store.transact((draft) => {
			seedState(draft);
			// 预填大数据集：未触碰集合不应被克隆/重写，但会参与 diff 与日志 commit 的遍历
			for (let i = 0; i < 10; i++)
				draft.accounts.push({ id: `acc-${i}`, username: `u${i}`, passwordHash: "", createdAt: 1 });
			for (let i = 0; i < 100; i++)
				draft.devices.push({
					id: `dev-${i}`,
					accountId: "account-1",
					name: `Device ${i}`,
					credentialHash: `hash-${i}`,
					createdAt: 1,
				});
			for (let i = 0; i < 100; i++)
				draft.bots.push({
					id: `bot-seed-${i}`,
					deviceId: "device-1",
					accountId: "account-1",
					name: `Bot ${i}`,
					description: "perf fixture",
					enabled: true,
					revision: 1,
					createdAt: 1,
					updatedAt: 1,
				});
			for (let i = 0; i < 50; i++)
				draft.rooms.push({
					id: `room-seed-${i}`,
					accountId: "account-1",
					name: `Seed Room ${i}`,
					botIds: ["bot-1"],
					createdAt: 1,
				});
			for (let i = 0; i < 1000; i++)
				draft.messages.push({
					id: `seed-msg-${i}`,
					roomId: "room-1",
					accountId: "account-1",
					text: `seed message ${i}`,
					sender: { type: "human", id: "account-1", name: "alice" },
					createdAt: 1,
					taskIds: [],
				});
			for (let i = 0; i < 1000; i++)
				draft.tasks.push({
					id: `seed-task-${i}`,
					attemptId: `seed-task-${i}-attempt`,
					roomId: "room-1",
					accountId: "account-1",
					botId: "bot-1",
					deviceId: "device-1",
					botRevision: 1,
					text: "seed work",
					status: "completed",
					createdAt: 1,
					updatedAt: 1,
				});
			for (let c = 0; c < 2; c++) {
				const conversationId = `perf-conversation-${c}`;
				draft.conversations.push(conversationFixture(conversationId));
				for (let i = 0; i < CONVERSATION_MESSAGE_MEMORY_RETENTION; i++)
					draft.conversationMessages.push(conversationMessage(conversationId, i + 1));
			}
		});

		const runBatch = async (label: string, iterations: number): Promise<number> => {
			const start = performance.now();
			for (let i = 0; i < iterations; i++) {
				await store.transact((draft) => {
					draft.devices[0]!.remark = `${label}-${i}`;
				});
			}
			return performance.now() - start;
		};

		await runBatch("warmup", 20);
		const rounds: number[] = [];
		for (let round = 0; round < 3; round++) rounds.push(await runBatch(`round-${round}`, 1000));
		const sorted = [...rounds].sort((a, b) => a - b);
		const median = sorted[1]!;
		console.log(
			`[DF-03] 1000 次 transact() 中位数 ${median.toFixed(1)}ms（各轮: ${rounds
				.map((ms) => ms.toFixed(1))
				.join(", ")}ms）`,
		);
		expect(store.readView().devices[0]!.remark).toBe("round-2-999");
		expect(median).toBeGreaterThan(0);
		await store.close();
	}, 180_000);

	it("transact 回调直接返回 draft Proxy 时正常解包克隆，不抛 DataCloneError", async () => {
		const dir = await dataDir();
		const store = await DeviceHubStore.open(dir);
		const returned = await store.transact((draft) => {
			draft.accounts.push({ id: "owner", username: "owner", passwordHash: "", createdAt: 1 });
			return draft;
		});
		expect(returned.accounts).toHaveLength(1);
		returned.accounts[0]!.username = "mutated-outside";
		expect(store.snapshot().accounts[0]!.username).toBe("owner");
		await store.close();
	});

	it("冷归档分区出现 torn tail 半行并在重启修复 rewrite 时保留全部冷归档记录", async () => {
		const dir = await dataDir();
		const store = await DeviceHubStore.open(dir);
		const convId = "conv-torn-archive";
		const total = CONVERSATION_MESSAGE_MEMORY_RETENTION + 30;
		await store.transact((draft) => {
			draft.accounts.push({ id: "account-1", username: "alice", passwordHash: "", createdAt: 1 });
			draft.rooms.push({ id: "room-1", accountId: "account-1", name: "R", botIds: ["bot-1"], createdAt: 1 });
			draft.conversations.push(conversationFixture(convId));
			for (let i = 1; i <= total; i++) draft.conversationMessages.push(conversationMessage(convId, i));
		});
		await store.close();

		// 模拟崩溃残留半行，触发重启 load() 内的 needsRepair -> rewrite
		const partitionFile = join(dir, "hub-log", "conversation-messages", `${convId}.jsonl`);
		await appendFile(partitionFile, '{"v":1,"op":"upsert","value":{"id":"torn-partial"', "utf8");

		const reopened = await DeviceHubStore.open(dir);
		expect(reopened.snapshot().conversationMessages.filter((m) => m.conversationId === convId)).toHaveLength(
			CONVERSATION_MESSAGE_MEMORY_RETENTION,
		);
		expect(reopened.hasArchivedConversationMessages(convId)).toBe(true);
		const all = await reopened.readConversationMessages(convId);
		expect(all).toHaveLength(total);
		expect(all[0]!.id).toBe("msg-0001");
		expect(all[total - 1]!.id).toBe(`msg-${String(total).padStart(4, "0")}`);
		await reopened.close();
	});
});
