import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ClientStateStore } from "../../server/client-state.js";

const ROOT = resolve(import.meta.dirname, "../..");

describe("wave2 · 主题 2D ClientStateStore 异步串行合并写盘（X-01）", () => {
	it("X-01: asyncPersist=true 时高频写入内存即时可见、flush() 后落盘完整一致", async () => {
		const dir = mkdtempSync(join(tmpdir(), "len-client-state-async-"));
		const file = join(dir, "client-state.json");
		try {
			const store = new ClientStateStore(file, { asyncPersist: true });
			for (let i = 0; i < 20; i++) {
				store.remember("c1", `/tmp/proj-${i}`);
			}
			// 内存立即生效
			expect(store.get("c1").lastCwd).toBe("/tmp/proj-19");
			await store.flush();
			// 重建实例从磁盘读取，验证最后状态完整持久化
			const reloaded = new ClientStateStore(file);
			expect(reloaded.get("c1").lastCwd).toBe("/tmp/proj-19");
			expect(reloaded.get("c1").projects.length).toBe(20);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("X-01: server/index.ts 为 sharedStateStore 开启 asyncPersist 并在 shutdown() 冲刷", () => {
		const src = readFileSync(resolve(ROOT, "server/index.ts"), "utf8");
		expect(src).toContain('new ClientStateStore(join(DATA_DIR, "client-state.json"), { asyncPersist: true })');
		expect(src).toContain("await sharedStateStore.flush()");
	});
});
