import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createChunkedTransferReceiver,
	prepareChunkedTransfer,
	readChunkFromSource,
} from "../../server/device-center/transfer-stream.js";

describe("Stage 3 S2 · 设备中心运行态加固", () => {
	it("chunked apply：存在冲突拒绝时保留暂存且允许重新 preview + overwrite 重试", async () => {
		const base = mkdtempSync(join(tmpdir(), "len-s2-chunked-"));
		const srcDir = join(base, "src");
		const dstDir = join(base, "dst");
		const dataDir = join(base, "data");
		mkdirSync(srcDir, { recursive: true });
		mkdirSync(dstDir, { recursive: true });
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(join(srcDir, "a.txt"), "new-content-from-src", "utf8");
		writeFileSync(join(dstDir, "a.txt"), "old-content-at-dst", "utf8");

		const receiver = createChunkedTransferReceiver({ root: dstDir, dataDir, allowReceive: true });
		try {
			const manifest = await prepareChunkedTransfer({ root: srcDir, paths: ["a.txt"] });
			await receiver.initTransfer(manifest);
			const fileEntry = manifest.files[0]!;
			const chunk = await readChunkFromSource({
				root: srcDir,
				path: fileEntry.path,
				offset: 0,
				size: fileEntry.size,
			});
			await receiver.writeChunk({
				transferId: manifest.transferId,
				chunkIndex: 0,
				path: fileEntry.path,
				offset: 0,
				size: chunk.buffer.length,
				data: chunk.buffer.toString("base64"),
				sha256: chunk.sha256,
			});

			const p1 = await receiver.preview(manifest.transferId);
			expect(p1.files[0]?.status).toBe("conflict");

			// 未授权 overwrite 时被拒绝，应保留暂存而不是删除
			const r1 = await receiver.apply({
				transferId: manifest.transferId,
				revision: p1.revision,
				decisions: {},
			});
			expect(r1.rejected).toHaveLength(1);
			expect(readFileSync(join(dstDir, "a.txt"), "utf8")).toBe("old-content-at-dst");

			// 重新 preview 并显式授权 overwrite 应成功落盘并清理暂存
			const p2 = await receiver.preview(manifest.transferId);
			const r2 = await receiver.apply({
				transferId: manifest.transferId,
				revision: p2.revision,
				decisions: { "a.txt": "overwrite" },
			});
			expect(r2.applied).toEqual(["a.txt"]);
			expect(r2.rejected).toEqual([]);
			expect(readFileSync(join(dstDir, "a.txt"), "utf8")).toBe("new-content-from-src");
		} finally {
			await receiver.close();
			rmSync(base, { recursive: true, force: true });
		}
	});
});
