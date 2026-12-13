import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { DshRuntime } from "../../server/dsh/dsh-client.js";

describe("wave4 · 主题 4A DSH stdin 写侧背压控制（E-04）", () => {
	it("stdin.write 返回 false 时后续写入等待 drain 才发出，且 close 时不会永久挂死", async () => {
		const client = new DshRuntime({ cwd: process.cwd() } as any) as any;
		const written: string[] = [];
		const stdin = Object.assign(new EventEmitter(), {
			destroyed: false,
			writable: true,
			write(chunk: string) {
				written.push(chunk);
				// 第一条模拟高水位背压，返回 false
				return written.length > 1;
			},
		});
		client.proc = { stdin };

		const p1 = client._write({ seq: 1 });
		const p2 = client._write({ seq: 2 });

		// 等待微任务：p1 已发出但阻塞在 drain，p2 必须排队等待
		await new Promise((r) => setTimeout(r, 15));
		expect(written).toHaveLength(1);

		// 触发 drain 后两条均完成
		stdin.emit("drain");
		await Promise.all([p1, p2]);
		expect(written).toHaveLength(2);

		// 模拟再次触发背压后 stdin 提前 close：应 reject 而不是永久挂起
		const stdin2 = Object.assign(new EventEmitter(), {
			destroyed: false,
			writable: true,
			write() {
				return false;
			},
		});
		client.proc = { stdin: stdin2 };
		const p3 = client._write({ seq: 3 });
		await new Promise((r) => setTimeout(r, 10));
		stdin2.emit("close");
		await expect(p3).rejects.toThrow();
	});
});
