import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceHubStore, readPersistedHub, WAL_CHECKPOINT_INTERVAL } from "../../server/device-center/store.js";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function dataDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "device-hub-df16-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

describe("DF-16 store 阈值 checkpoint 与按 touchedKeys 跳过未触碰日志扫描", () => {
	it("未达 checkpoint 阈值时不重写 index、崩溃重启后可从多条 WAL 完整恢复", async () => {
		const dir = await dataDir();
		const store = await DeviceHubStore.open(dir, { checkpointInterval: 5 });
		// seq 1：首次持久化触发 checkpoint，建立 device-hub.json
		await store.transact((draft) => {
			draft.accounts.push({ id: "acc-1", username: "alice", passwordHash: "", createdAt: 1 });
			draft.devices.push({
				id: "dev-1",
				accountId: "acc-1",
				name: "Laptop",
				remark: "v0",
				credentialHash: "hash",
				createdAt: 1,
			});
			draft.rooms.push({ id: "room-1", accountId: "acc-1", name: "R1", botIds: [], createdAt: 1 });
		});
		expect(JSON.parse(await readFile(store.path, "utf8")).checkpointSeq).toBe(1);
		expect((await stat(store.wal.walPath)).size).toBe(0);

		const indexWrite = vi.spyOn(
			store as unknown as { persistIndex: (...args: unknown[]) => Promise<void> },
			"persistIndex",
		);
		const walCheckpoint = vi.spyOn(store.wal, "checkpoint");

		// seq 2..4：未达阈值 5，不重写 index，不截断 WAL
		for (let i = 1; i <= 3; i++) {
			await store.transact((draft) => {
				draft.devices[0]!.remark = `v${i}`;
			});
		}
		expect(indexWrite).not.toHaveBeenCalled();
		expect(walCheckpoint).not.toHaveBeenCalled();
		expect(JSON.parse(await readFile(store.path, "utf8")).checkpointSeq).toBe(1);
		expect((await stat(store.wal.walPath)).size).toBeGreaterThan(0);

		// readPersistedHub 严格只读并重放 WAL 中的 3 条未 checkpoint 记录
		const persisted = await readPersistedHub(dir);
		expect(persisted.devices[0]!.remark).toBe("v3");

		// 模拟未 close 直接崩溃重启：重新打开应自动回放 seq 2..4 并推进 checkpointSeq 至 4
		const reopened = await DeviceHubStore.open(dir, { checkpointInterval: 5 });
		expect(reopened.readView().devices[0]!.remark).toBe("v3");
		expect(JSON.parse(await readFile(reopened.path, "utf8")).checkpointSeq).toBe(4);
		expect((await stat(reopened.wal.walPath)).size).toBe(0);
		await reopened.close();
	});

	it("达到 checkpointInterval 时自动落盘 index 并截断 WAL", async () => {
		const dir = await dataDir();
		expect(WAL_CHECKPOINT_INTERVAL).toBe(50);
		const store = await DeviceHubStore.open(dir, { checkpointInterval: 4 });
		await store.transact((draft) => {
			draft.devices.push({
				id: "dev-1",
				accountId: "acc-1",
				name: "Laptop",
				remark: "v0",
				credentialHash: "hash",
				createdAt: 1,
			});
		});
		// seq 2, 3, 4 未达阈值（4 - 1 = 3 < 4）
		for (let i = 1; i <= 3; i++) {
			await store.transact((draft) => {
				draft.devices[0]!.remark = `v${i}`;
			});
		}
		expect(JSON.parse(await readFile(store.path, "utf8")).checkpointSeq).toBe(1);
		expect((await stat(store.wal.walPath)).size).toBeGreaterThan(0);

		// seq 5 达到阈值（5 - 1 = 4 >= 4），触发 checkpoint
		await store.transact((draft) => {
			draft.devices[0]!.remark = "v4";
		});
		expect(JSON.parse(await readFile(store.path, "utf8")).checkpointSeq).toBe(5);
		expect((await stat(store.wal.walPath)).size).toBe(0);
		await store.close();
	});

	it("非消息/任务小事务跳过未触碰集合的 digest 扫描，且 close() 自动收尾 checkpoint", async () => {
		const dir = await dataDir();
		const store = await DeviceHubStore.open(dir, { checkpointInterval: 20 });
		await store.transact((draft) => {
			draft.devices.push({
				id: "dev-1",
				accountId: "acc-1",
				name: "Laptop",
				remark: "init",
				credentialHash: "hash",
				createdAt: 1,
			});
			draft.rooms.push({ id: "room-1", accountId: "acc-1", name: "R1", botIds: [], createdAt: 1 });
			for (let i = 0; i < 50; i++) {
				draft.messages.push({
					id: `msg-${i}`,
					roomId: "room-1",
					accountId: "acc-1",
					text: `m-${i}`,
					sender: { type: "human", id: "acc-1", name: "alice" },
					createdAt: i,
					taskIds: [],
				});
			}
		});

		const logs = (
			store as unknown as {
				logs: {
					messages: { digest: (v: unknown) => string };
					tasks: { digest: (v: unknown) => string };
					conversationMessages: { digest: (v: unknown) => string };
				};
			}
		).logs;
		const msgDigest = vi.spyOn(logs.messages, "digest");
		const taskDigest = vi.spyOn(logs.tasks, "digest");
		const convDigest = vi.spyOn(logs.conversationMessages, "digest");

		await store.transact((draft) => {
			draft.devices[0]!.remark = "updated-no-log-scan";
		});
		expect(msgDigest).not.toHaveBeenCalled();
		expect(taskDigest).not.toHaveBeenCalled();
		expect(convDigest).not.toHaveBeenCalled();
		expect((await stat(store.wal.walPath)).size).toBeGreaterThan(0);

		await store.close();
		expect(JSON.parse(await readFile(store.path, "utf8")).checkpointSeq).toBe(2);
		expect((await stat(store.wal.walPath)).size).toBe(0);
	});
});
