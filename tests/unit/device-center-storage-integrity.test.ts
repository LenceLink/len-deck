import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { DevicePortals } from "../../server/device-center/device-portals.js";
import { createMobileNotificationForwarder } from "../../server/device-center/mobile-notification-forwarder.js";
import { createTaskReportOutbox } from "../../server/device-center/task-report-outbox.js";
import { TaskRecoveryManager } from "../../server/device-center/task-recovery.js";
import { DeviceHubStore } from "../../server/device-center/store.js";
import { HubTransactionLog } from "../../server/device-center/hub-transaction-log.js";
import {
	appendPublicationJournal,
	createPublicationJournal,
	loadPublicationJournals,
	publicationJournalDirectory,
	readPublicationJournal,
} from "../../server/device-center/publication-journal.js";
import { installDeviceTransfers } from "../../server/device-center/transfers.js";
import { publicationFixture } from "../helpers/publish-intent-fixture.js";
import {
	resetStorageIntegrityForTests,
	storageIntegritySnapshot,
	StorageBlockedError,
} from "../../server/versioned-doc.js";

const dirs: string[] = [];
function directory(): string {
	const dir = mkdtempSync(join(tmpdir(), "device-center-integrity-"));
	dirs.push(dir);
	return dir;
}
beforeEach(() => resetStorageIntegrityForTests());
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	resetStorageIntegrityForTests();
});

