import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSerializedJsonWriter } from "../../server/serialized-json-writer.js";

const tempDirs: string[] = [];

function tempFile(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-serialized-writer-"));
	tempDirs.push(dir);
	return join(dir, "state.json");
}

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("串行 JSON 落盘器", () => {
	it("write 按登记顺序落盘，后写覆盖先写", async () => {
		const file = tempFile();
		const writer = createSerializedJsonWriter(file, { label: "test" });
		writer.write({ n: 1 });
		writer.write({ n: 2 });
		await writer.flush();
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ n: 2 });
	});

	it("write 登记后立即改动内存对象，不影响已登记的快照", async () => {
		const file = tempFile();
		const writer = createSerializedJsonWriter(file, { label: "test" });
		const data = { list: [1] };
		writer.write(data);
		data.list.push(2);
		await writer.flush();
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ list: [1] });
	});

	it("remove 排在已登记的写入之后，旧快照不会把删掉的文件重建", async () => {
		const file = tempFile();
		const writer = createSerializedJsonWriter(file, { label: "test" });
		writer.write({ n: 1 });
		writer.remove();
		await writer.flush();
		expect(existsSync(file)).toBe(false);
	});

	it("单笔写入失败不会卡死后续写入（链自愈）", async () => {
		const file = tempFile();
		const writer = createSerializedJsonWriter(file, { label: "test" });
		writer.write({ n: 1 });
		await writer.flush();

		// 把目标换成同名目录：下一笔 rename 必定失败（EISDIR 不在瞬时重试白名单里）
		rmSync(file);
		mkdirSync(file);
		writer.write({ n: 2 });
		await writer.flush();
		expect(writer.lastError()).toBeTruthy();

		// 恢复成可写路径后，链仍能继续落盘
		rmSync(file, { recursive: true, force: true });
		writer.write({ n: 3 });
		await writer.flush();
		expect(writer.lastError()).toBeUndefined();
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ n: 3 });
	});
});
