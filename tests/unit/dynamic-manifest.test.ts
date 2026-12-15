import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildDynamicManifest,
	parseThemeBgCookie,
	registerWebDistRoutes,
} from "../../server/routes/assets-plugins-routes.js";

describe("PWA 动态 manifest 与首帧系统色", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("parseThemeBgCookie 仅接受合法的 3/6 位 hex 颜色并支持 URL 解码", () => {
		expect(parseThemeBgCookie("foo=1; pi_theme_bg=%23ffffff; bar=2")).toBe("#ffffff");
		expect(parseThemeBgCookie("pi_theme_bg=#abc")).toBe("#abc");
		expect(parseThemeBgCookie("pi_theme_bg=red")).toBeNull();
		expect(parseThemeBgCookie("pi_theme_bg=%2312345; x=1")).toBeNull();
		expect(parseThemeBgCookie(undefined)).toBeNull();
	});

	it("buildDynamicManifest 合法颜色覆写 background_color 与 theme_color，否则保持原样", () => {
		const raw = JSON.stringify({ name: "LenDeck", background_color: "#1e2538", theme_color: "#1e1e2e" });
		const updated = JSON.parse(buildDynamicManifest(raw, "#ffffff")) as Record<string, unknown>;
		expect(updated.background_color).toBe("#ffffff");
		expect(updated.theme_color).toBe("#ffffff");
		expect(buildDynamicManifest(raw, "invalid")).toBe(raw);
		expect(buildDynamicManifest(raw, null)).toBe(raw);
	});

	it("GET /manifest.webmanifest 按 Cookie 动态返回且禁用缓存", async () => {
		const dir = mkdtempSync(join(tmpdir(), "len-manifest-"));
		tempDirs.push(dir);
		writeFileSync(
			join(dir, "manifest.webmanifest"),
			JSON.stringify({ name: "LenDeck", background_color: "#1e2538", theme_color: "#1e1e2e" }),
		);
		const app = express();
		registerWebDistRoutes(app, {
			pkgRoot: dir,
			webDist: dir,
			readDevNoCacheSetting: () => true,
			isRestartChild: false,
		});

		const server = createServer(app);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const port = (server.address() as AddressInfo).port;
			const baseUrl = `http://127.0.0.1:${port}`;

			const resWhite = await fetch(`${baseUrl}/manifest.webmanifest`, {
				headers: { Cookie: "pi_theme_bg=%23ffffff" },
			});
			expect(resWhite.status).toBe(200);
			expect(resWhite.headers.get("cache-control")).toContain("no-store");
			expect(resWhite.headers.get("vary")).toContain("Cookie");
			expect(await resWhite.json()).toMatchObject({
				background_color: "#ffffff",
				theme_color: "#ffffff",
			});

			const resDefault = await fetch(`${baseUrl}/manifest.webmanifest`);
			expect(resDefault.status).toBe(200);
			expect(await resDefault.json()).toMatchObject({
				background_color: "#1e2538",
				theme_color: "#1e1e2e",
			});
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("web/index.html 具备浅色系统首帧兜底与 none 暗色显式铺底", () => {
		const html = readFileSync(join(process.cwd(), "web/index.html"), "utf8");
		expect(html).toContain('<meta name="theme-color" media="(prefers-color-scheme: light)" content="#1e1e2e" />');
		expect(html).not.toContain("@media (prefers-color-scheme: light)");
		expect(html).toContain('if (saved === "none")');
		expect(html).toContain('root.style.setProperty("--pi-boot-bg", "#1e1e2e")');
		expect(html).toContain('root.style.backgroundColor = "#1e1e2e"');
		expect(html).toContain('id === "white" || (!saved && prefersLight)');
	});
});
