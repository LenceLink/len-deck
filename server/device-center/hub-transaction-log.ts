import { createHash } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { forgetStorageIssue, noteStorageIssue, StorageBlockedError } from "../versioned-doc.js";
import { createLogger } from "../logger.js";
import type { ConversationMessage, HubState, HubTask, RoomMessage } from "./store.js";

export interface CollectionDiff<T> {
	upsert: T[];
	deleteIds: string[];
}

export interface HubTransactionDiff {
	messages: CollectionDiff<RoomMessage>;
	tasks: CollectionDiff<HubTask>;
	conversationMessages: CollectionDiff<ConversationMessage>;
	removedPartitions?: {
		messages?: string[];
		tasks?: string[];
		conversationMessages?: string[];
	};
}

export type HubIndexState = Omit<HubState, "messages" | "tasks" | "conversationMessages">;

export interface HubTransactionRecord {
	v: 1;
	seq: number;
	time: number;
	checksum: string;
	index: HubIndexState;
	diff: HubTransactionDiff;
}

export interface HubTransactionLogOptions {
	walPath: string;
}

export function computeTransactionChecksum(
	seq: number,
	time: number,
	index: HubIndexState,
	diff: HubTransactionDiff,
): string {
	const payload = JSON.stringify({ seq, time, index, diff });
	return createHash("sha256").update(payload).digest("hex");
}

export class HubTransactionLog {
	readonly walPath: string;
	private readonly log = createLogger("hub-transaction-log");
	private poisoned = false;
	/** 认不出的版本 / 损坏内容：原文件不重写、不追加，并登记到 storageIntegrity。 */
	private blocked: { state: "foreign" | "damaged"; reason: string } | undefined;
	/** 是否已对现有文件做过判态；首次追加/清空前补一次，避免直接向认不出的日志追加。 */
	private inspected = false;
	/** 内存跟踪的 WAL 当前字节数，省去每事务 open+fstat 并供阈值 checkpoint 判定 */
	private currentSize: number | undefined;

	constructor(options: HubTransactionLogOptions) {
		this.walPath = options.walPath;
	}

	estimatedSize(): number {
		return this.currentSize ?? 0;
	}

	isPoisoned(): boolean {
		return this.poisoned;
	}

	markPoisoned(): void {
		this.poisoned = true;
	}

	private block(state: "foreign" | "damaged", reason: string, foundVersion?: unknown): never {
		this.blocked = { state, reason };
		this.inspected = true;
		this.log.error("hub_transaction_log_blocked", { walPath: this.walPath, state, reason });
		noteStorageIssue({
			file: this.walPath,
			label: "device-hub-wal",
			state,
			reason,
			...(foundVersion === undefined ? {} : { foundVersion }),
		});
		throw new StorageBlockedError(this.walPath, state, reason);
	}

