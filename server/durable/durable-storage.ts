import { existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { loadDurableModule } from "./durable-loader.js";
import { createLogger } from "../logger.js";

const durableLog = createLogger("durable");

export interface DurableStorageHandle {
	storage: any;
	path?: string;
	isMemory: boolean;
}

export async function openDurableStorage(dataDir: string, cwd: string): Promise<DurableStorageHandle> {
	const durableDir = join(dataDir, "durable");
	if (!existsSync(durableDir)) {
		mkdirSync(durableDir, { recursive: true });
	}

	const slug = createHash("sha256").update(cwd).digest("hex").slice(0, 12);
	const dbPath = join(durableDir, `session-${slug}.sqlite`);

	try {
		const sqliteModule = await loadDurableModule("storage/sqlite/node").catch(() => null);

		if (sqliteModule && typeof sqliteModule.openNodeSqliteStorage === "function") {
			const storage = await sqliteModule.openNodeSqliteStorage(dbPath);
			return { storage, path: dbPath, isMemory: false };
		}
	} catch (err) {
		durableLog.warn("durable_sqlite_open_failed", {
			path: dbPath,
			error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
		});
	}

	const coreModule = await loadDurableModule().catch(() => null);

	if (coreModule && coreModule.MemoryStorage) {
		const storage = new coreModule.MemoryStorage();
		// 内存存储不落盘：进程退出后会话数据全部丢失，必须显式告警
		durableLog.warn("durable_memory_fallback", { path: dbPath, reason: "sqlite_unavailable" });
		return { storage, isMemory: true };
	}

	throw new Error("Pi Durable 依赖未安装。请运行 npm i -g @earendil-works/pi-durable 启用该引擎。");
}
