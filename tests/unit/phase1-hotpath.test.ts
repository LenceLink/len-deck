import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	computeConversationCost,
	computeConversationCostBreakdown,
	loadModelPricingConfig,
} from "../../server/domains/model-pricing.js";
import { validateChunkedManifest, computeManifestHash } from "../../server/device-center/transfer-stream.js";
import { BrowserStorage, type CredentialEncryption } from "../../browser/storage/index.js";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const PRICING_A = {
	overrideDriverCost: true,
	models: { "openai/gpt-4o": { input: 5, output: 15, cacheRead: 1, cacheWrite: 2 } },
};
const PRICING_B = {
	overrideDriverCost: true,
	models: { "openai/gpt-4o": { input: 50, output: 150, cacheRead: 10, cacheWrite: 20 } },
};

describe("model-pricing 热路径缓存", () => {
	it("TTL 内不重复查盘，TTL 过期后立即读到文件新内容", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
		const dir = tempDir("phase1-pricing-");
		const file = path.join(dir, "pricing.json");
		fs.writeFileSync(file, JSON.stringify(PRICING_A));
		vi.stubEnv("PI_WEB_MODEL_PRICING_FILE", file);
		vi.stubEnv("PI_WEB_MODEL_PRICING_JSON", "");

		expect(loadModelPricingConfig().rules[0].price.input).toBe(5);

		// TTL 内改文件：命中内存缓存，不查盘（避免 flushSnapshot 热路径上的同步 statSync）
		fs.writeFileSync(file, JSON.stringify(PRICING_B));
		const bumped = fs.statSync(file).mtimeMs + 1000;
		fs.utimesSync(file, new Date(bumped), new Date(bumped));
		expect(loadModelPricingConfig().rules[0].price.input).toBe(5);

		// TTL 过期：重新查盘，拿到新价格
		vi.setSystemTime(new Date("2026-01-01T00:00:06Z"));
		expect(loadModelPricingConfig().rules[0].price.input).toBe(50);
	});

	it("env 变更立即失效，不等 TTL", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
		vi.stubEnv("PI_WEB_MODEL_PRICING_FILE", path.join(tempDir("phase1-pricing-env-"), "missing.json"));
		vi.stubEnv("PI_WEB_MODEL_PRICING_JSON", JSON.stringify(PRICING_A));
		expect(loadModelPricingConfig().rules[0].price.input).toBe(5);

		// 同一毫秒内换 env：必须立刻生效（单测里动态改 env 的用例依赖这一点）
		vi.stubEnv("PI_WEB_MODEL_PRICING_JSON", JSON.stringify(PRICING_B));
		expect(loadModelPricingConfig().rules[0].price.input).toBe(50);

		// 换配置文件路径同样立即失效
		const dir = tempDir("phase1-pricing-path-");
		const file = path.join(dir, "pricing.json");
		fs.writeFileSync(file, JSON.stringify(PRICING_A));
		vi.stubEnv("PI_WEB_MODEL_PRICING_FILE", file);
		vi.stubEnv("PI_WEB_MODEL_PRICING_JSON", "");
		expect(loadModelPricingConfig().rules[0].price.input).toBe(5);
	});

	it("accumulateConversationCost 按会话对象 + 统计快照记忆化，统计/价格变化后重算", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
		vi.stubEnv("PI_WEB_MODEL_PRICING_FILE", path.join(tempDir("phase1-memo-"), "missing.json"));
		vi.stubEnv("PI_WEB_MODEL_PRICING_JSON", JSON.stringify(PRICING_A));

		const conv: {
			lastModel: string;
			messages: { role: string; model: string; usage: Record<string, number> }[];
			stats: { cost: number; tokens: Record<string, number> };
		} = {
			lastModel: "openai/gpt-4o",
			messages: [
				{
					role: "assistant",
					model: "openai/gpt-4o",
					usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
			stats: { cost: 0, tokens: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } },
		};
		expect(computeConversationCost(conv)).toBe(5);

		// 原地追加一条消息（长度变化）：缓存失效并重算
		conv.messages.push({
			role: "assistant",
			model: "openai/gpt-4o",
			usage: { input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0 },
		});
		conv.stats.tokens.output = 1_000_000;
		expect(computeConversationCost(conv)).toBe(20);

		// 只有 stats.cost 变化（无自定义规则时才生效，这里用计价版本变化验证失效）
		vi.stubEnv("PI_WEB_MODEL_PRICING_JSON", JSON.stringify(PRICING_B));
		expect(computeConversationCost(conv)).toBe(200);

		// 记忆化命中也要返回独立对象：改写分项不污染缓存
		const fresh = {
			lastModel: "openai/gpt-4o",
			messages: [
				{
					role: "assistant",
					model: "openai/gpt-4o",
					usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
			stats: { cost: 0, tokens: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } },
		};
		const first = computeConversationCostBreakdown(fresh);
		expect(first.breakdown!.input).toBe(50);
		first.breakdown!.input = -1;
		const second = computeConversationCostBreakdown(fresh);
		expect(second.breakdown!.input).toBe(50);
		expect(second.total).toBe(50);
	});
});

