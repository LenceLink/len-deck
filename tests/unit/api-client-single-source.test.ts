/**
 * 前端 HTTP 单源守卫（细则见 `docs/architecture-ui.md`「HTTP 请求」与 `web/src/api-client.ts` 头注释）。
 *
 * 判据五条：
 *   1. `web/src/api-client.ts` 是唯一知道「URL 怎么拼（appUrl + 口令）」与「失败回执怎么读」的模块。
 *   2. 其它模块不许再手搓「先 `json().catch()`、再自己拼错误文案」这套失败解读——
 *      一旦各处自写，同一种失败就会在不同面板显示成 `500` / `HTTP 500` / `Request failed (500)`。
 *   3. `web/src` 下所有直接 `fetch(` 必须走 `apiFetch` / `appUrl` / `apiUrl` / `withToken` 包装；
 *      仅二进制 / 媒体 / 外部 URL 等资源类文件在显式 allowlist 内允许直接 fetch。
 *   4. 任何文件都不许再拿 `/api/` 地址裸调 `fetch(`（含 allowlist 内的文件）：
 *      `withToken(appUrl(...))` 是给 `<img src>` / `<iframe>` / `EventSource` 这类「浏览器自己去取」的
 *      地址用的，一旦同一个地址交给 `fetch`，就必须改成 `apiFetch(path, init)`，否则口令 / 同源 /
 *      JSON body 三件事又各写一遍。
 *   5. 设备中心 6 个组件不得再自行拼接 `/api/device-center/` 前缀，统一走 `device-center-client.ts`。
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiFetch } from "../../web/src/api-client.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/**
 * 允许直接 `fetch(` 的资源类文件（二进制 / 媒体 / 外部 URL / 已预构造 appUrl 的变量）。
 * 只许删，不许加；新增文件必须先走 `apiFetch` 或显式 `appUrl` 包装。
 */
const RESOURCE_FETCH_ALLOWLIST = new Set([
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

	it("任何文件都禁止把 /api 地址裸交给 fetch（含 appUrl / withToken 包装与白名单）", () => {
		const offenders: string[] = [];
		for (const path of sources) {
			if (path === "web/src/api-client.ts") continue;
			const source = read(path);
			// `fetch(` 到最近的 `)` 之间出现 `/api/`：无论外面包了几层 appUrl / withToken 都算裸调。
			for (const match of source.matchAll(/\bfetch\s*\([^)]*\/api\//g)) {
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

describe("apiFetch 请求体兼容：对象走 JSON，BodyInit 原样透传", () => {
	type Call = { url: unknown; init: RequestInit | undefined };
	let calls: Call[] = [];

	function stubFetch() {
		calls = [];
		const mock = vi.fn(async (url: unknown, init?: RequestInit) => {
			calls.push({ url, init });
			return new Response(null, { status: 204 });
		});
		vi.stubGlobal("fetch", mock);
		return mock;
	}

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("普通对象：JSON.stringify + 自动 Content-Type + 默认 POST + same-origin", async () => {
		stubFetch();
		await apiFetch("/api/x", { body: { a: 1 } });
		const init = calls[0].init as RequestInit;
		expect(init.method).toBe("POST");
		expect(init.body).toBe('{"a":1}');
		expect(init.headers).toEqual({ "Content-Type": "application/json" });
		expect(init.credentials).toBe("same-origin");
	});

	it("对象体显式 method 不被默认 POST 覆盖", async () => {
		stubFetch();
		await apiFetch("/api/x", { method: "PATCH", body: { a: 1 } });
		expect((calls[0].init as RequestInit).method).toBe("PATCH");
	});

	it("字符串体原样透传，不再 JSON.stringify（不会被加引号）", async () => {
		stubFetch();
		await apiFetch("/api/x", { body: "raw=1&b=2" });
		const init = calls[0].init as RequestInit;
		expect(init.body).toBe("raw=1&b=2");
		expect(init.headers).toBeUndefined();
	});

	it("FormData 原样透传（同一实例），不擅自补 Content-Type", async () => {
		stubFetch();
		const form = new FormData();
		form.set("file", "x");
		await apiFetch("/api/x", { body: form });
		const init = calls[0].init as RequestInit;
		expect(init.body).toBe(form);
		expect(init.headers).toBeUndefined();
	});

	it("Blob / ArrayBuffer / TypedArray / URLSearchParams 原样透传", async () => {
		const bodies = [
			new Blob(["x"]),
			new Uint8Array([1, 2]).buffer,
			new Uint8Array([1, 2]),
			new URLSearchParams({ a: "1" }),
		];
		for (const body of bodies) {
			stubFetch();
			await apiFetch("/api/x", { body });
			const init = calls[0].init as RequestInit;
			expect(init.body).toBe(body);
			expect(init.headers).toBeUndefined();
		}
	});

	it("raw body 时调用方 headers 原样保留", async () => {
		stubFetch();
		await apiFetch("/api/x", { body: "abc", headers: { "Content-Type": "text/plain" } });
		expect((calls[0].init as RequestInit).headers).toEqual({ "Content-Type": "text/plain" });
	});

	it("对象体仍允许调用方覆盖 Content-Type（保持既有语义）", async () => {
		stubFetch();
		await apiFetch("/api/x", { body: { a: 1 }, headers: { "Content-Type": "application/vnd.api+json" } });
		const init = calls[0].init as RequestInit;
		expect(init.headers).toEqual({ "Content-Type": "application/vnd.api+json" });
		expect(init.body).toBe('{"a":1}');
	});

	it("没有任何 option 时发裸 URL（不塞 credentials），保持既有语义", async () => {
		stubFetch();
		await apiFetch("/api/x");
		expect(calls[0].init).toBeUndefined();
		expect(String(calls[0].url)).toContain("/api/x");
	});
});
