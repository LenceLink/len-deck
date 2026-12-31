import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import compression from "compression";
import { afterEach, describe, expect, it } from "vitest";
import { shouldCompressResponse } from "../../server/routes/http-core-routes.js";
import { clearThemeCssCache, readThemeCss, readThemeCssAsync } from "../../server/themes.js";

const tempDirs: string[] = [];

afterEach(() => {
	clearThemeCssCache();
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("DF-01: HTTP compression SSE safety & async theme CSS cache", () => {
	it("shouldCompressResponse skips 206/Content-Range, SSE, no-transform and x-no-compression, compresses JSON/CSS", () => {
		const mkReq = (headers: Record<string, string> = {}) => ({ headers }) as any;
		const mkRes = (headers: Record<string, string> = {}, statusCode = 200) =>
			({
				statusCode,
				getHeader(name: string) {
					const found = Object.entries(headers).find(([k]) => k.toLowerCase() === name.toLowerCase());
					return found?.[1];
				},
			}) as any;

		expect(shouldCompressResponse(mkReq(), mkRes({ "Content-Type": "text/plain" }, 206))).toBe(false);
		expect(
			shouldCompressResponse(
				mkReq(),
				mkRes({ "Content-Type": "text/plain", "Content-Range": "bytes 0-511/1024" }, 200),
			),
		).toBe(false);
		expect(shouldCompressResponse(mkReq(), mkRes({ "Content-Type": "text/event-stream; charset=utf-8" }))).toBe(false);
		expect(shouldCompressResponse(mkReq({ accept: "text/event-stream" }), mkRes())).toBe(false);
		expect(
			shouldCompressResponse(
				mkReq(),
				mkRes({ "Content-Type": "application/json", "Cache-Control": "no-cache, no-transform" }),
			),
		).toBe(false);
		expect(
			shouldCompressResponse(mkReq({ "x-no-compression": "1" }), mkRes({ "Content-Type": "application/json" })),
		).toBe(false);
		expect(shouldCompressResponse(mkReq(), mkRes({ "Content-Type": "application/json; charset=utf-8" }))).toBe(true);
		expect(shouldCompressResponse(mkReq(), mkRes({ "Content-Type": "text/css; charset=utf-8" }))).toBe(true);
	});

	it("SSE endpoint flushes immediately without gzip buffering while >1KB JSON is gzip-compressed", async () => {
		const app = express();
		app.use(compression({ threshold: 256, filter: shouldCompressResponse }));
		app.get("/sse", (_req, res) => {
			res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
			res.setHeader("Cache-Control", "no-cache");
			res.flushHeaders();
			res.write("data: hello\n\n");
			// Keep open briefly so any buffering would stall the first chunk read
			setTimeout(() => res.end(), 150);
		});
		app.get("/api/big", (_req, res) => {
			res.json({ payload: "x".repeat(2048) });
		});

		const server = app.listen(0, "127.0.0.1");
		await new Promise<void>((resolve) => server.once("listening", resolve));
		const port = (server.address() as AddressInfo).port;
		try {
			const bigRes = await fetch(`http://127.0.0.1:${port}/api/big`, {
				headers: { "Accept-Encoding": "gzip" },
			});
			expect(bigRes.status).toBe(200);
			// Node fetch auto-decompresses but preserves content-encoding header
			expect(bigRes.headers.get("content-encoding")).toBe("gzip");
			const json = (await bigRes.json()) as { payload: string };
			expect(json.payload.length).toBe(2048);

			const sseRes = await fetch(`http://127.0.0.1:${port}/sse`, {
				headers: { "Accept-Encoding": "gzip", Accept: "text/event-stream" },
			});
			expect(sseRes.status).toBe(200);
			expect(sseRes.headers.get("content-encoding")).toBeNull();
			const reader = sseRes.body!.getReader();
			const firstChunk = await Promise.race([
				reader.read(),
				new Promise<never>((_res, rej) => setTimeout(() => rej(new Error("SSE stalled")), 100)),
			]);
			const text = new TextDecoder().decode(firstChunk.value);
			expect(text).toContain("data: hello");
			await reader.cancel();
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("readThemeCssAsync matches readThemeCss and invalidates cache when an imported base file changes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-theme-cache-"));
		tempDirs.push(dir);
		const baseFile = join(dir, "base.css");
		const themeFile = join(dir, "main.css");
		writeFileSync(baseFile, ":root { --bg: #111111; }\n");
		writeFileSync(themeFile, '@import "./base.css";\n:root { --accent: #222222; }\n');

		const syncCss = readThemeCss(themeFile);
		const firstAsync = await readThemeCssAsync(themeFile);
		expect(firstAsync).toBe(syncCss);
		expect(firstAsync).toContain("--bg: #111111");

		// Cache hit
		const secondAsync = await readThemeCssAsync(themeFile);
		expect(secondAsync).toBe(firstAsync);

		// Modify imported base file and advance mtime to invalidate cache
		writeFileSync(baseFile, ":root { --bg: #ffffff; --extra: 1px; }\n");
		const future = new Date(Date.now() + 5000);
		utimesSync(baseFile, future, future);

		const thirdAsync = await readThemeCssAsync(themeFile);
		expect(thirdAsync).toContain("--bg: #ffffff");
		expect(thirdAsync).toContain("--accent: #222222");
	});
});