describe("transfer-stream manifest 祖先冲突 O(n) 校验", () => {
	const uuid = "11111111-2222-4333-8444-555555555555";
	function manifest(files: { path: string; size: number }[]) {
		let offset = 0;
		let firstChunkIndex = 0;
		const entries = files.map((f) => {
			const entry = {
				path: f.path,
				size: f.size,
				sha256: "a".repeat(64),
				offset,
				chunkCount: 1,
				firstChunkIndex,
			};
			offset += f.size;
			firstChunkIndex += 1;
			return entry;
		});
		return {
			version: 2 as const,
			transferId: uuid,
			totalBytes: offset,
			totalFiles: entries.length,
			totalChunks: entries.length,
			chunkSize: 32 * 1024,
			files: entries,
			manifestHash: computeManifestHash(entries),
		};
	}

	it("接受正常的扁平/多级路径清单", () => {
		const res = validateChunkedManifest(
			manifest([
				{ path: "a.txt", size: 10 },
				{ path: "dir/b.txt", size: 20 },
				{ path: "dir/sub/c.txt", size: 30 },
				{ path: "dir2/c.txt", size: 40 },
			]),
		);
		expect(res.totalFiles).toBe(4);
	});

	it("拒绝重复路径（大小写不敏感）", () => {
		expect(() =>
			validateChunkedManifest(
				manifest([
					{ path: "dir/a.txt", size: 10 },
					{ path: "DIR/A.txt", size: 10 },
				]),
			),
		).toThrow(/Duplicate manifest file path/);
	});

	it("拒绝文件与父目录冲突（任意顺序，报错语义不变）", () => {
		expect(() =>
			validateChunkedManifest(
				manifest([
					{ path: "bundle", size: 10 },
					{ path: "bundle/inner.txt", size: 10 },
				]),
			),
		).toThrow(/Bundle file\/ancestor collision/);

		// 反过来（祖先在后）同样拒绝
		expect(() =>
			validateChunkedManifest(
				manifest([
					{ path: "bundle/inner.txt", size: 10 },
					{ path: "bundle", size: 10 },
				]),
			),
		).toThrow(/Bundle file\/ancestor collision/);

		// 多级祖先同样命中
		expect(() =>
			validateChunkedManifest(
				manifest([
					{ path: "a/b/c.txt", size: 10 },
					{ path: "a/b", size: 10 },
				]),
			),
		).toThrow(/Bundle file\/ancestor collision/);

		// 仅前缀相同的兄弟路径不算冲突
		expect(() =>
			validateChunkedManifest(
				manifest([
					{ path: "bundle", size: 10 },
					{ path: "bundle2/inner.txt", size: 10 },
				]),
			),
		).not.toThrow();
	});
});

const encryption: CredentialEncryption = {
	isEncryptionAvailable: () => true,
	encryptString: (value) => Buffer.from(`protected:${value}`),
	decryptString: (value) => {
		const text = value.toString();
		if (!text.startsWith("protected:")) throw new Error("Wrong OS key");
		return text.slice(10);
	},
};
const credential = {
	id: "id-1",
	name: "Example",
	url: "https://example.com/",
	username: "user",
	password: "test-secret-value",
	createdAt: "2026-01-01",
};

describe("browser/storage JSON 读取缓存", () => {
	it("写入后立即可见新值（缓存主动失效）", () => {
		const dir = tempDir("phase1-browser-storage-");
		const storage = new BrowserStorage(dir, encryption);

		expect(storage.getSettings().theme).toBe("dark");
		storage.saveSettings({ theme: "light", searchEngine: "google" });
		expect(storage.getSettings()).toMatchObject({ theme: "light", searchEngine: "google" });
		storage.saveSettings({ theme: "midnight" });
		expect(storage.getSettings()).toMatchObject({ theme: "midnight", searchEngine: "google" });

		storage.savePasswords([credential]);
		expect(storage.listPasswords()).toEqual([credential]);
		storage.savePasswords([{ ...credential, password: "rotated-secret" }]);
		expect(storage.listPasswords()).toEqual([{ ...credential, password: "rotated-secret" }]);

		storage.saveTabs({ urls: ["https://example.com"], activeIndex: 0 });
		expect(storage.loadTabs()).toEqual({ urls: ["https://example.com"], activeIndex: 0 });
	});

	it("外部改写文件后（指纹变化）读到磁盘新值，删除文件后退回默认值", () => {
		const dir = tempDir("phase1-browser-storage-ext-");
		const storage = new BrowserStorage(dir, encryption);
		storage.saveSettings({ theme: "light" });
		expect(storage.getSettings().theme).toBe("light");

		// 模拟另一个进程/用户手工改文件
		fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ theme: "solarized" }));
		expect(storage.getSettings().theme).toBe("solarized");

		fs.rmSync(path.join(dir, "settings.json"));
		expect(storage.getSettings().theme).toBe("dark");
	});

	it("缓存命中不重复读盘：同一份未变化文件只解析一次", () => {
		const dir = tempDir("phase1-browser-storage-hit-");
		const storage = new BrowserStorage(dir, encryption);
		storage.saveSettings({ theme: "light" });
		// 首次读取填充缓存
		expect(storage.getSettings().theme).toBe("light");
		const readSpy = vi.spyOn(fs, "readFileSync");
		try {
			for (let i = 0; i < 5; i++) expect(storage.getSettings().theme).toBe("light");
			expect(readSpy.mock.calls.filter(([target]) => String(target).endsWith("settings.json"))).toHaveLength(0);
		} finally {
			readSpy.mockRestore();
		}
	});
});