describe("device-center 存储完整性（#982 四态）", () => {
	it("device-portals：版本不认识与损坏都拒写并保持原文件", async () => {
		const dir = directory();
		const path = join(dir, "device-portals.json");
		const foreign = JSON.stringify({ version: 2, publicUrl: "https://hub.example", ports: [], allocations: [] });
		writeFileSync(path, foreign);
		await expect(DevicePortals.open(dir, "https://hub.example", [])).rejects.toThrow(StorageBlockedError);
		expect(readFileSync(path, "utf8")).toBe(foreign);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({
			file: "device-portals.json",
			state: "foreign",
			foundVersion: 2,
		});

		resetStorageIntegrityForTests();
		const damaged = "{ broken json";
		writeFileSync(path, damaged);
		await expect(DevicePortals.open(dir, "https://hub.example", [])).rejects.toThrow(StorageBlockedError);
		expect(readFileSync(path, "utf8")).toBe(damaged);
		expect(readdirSync(dir)).toEqual(["device-portals.json"]);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({
			file: "device-portals.json",
			state: "damaged",
		});
	});

	it("device-mobile-notifications：版本不认识与损坏都拒绝启动并保持原文件", async () => {
		const dir = directory();
		const path = join(dir, "device-mobile-notifications.json");
		const binding = { hubUrl: "https://hub.example", deviceId: "device-1", credential: "secret" };
		const event = {
			eventId: "event-1",
			kind: "done" as const,
			clientId: "client-1",
			sessionId: "session-1",
			occurredAt: Date.now(),
		};
		const foreign = JSON.stringify({ version: 2, entries: [] });
		writeFileSync(path, foreign);
		const first = createMobileNotificationForwarder({ dataDir: dir, getBinding: () => binding });
		await expect(first.enqueue(event)).rejects.toThrow(StorageBlockedError);
		expect(readFileSync(path, "utf8")).toBe(foreign);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({
			file: "device-mobile-notifications.json",
			state: "foreign",
		});
		await first.dispose();

		resetStorageIntegrityForTests();
		const damaged = "{ broken json";
		writeFileSync(path, damaged);
		const second = createMobileNotificationForwarder({ dataDir: dir, getBinding: () => binding });
		await expect(second.enqueue(event)).rejects.toThrow(StorageBlockedError);
		expect(readFileSync(path, "utf8")).toBe(damaged);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({
			file: "device-mobile-notifications.json",
			state: "damaged",
		});
		await second.dispose();
	});

	it("task-report-outbox：版本不认识与损坏都在构造期失败并保持原文件", async () => {
		const dir = directory();
		const task = { id: "task", attemptId: "attempt", roomId: "room", botId: "bot" };
		const outbox = createTaskReportOutbox(dir, "device", "https://hub");
		await outbox.capture(task, "hello");
		const scopeDir = readdirSync(join(dir, "task-report-outboxes"))[0];
		const path = join(dir, "task-report-outboxes", scopeDir, "outbox.json");
		const document = JSON.parse(readFileSync(path, "utf8"));
		const foreign = JSON.stringify({ ...document, version: 2 });
		writeFileSync(path, foreign);
		expect(() => createTaskReportOutbox(dir, "device", "https://hub")).toThrow(StorageBlockedError);
		expect(readFileSync(path, "utf8")).toBe(foreign);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({ file: "outbox.json", state: "foreign" });

		resetStorageIntegrityForTests();
		const damaged = "{ broken json";
		writeFileSync(path, damaged);
		expect(() => createTaskReportOutbox(dir, "device", "https://hub")).toThrow(StorageBlockedError);
		expect(readFileSync(path, "utf8")).toBe(damaged);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({ file: "outbox.json", state: "damaged" });
	});

	it("task-recovery：版本不认识与损坏都置 loadError 并阻止覆盖", async () => {
		const dir = directory();
		const path = join(dir, "task-recovery-state.json");
		const lease = {
			taskId: "task",
			attemptId: "attempt",
			botId: "bot",
			deviceId: "device",
			roomId: "room",
			leaseToken: "token",
			leaseGeneration: 1,
		};
		const foreign = JSON.stringify({ version: 3, deviceId: "device", outbox: [], activeLeases: [] });
		writeFileSync(path, foreign);
		const first = new TaskRecoveryManager({ dataDir: dir, deviceId: "device" });
		expect(first.outboxLoadError).toBe(true);
		await expect(first.recordTaskStart(lease)).rejects.toThrow(/Outbox persistence blocked/i);
		expect(readFileSync(path, "utf8")).toBe(foreign);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({
			file: "task-recovery-state.json",
			state: "foreign",
			foundVersion: 3,
		});

		resetStorageIntegrityForTests();
		const damaged = "{ broken json";
		writeFileSync(path, damaged);
		const second = new TaskRecoveryManager({ dataDir: dir, deviceId: "device" });
		expect(second.outboxLoadError).toBe(true);
		await expect(second.recordTaskStart(lease)).rejects.toThrow(/Outbox persistence blocked/i);
		expect(readFileSync(path, "utf8")).toBe(damaged);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({
			file: "task-recovery-state.json",
			state: "damaged",
		});
	});

	it("store：device-hub.json 版本不认识与损坏都 fail-closed 且不产生放生副本", async () => {
		const dir = directory();
		const path = join(dir, "device-hub.json");
		const foreign = JSON.stringify({ version: 3 });
		writeFileSync(path, foreign);
		await expect(DeviceHubStore.open(dir)).rejects.toThrow(StorageBlockedError);
		expect(readFileSync(path, "utf8")).toBe(foreign);
		expect(readdirSync(dir)).toEqual(["device-hub.json"]);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({ file: "device-hub.json", state: "foreign" });

		resetStorageIntegrityForTests();
		const damaged = "{ broken json";
		writeFileSync(path, damaged);
		await expect(DeviceHubStore.open(dir)).rejects.toThrow(StorageBlockedError);
		expect(readFileSync(path, "utf8")).toBe(damaged);
		expect(readdirSync(dir)).toEqual(["device-hub.json"]);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({ file: "device-hub.json", state: "damaged" });
	});

	it("hub-transaction-log：未知版本不重写不追加并登记 storageIntegrity", async () => {
		const dir = directory();
		const walPath = join(dir, "hub-wal.jsonl");
		const diff = {
			messages: { upsert: [], deleteIds: [] },
			tasks: { upsert: [], deleteIds: [] },
			conversationMessages: { upsert: [], deleteIds: [] },
		};
		const foreign = `${JSON.stringify({
			v: 2,
			seq: 1,
			time: 1,
			checksum: "x",
			index: { version: 2 },
			diff,
		})}\n`;
		writeFileSync(walPath, foreign);
		const wal = new HubTransactionLog({ walPath });
		await expect(wal.readTransactions()).rejects.toThrow(StorageBlockedError);
		expect(readFileSync(walPath, "utf8")).toBe(foreign);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({
			file: "hub-wal.jsonl",
			state: "foreign",
			foundVersion: 2,
		});
		await expect(wal.append(1, { version: 2 } as any, diff)).rejects.toThrow(StorageBlockedError);
		await expect(wal.checkpoint(0)).rejects.toThrow(StorageBlockedError);
		expect(readFileSync(walPath, "utf8")).toBe(foreign);

		resetStorageIntegrityForTests();
		const damaged = `{"v":1,"seq":1,"broken\n`;
		writeFileSync(walPath, damaged);
		const damagedWal = new HubTransactionLog({ walPath });
		await expect(damagedWal.readTransactions()).rejects.toThrow(StorageBlockedError);
		expect(readFileSync(walPath, "utf8")).toBe(damaged);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({
			file: "hub-wal.jsonl",
			state: "damaged",
		});
	});

	it("publication-journal：未知版本不追加不重写并登记 storageIntegrity", async () => {
		const dataDir = directory();
		const { intent } = publicationFixture();
		const repository = {
			repoRoot: join(dataDir, "repo"),
			commonDir: join(dataDir, "repo", ".git"),
			repositoryId: intent.repositoryId,
			objectFormat: intent.objectFormat,
		};
		const journal = await createPublicationJournal(dataDir, intent, repository);
		const dir = publicationJournalDirectory(dataDir);
		const name = readdirSync(dir)[0];
		const path = join(dir, name);
		const raw = readFileSync(path, "utf8");
		const foreign = raw.replace('"version":1', '"version":2');
		writeFileSync(path, foreign);
		await expect(readPublicationJournal(dataDir, intent)).rejects.toThrow(StorageBlockedError);
		await expect(loadPublicationJournals(dataDir)).rejects.toThrow(StorageBlockedError);
		await expect(
			appendPublicationJournal(dataDir, journal, "cas_started", { processEpoch: journal.processEpoch }),
		).rejects.toThrow(StorageBlockedError);
		expect(readFileSync(path, "utf8")).toBe(foreign);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({
			file: name,
			state: "foreign",
			foundVersion: 2,
		});
	});

	it("transfers：旧裸数组升级为版本化信封，未知版本与损坏都拒写并保持原文件", async () => {
		const dir = directory();
		const path = join(dir, "device-transfers.json");
		const legacy = [
			{
				id: "receipt-1",
				sourceDeviceId: "source",
				sourceBotId: "source-bot",
				targetBotId: "target-bot",
				sourceBotRevision: 1,
				targetBotRevision: 1,
				accountId: "account",
				roomId: "room",
				targetDeviceId: "target",
				localTransferId: "local",
				roomMembers: "members",
				expiresAt: Date.now() + 60_000,
			},
		];
		writeFileSync(path, JSON.stringify(legacy));
		const install = () =>
			installDeviceTransfers({
				app: express(),
				dataDir: dir,
				relay: { callDevice: vi.fn() } as any,
				store: {} as any,
				authenticateAgent: async () => undefined,
			});
		await install();
		const migrated = JSON.parse(readFileSync(path, "utf8"));
		expect(migrated).toMatchObject({ version: 1, receipts: [expect.objectContaining({ id: "receipt-1" })] });

		resetStorageIntegrityForTests();
		const foreign = JSON.stringify({ version: 2, receipts: [] });
		writeFileSync(path, foreign);
		await expect(install()).rejects.toThrow(StorageBlockedError);
		expect(readFileSync(path, "utf8")).toBe(foreign);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({
			file: "device-transfers.json",
			state: "foreign",
			foundVersion: 2,
		});

		resetStorageIntegrityForTests();
		const damaged = "{ broken json";
		writeFileSync(path, damaged);
		await expect(install()).rejects.toThrow(StorageBlockedError);
		expect(readFileSync(path, "utf8")).toBe(damaged);
		expect(storageIntegritySnapshot().blocked[0]).toMatchObject({
			file: "device-transfers.json",
			state: "damaged",
		});
	});
});
