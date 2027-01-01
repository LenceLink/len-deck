import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isTunnelHttpAllowed } from "../../server/device-center/tunnel-access.js";
import { resolveTargetDir } from "../../server/plugin-assets.js";
import { addCustomCard, listCustomCards } from "../../server/canvas/canvas-cards.js";

describe("Stage 3 S1 · 服务端与设备中心安全红线加固", () => {
	it("isTunnelHttpAllowed：只读隧道拦截 /api/file/ 与 /api/office-media/ 尾斜杠绕过", () => {
		expect(isTunnelHttpAllowed("/api/file/?path=/etc/passwd", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/file///?path=readme.md&clientId=other", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/office-media/?path=/etc/passwd&media=a.png", "GET", "readonly")).toBe(false);
		expect(isTunnelHttpAllowed("/api/file/?path=docs/readme.md", "GET", "readonly")).toBe(true);
		expect(isTunnelHttpAllowed("/api/file?path=docs/readme.md", "GET", "readonly")).toBe(true);
	});

	it("resolveTargetDir：拒绝绝对路径、空路径与目录逃逸，仅允许插件目录内子路径", () => {
		const pluginDir = join(tmpdir(), "plugin-root-test");
		expect(resolveTargetDir(pluginDir, "artifacts")).toBe(join(pluginDir, "artifacts"));
		expect(resolveTargetDir(pluginDir, "nested/cache")).toBe(join(pluginDir, "nested", "cache"));
		expect(() => resolveTargetDir(pluginDir, "/etc/passwd")).toThrow();
		expect(() => resolveTargetDir(pluginDir, "../escape")).toThrow();
		expect(() => resolveTargetDir(pluginDir, ".")).toThrow();
		expect(() => resolveTargetDir(pluginDir, "")).toThrow();
	});

	it("canvas-cards：并发 addCustomCard 串行化落盘零丢更新", async () => {
		const dir = mkdtempSync(join(tmpdir(), "canvas-cards-s1-"));
		try {
			await Promise.all(
				Array.from({ length: 5 }, (_, i) =>
					addCustomCard(dir, { title: `Card ${i}`, role: "worker", instruction: `Do ${i}` }, () => true),
				),
			);
			const saved = listCustomCards(dir);
			expect(saved.length).toBe(5);
			expect(new Set(saved.map((c) => c.title)).size).toBe(5);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