	private async size(): Promise<number> {
		try {
			const handle = await open(this.walPath, "r");
			try {
				return (await handle.stat()).size;
			} finally {
				await handle.close();
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
			throw error;
		}
	}

	private async truncate(size: number): Promise<void> {
		const handle = await open(this.walPath, "r+");
		try {
			await handle.truncate(size);
			await handle.sync();
			this.currentSize = size;
		} finally {
			await handle.close();
		}
	}

	async readTransactions(options: { readOnly?: boolean } = {}): Promise<{
		records: HubTransactionRecord[];
		tornTailDetected: boolean;
	}> {
		let handle;
		try {
			handle = await open(this.walPath, "r");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				this.blocked = undefined;
				this.inspected = true;
				this.currentSize = 0;
				forgetStorageIssue(this.walPath);
				return { records: [], tornTailDetected: false };
			}
			throw error;
		}

		let raw = "";
		try {
			raw = await handle.readFile({ encoding: "utf8" });
		} finally {
			await handle.close();
		}

		if (!raw.length) {
			this.blocked = undefined;
			this.inspected = true;
			this.currentSize = 0;
			forgetStorageIssue(this.walPath);
			return { records: [], tornTailDetected: false };
		}

		let completeContent = raw;
		let tornTailDetected = false;
		let validBytesCount = raw.length;

		if (!raw.endsWith("\n")) {
			tornTailDetected = true;
			const lastNewline = raw.lastIndexOf("\n");
			if (lastNewline >= 0) {
				completeContent = raw.slice(0, lastNewline + 1);
				validBytesCount = Buffer.byteLength(completeContent, "utf8");
			} else {
				completeContent = "";
				validBytesCount = 0;
			}
		}

		const lines = completeContent.split("\n");
		const records: HubTransactionRecord[] = [];
		let expectedSeq: number | undefined;

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			if (!line) continue;

			let parsed: HubTransactionRecord;
			try {
				parsed = JSON.parse(line) as HubTransactionRecord;
			} catch {
				this.block("damaged", `Corrupted Hub transaction log at line ${i + 1}: invalid JSON`);
			}

			if (!parsed || typeof parsed !== "object" || parsed.v !== 1) {
				const found = (parsed as { v?: unknown } | null)?.v;
				this.block(
					"foreign",
					`Corrupted Hub transaction log at line ${i + 1}: unsupported version ${String(found)} (expected 1)`,
					found,
				);
			}

			if (
				typeof parsed.seq !== "number" ||
				typeof parsed.time !== "number" ||
				typeof parsed.checksum !== "string" ||
				!parsed.index ||
				typeof parsed.index !== "object" ||
				!parsed.diff ||
				typeof parsed.diff !== "object"
			) {
				this.block("damaged", `Corrupted Hub transaction log at line ${i + 1}: invalid transaction schema`);
			}

			if (expectedSeq !== undefined && parsed.seq !== expectedSeq) {
				this.block(
					"damaged",
					`Corrupted Hub transaction log at line ${i + 1}: discontinuous sequence, expected ${expectedSeq} but got ${parsed.seq}`,
				);
			}
			expectedSeq = parsed.seq + 1;

			const expectedChecksum = computeTransactionChecksum(parsed.seq, parsed.time, parsed.index, parsed.diff);
			if (parsed.checksum !== expectedChecksum) {
				this.block("damaged", `Corrupted Hub transaction log at line ${i + 1} (seq ${parsed.seq}): checksum mismatch`);
			}

			records.push(parsed);
		}

		// 完整行全部通过判态后才清理被中断的尾部半行；认不出/损坏的文件保持原样不动。
		if (tornTailDetected && !options.readOnly) {
			try {
				await this.truncate(validBytesCount);
			} catch (truncateError) {
				this.poisoned = true;
				throw new Error(`Failed to truncate torn tail in WAL: ${(truncateError as Error).message}`);
			}
		}

		this.blocked = undefined;
		this.inspected = true;
		if (!tornTailDetected || options.readOnly) {
			this.currentSize = Buffer.byteLength(raw, "utf8");
		}
		forgetStorageIssue(this.walPath);
		return { records, tornTailDetected };
	}

	async append(seq: number, index: HubIndexState, diff: HubTransactionDiff): Promise<HubTransactionRecord> {
		if (this.poisoned) {
			throw new Error("Store WAL is poisoned due to previous rollback failure; operations halted");
		}
		if (!this.inspected) await this.readTransactions();
		if (this.blocked) throw new StorageBlockedError(this.walPath, this.blocked.state, this.blocked.reason);

		await mkdir(dirname(this.walPath), { recursive: true, mode: 0o700 });
		const previousSize = this.currentSize ?? (await this.size());

		const time = Date.now();
		const checksum = computeTransactionChecksum(seq, time, index, diff);
		const record: HubTransactionRecord = {
			v: 1,
			seq,
			time,
			checksum,
			index,
			diff,
		};
		const payload = JSON.stringify(record) + "\n";

		const handle = await open(this.walPath, "a", 0o600);
		try {
			await handle.writeFile(payload, "utf8");
			await handle.sync();
			this.currentSize = previousSize + Buffer.byteLength(payload, "utf8");
		} catch (appendError) {
			try {
				await this.truncate(previousSize);
			} catch {
				this.currentSize = undefined;
				this.poisoned = true;
			}
			throw appendError;
		} finally {
			await handle.close().catch(() => {});
		}

		return record;
	}

	async checkpoint(_checkpointSeq: number): Promise<void> {
		if (this.poisoned) return;
		if (!this.inspected) await this.readTransactions({ readOnly: true });
		if (this.blocked) throw new StorageBlockedError(this.walPath, this.blocked.state, this.blocked.reason);
		try {
			await this.truncate(0);
			forgetStorageIssue(this.walPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				this.currentSize = 0;
			} else {
				throw error;
			}
		}
	}
}
