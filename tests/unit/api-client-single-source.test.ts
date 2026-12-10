/**
 * 前端 HTTP 单源守卫（细则见 `docs/architecture-ui.md`「HTTP 请求」与 `web/src/api-client.ts` 头注释）。
 *
 * 判据四条：
 *   1. `web/src/api-client.ts` 是唯一知道「URL 怎么拼（appUrl + 口令）」与「失败回执怎么读」的模块。
 *   2. 其它模块不许再手搓「先 `json().catch()`、再自己拼错误文案」这套失败解读——
 *      一旦各处自写，同一种失败就会在不同面板显示成 `500` / `HTTP 500` / `Request failed (500)`。
 *   3. `web/src` 下所有直接 `fetch(` 必须走 `apiFetch` / `appUrl` / `apiUrl` / `withToken` 包装；
 *      仅二进制 / 媒体 / 外部 URL 等资源类文件在显式 allowlist 内允许直接 fetch。
 *   4. 设备中心 6 个组件不得再自行拼接 `/api/device-center/` 前缀，统一走 `device-center-client.ts`。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/**
 * 允许直接 `fetch(` 的资源类文件（二进制 / 媒体 / 外部 URL / 已预构造 appUrl 的变量）。
 * 只许删，不许加；新增文件必须先走 `apiFetch` 或显式 `appUrl` 包装。
 */
const RESOURCE_FETCH_ALLOWLIST = new Set([
	"web/src/App.tsx",
	"web/src/components/GroupNativeInteractions.tsx",
	"web/src/components/ToolDiffDrawer.tsx",
	"web/src/components/TurnReviewDrawer.tsx",
	"web/src/download.ts",
	"web/src/file-transfer.ts",
	"web/src/image-preview-actions.ts",
]);

/** 合法的 URL 包装函数：命中任一即视为经过单源 URL 构造。 */
const URL_WRAPPER_PATTERN = /^(?:apiFetch|apiUrl|appUrl|appResourceUrl|withToken)\s*\(/;

function walk(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
		if (["node_modules", ".git", "dist"].includes(entry.name)) continue;
		const path = `${dir}/${entry.name}`;
		if (entry.isDirectory()) walk(path, out);
		else if (/\.(ts|tsx)$/.test(entry.name)) out.push(path);
	}
	return out;
}

const sources = walk("web/src");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

function lineOf(source: string, index: number): number {
	return source.slice(0, index).split("\n").length;
}

describe("前端 HTTP 单源", () => {
	it("api-client.ts 自带 URL 拼接与失败解读", () => {
		const client = read("web/src/api-client.ts");
		expect(client).toContain('from "./auth-token"');
		expect(client).toContain('from "./base-url"');
		for (const name of ["export function apiUrl", "export function apiFetch", "export async function requestJson"]) {
			expect(client, name).toContain(name);
		}
	});

	it("只有 api-client.ts 手写失败回执解读", () => {
		const offenders = sources.filter(
			(path) => path !== "web/src/api-client.ts" && /json\(\)\.catch\(\s*\(\)\s*=>/.test(read(path)),
		);
		expect(offenders).toEqual([]);
	});

	it("直接 fetch 必须走 apiFetch 或显式 appUrl/apiUrl 包装（资源类白名单除外）", () => {
		const offenders: string[] = [];
		for (const path of sources) {
			if (path === "web/src/api-client.ts" || RESOURCE_FETCH_ALLOWLIST.has(path)) continue;
			const source = read(path);
			for (const match of source.matchAll(/\bfetch\s*\(/g)) {
				const arg = source.slice(match.index + match[0].length).trimStart();
				if (!URL_WRAPPER_PATTERN.test(arg)) {
					offenders.push(`${path}:${lineOf(source, match.index)}`);
				}
			}
		}
		expect(offenders).toEqual([]);
	});

	it("任何文件都禁止裸 fetch 字面量 /api 地址（白名单也不例外）", () => {
		const offenders: string[] = [];
		for (const path of sources) {
			if (path === "web/src/api-client.ts") continue;
			const source = read(path);
			for (const match of source.matchAll(/\bfetch\s*\(\s*["'`]\/api\//g)) {
				offenders.push(`${path}:${lineOf(source, match.index)}`);
			}
		}
		expect(offenders).toEqual([]);
	});

	it("设备中心 6 个组件统一走 device-center-client，不得再自建 requestJson 调用", () => {
		const components = [
			"web/src/components/GroupIntegration.tsx",
			"web/src/components/GroupDeliveries.tsx",
			"web/src/components/DeviceFileTransfer.tsx",
			"web/src/components/DeviceCenter.tsx",
			"web/src/components/GroupConversation.tsx",
			"web/src/components/DeviceGroups.tsx",
		];
		const offenders = components.filter((path) => {
			const source = read(path);
			return source.includes("requestJson") || !source.includes("device-center-client");
		});
		expect(offenders).toEqual([]);
	});
});
