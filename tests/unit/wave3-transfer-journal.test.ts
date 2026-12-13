import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createChunkedTransferReceiver,
	prepareChunkedTransfer,
	readChunkFromSource,
} from "../../server/device-center/transfer-stream.js";

describe("wave3 · 主题 3B 大文件传输 append-only chunk journal 与重启恢复（D-01 / D-02）", () => {
	it("D-02: 中间分片仅追加 chunks.journal 不重写 state.json，重启后完整恢复并在 staged 时压实清理 journal", async () => {
		const srcRoot = mkdtempSync(join(tmpdir(), "len-transfer-src-"));
		const dstRoot = mkdtempSync(join(tmpdir(), "len-transfer-dst-"));
		const dataDir = mkdtempSync(join(tmpdir(), "len-transfer-data-"));
		try {
			const c0 = Buffer.alloc(32 * 1024, 0x41);
			const c1 = Buffer.from("tail-chunk-bytes");
			const full = Buffer.concat([c0, c1]);
			writeFileSync(join(srcRoot, "big.bin"), full);

			const manifest = await prepareChunkedTransfer({
				root: srcRoot,
				paths: ["big.bin"],
				chunkSize: 32 * 1024,
			});
			expect(manifest.totalChunks).toBe(2);

			const receiver1 = createChunkedTransferReceiver({ root: dstRoot, dataDir, allowReceive: true });
			await receiver1.initTransfer(manifest);

			const storageDir = join(dataDir, "device-transfers");
			const sessionDirName = readdirSync(storageDir).find((name) => name.includes(manifest.transferId));
			expect(sessionDirName).toBeTruthy();
			const dir = join(storageDir, sessionDirName!);
			const stateBefore = readFileSync(join(dir, "state.json"), "utf8");

			const file = manifest.files[0];
			// 读第 0 片并写入（中间分片）：只追加 chunks.journal，不重写 state.json
			const chunk0 = await readChunkFromSource({
				root: srcRoot,
				path: file.path,
				offset: 0,
				size: manifest.chunkSize,
				expectedFileSize: file.size,
				expectedChunkSha256: file.chunkHashes![0],
			});
			const res0 = await receiver1.writeChunk({
				transferId: manifest.transferId,
				chunkIndex: 0,
				path: file.path,
				offset: 0,
				size: manifest.chunkSize,
				data: chunk0.buffer.toString("base64"),
				sha256: chunk0.sha256,
			});
			expect(res0.status).toBe("staging");
			expect(existsSync(join(dir, "chunks.journal"))).toBe(true);
			expect(readFileSync(join(dir, "state.json"), "utf8")).toBe(stateBefore);
			await receiver1.close();

			// 模拟重启：新实例从 state.json + chunks.journal 恢复第 0 片进度
			const receiver2 = createChunkedTransferReceiver({ root: dstRoot, dataDir, allowReceive: true });
			const initAfterRestart = await receiver2.initTransfer(manifest);
			expect(initAfterRestart.receivedChunks).toEqual([0]);

			// 读最后一片并写入（staging -> staged）：压实 state.json 并删除 chunks.journal
			const chunk1 = await readChunkFromSource({
				root: srcRoot,
				path: file.path,
				offset: manifest.chunkSize,
				size: file.size - manifest.chunkSize,
				expectedFileSize: file.size,
				expectedChunkSha256: file.chunkHashes![1],
			});
			const res1 = await receiver2.writeChunk({
				transferId: manifest.transferId,
				chunkIndex: 1,
				path: file.path,
				offset: manifest.chunkSize,
				size: file.size - manifest.chunkSize,
				data: chunk1.buffer.toString("base64"),
				sha256: chunk1.sha256,
			});
			expect(res1.status).toBe("staged");
			expect(existsSync(join(dir, "chunks.journal"))).toBe(false);
			await receiver2.close();
		} finally {
			rmSync(srcRoot, { recursive: true, force: true });
			rmSync(dstRoot, { recursive: true, force: true });
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});
