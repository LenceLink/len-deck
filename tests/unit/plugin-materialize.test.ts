import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	MATERIALIZE_RECEIPT,
	isMaterialized,
	materializePlugin,
	readMaterializeReceipt,
} from "../../server/plugin-materialize.js";

const dirs: string[] = [];
function tempDir(prefix = "pi-materialize-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}
function makeSource(version = "1.0.0", id = "demo"): string {
	const dir = tempDir("pi-materialize-src-");
	writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id, version }));
	writeFileSync(join(dir, "index.mjs"), "export default {};");
	mkdirSync(join(dir, "lib"), { recursive: true });
	writeFileSync(join(dir, "lib", "util.mjs"), "export const x = 1;");
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("plugin-materialize", () => {
	it("首次物化 created，写回执且 isMaterialized 为 true", async () => {
		const sourceDir = makeSource();
		const targetDir = join(tempDir("pi-materialize-dst-"), "demo");
		const outcome = await materializePlugin({ id: "demo", sourceDir, targetDir });
		expect(outcome.status).toBe("created");
		expect(outcome.files).toBeGreaterThan(0);
		expect(existsSync(join(targetDir, MATERIALIZE_RECEIPT))).toBe(true);
		expect(readMaterializeReceipt(targetDir)?.installedVersion).toBe("1.0.0");
		expect(isMaterialized(targetDir, "demo")).toBe(true);
	});

	it("完整目录重复物化返回 present，不改内容", async () => {
		const sourceDir = makeSource();
		const targetDir = join(tempDir("pi-materialize-dst-"), "demo");
		await materializePlugin({ id: "demo", sourceDir, targetDir });
		const before = readFileSync(join(targetDir, "index.mjs"), "utf8");
		const outcome = await materializePlugin({ id: "demo", sourceDir, targetDir });
		expect(outcome.status).toBe("present");
		expect(readFileSync(join(targetDir, "index.mjs"), "utf8")).toBe(before);
	});

	it("缺文件时 repaired 只补缺，不覆盖已有文件", async () => {
		const sourceDir = makeSource();
		const targetDir = join(tempDir("pi-materialize-dst-"), "demo");
		await materializePlugin({ id: "demo", sourceDir, targetDir });
		rmSync(join(targetDir, "lib", "util.mjs"));
		writeFileSync(join(targetDir, "index.mjs"), "custom");
		const outcome = await materializePlugin({ id: "demo", sourceDir, targetDir });
		expect(outcome.status).toBe("repaired");
		expect(readFileSync(join(targetDir, "index.mjs"), "utf8")).toBe("custom");
		expect(existsSync(join(targetDir, "lib", "util.mjs"))).toBe(true);
	});

	it("upgrade 覆盖并更新回执版本", async () => {
		const sourceDir = makeSource("1.0.0");
		const targetDir = join(tempDir("pi-materialize-dst-"), "demo");
		await materializePlugin({ id: "demo", sourceDir, targetDir });
		const upgradedSource = makeSource("2.0.0");
		const beforeOverwrite = vi.fn();
		const outcome = await materializePlugin({
			id: "demo",
			sourceDir: upgradedSource,
			targetDir,
			upgrade: true,
			beforeOverwrite,
		});
		expect(outcome.status).toBe("upgraded");
		expect(beforeOverwrite).toHaveBeenCalled();
		expect(readMaterializeReceipt(targetDir)?.installedVersion).toBe("2.0.0");
	});

	it("来源 manifest id 不匹配返回 source-invalid", async () => {
		const sourceDir = makeSource("1.0.0", "other");
		const targetDir = join(tempDir("pi-materialize-dst-"), "demo");
		expect((await materializePlugin({ id: "demo", sourceDir, targetDir })).status).toBe("source-invalid");
		expect(existsSync(targetDir)).toBe(false);
	});

	it("回执版本不认识时拒写并保留原回执；损坏回执改名放生一次", async () => {
		const sourceDir = makeSource();
		const targetDir = join(tempDir("pi-materialize-dst-"), "demo");
		await materializePlugin({ id: "demo", sourceDir, targetDir });
		const receipt = join(targetDir, MATERIALIZE_RECEIPT);
		const foreign = JSON.stringify({ version: 2, id: "demo", installedVersion: "9.9.9", files: [], at: "" });
		writeFileSync(receipt, foreign);
		expect(readMaterializeReceipt(targetDir)).toBeNull();
		expect(isMaterialized(targetDir, "demo")).toBe(false);
		const outcome = await materializePlugin({ id: "demo", sourceDir: makeSource("2.0.0"), targetDir, upgrade: true });
		expect(outcome.status).toBe("failed");
		expect(readFileSync(receipt, "utf8")).toBe(foreign);
		rmSync(receipt);
		writeFileSync(receipt, "{broken");
		expect(readMaterializeReceipt(targetDir)).toBeNull();
		expect(readdirSync(targetDir).some((name) => name.startsWith(`${MATERIALIZE_RECEIPT}.corrupt-`))).toBe(true);
	});

	it("beforeOverwrite 抛错时返回 failed 且保留旧目录", async () => {
		const sourceDir = makeSource("1.0.0");
		const targetDir = join(tempDir("pi-materialize-dst-"), "demo");
		await materializePlugin({ id: "demo", sourceDir, targetDir });
		const old = readFileSync(join(targetDir, "index.mjs"), "utf8");
		const outcome = await materializePlugin({
			id: "demo",
			sourceDir: makeSource("2.0.0"),
			targetDir,
			upgrade: true,
			beforeOverwrite: () => {
				throw new Error("backup failed");
			},
		});
		expect(outcome.status).toBe("failed");
		expect(readFileSync(join(targetDir, "index.mjs"), "utf8")).toBe(old);
	});
});
