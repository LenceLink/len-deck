import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBuildId, readDevNoCacheSetting } from "../../server/routes/http-core-routes.js";

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-http-core-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("readDevNoCacheSetting", () => {
	it("读取 __settings__.settings.devNoCache 布尔值", () => {
		const dataDir = tempDir();
		writeFileSync(
			join(dataDir, "client-state.json"),
			JSON.stringify({ __settings__: { settings: { devNoCache: true } } }),
		);
		expect(readDevNoCacheSetting(dataDir)).toBe(true);
	});

	it("缺失 / 非布尔 / 坏 JSON 返回 undefined", () => {
		const dataDir = tempDir();
		expect(readDevNoCacheSetting(dataDir)).toBeUndefined();
		writeFileSync(
			join(dataDir, "client-state.json"),
			JSON.stringify({ __settings__: { settings: { devNoCache: "yes" } } }),
		);
		expect(readDevNoCacheSetting(dataDir)).toBeUndefined();
		writeFileSync(join(dataDir, "client-state.json"), "{bad");
		expect(readDevNoCacheSetting(dataDir)).toBeUndefined();
	});
});

describe("createBuildId", () => {
	it("优先读取 meta build id", () => {
		const webDist = tempDir();
		writeFileSync(
			join(webDist, "index.html"),
			'<meta name="pi-web-build-id" content="build-123"><script src="/assets/index-abc.js"></script>',
		);
		expect(createBuildId(webDist)()).toBe("build-123");
	});

	it("没有 meta 时从 assets/index-<hash>.js 推导", () => {
		const webDist = tempDir();
		writeFileSync(join(webDist, "index.html"), '<script src="/assets/index-XyZ_123.js"></script>');
		expect(createBuildId(webDist)()).toBe("XyZ_123");
	});

	it("index.html 更新后刷新缓存，缺文件返回空串", () => {
		const webDist = tempDir();
		const indexPath = join(webDist, "index.html");
		writeFileSync(indexPath, '<meta name="pi-web-build-id" content="v1">');
		const read = createBuildId(webDist);
		expect(read()).toBe("v1");
		// 仅前端重新构建不重启后端时，index.html 变化应刷新 buildId
		writeFileSync(indexPath, '<meta name="pi-web-build-id" content="v2-rebuilt">');
		expect(read()).toBe("v2-rebuilt");
		expect(createBuildId(join(webDist, "missing"))()).toBe("");
	});
});
