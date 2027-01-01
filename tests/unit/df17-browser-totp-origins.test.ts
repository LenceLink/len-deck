import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserStorage } from "../../browser/storage/index.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("DF-17 BrowserStorage.listTotpOrigins 零解密优化", () => {
	it("返回去重后的非空 origin 列表且不调用 decryptString", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-browser-df17-"));
		dirs.push(dir);
		const encryptString = vi.fn((text: string) => Buffer.from(`cipher:${text}`, "utf8"));
		const decryptString = vi.fn((buf: Buffer) => buf.toString("utf8").replace(/^cipher:/, ""));
		const storage = new BrowserStorage(dir, {
			isEncryptionAvailable: () => true,
			encryptString,
			decryptString,
		});

		storage.saveTotp([
			{
				id: "t1",
				issuer: "GitHub",
				label: "alice",
				secret: "JBSWY3DPEHPK3PXP",
				origin: "https://github.com",
				digits: 6,
				period: 30,
				algorithm: "SHA1",
			},
			{
				id: "t2",
				issuer: "GitHub Work",
				label: "bob",
				secret: "JBSWY3DPEHPK3PXQ",
				origin: "https://github.com",
				digits: 6,
				period: 30,
				algorithm: "SHA1",
			},
			{
				id: "t3",
				issuer: "Cloudflare",
				label: "ops",
				secret: "JBSWY3DPEHPK3PXR",
				origin: "https://dash.cloudflare.com",
				digits: 6,
				period: 30,
				algorithm: "SHA1",
			},
			{
				id: "t4",
				issuer: "NoOrigin",
				label: "local",
				secret: "JBSWY3DPEHPK3PXS",
				origin: "",
				digits: 6,
				period: 30,
				algorithm: "SHA1",
			},
		]);

		decryptString.mockClear();
		const origins = storage.listTotpOrigins();
		expect(origins).toEqual(["https://github.com", "https://dash.cloudflare.com"]);
		expect(decryptString).not.toHaveBeenCalled();

		// 对比 listTotp 仍正常解密全部条目
		const entries = storage.listTotp();
		expect(entries).toHaveLength(4);
		expect(decryptString).toHaveBeenCalledTimes(4);
	});

	it("加密不可用（锁库）时拒绝返回 origin，避免圆点误亮", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-browser-df17-lock-"));
		dirs.push(dir);
		let unlocked = true;
		const storage = new BrowserStorage(dir, {
			isEncryptionAvailable: () => unlocked,
			encryptString: (text: string) => Buffer.from(`cipher:${text}`, "utf8"),
			decryptString: (buf: Buffer) => buf.toString("utf8").replace(/^cipher:/, ""),
		});
		storage.saveTotp([
			{
				id: "t1",
				issuer: "GitHub",
				label: "alice",
				secret: "JBSWY3DPEHPK3PXP",
				origin: "HTTPS://GITHUB.COM/login",
				digits: 6,
				period: 30,
				algorithm: "SHA1",
			},
		]);
		expect(storage.listTotpOrigins()).toEqual(["https://github.com"]);
		unlocked = false;
		expect(() => storage.listTotpOrigins()).toThrow();
	});
});
