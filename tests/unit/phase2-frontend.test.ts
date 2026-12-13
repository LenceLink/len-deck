// @vitest-environment jsdom
/**
 * 阶段 2 前端单源与交互稳定性（Batch 2B）守卫。
 *
 * 判据：
 *   1. `requestJson` 只在 204/205 或空正文时返回 `{}`；2xx 但正文不是 JSON（网关 HTML 错误页）
 *      必须抛错并带状态码 + 摘要，不能静默返回 `{}` 把故障伪装成「成功的空结果」（W-02）。
 *   2. 输入框文本只有 `applyComposerText` 一个写入口，`@` 文件搜索带防抖 + 可作废（W-01 / W-06）。
 *   3. 右栏 cwd 拉取与 10s 轮询分成两个 effect，轮询定时器不随无关状态重置（W-03）。
 *   4. 消息编辑态 effect 不把每帧新建的回调放进依赖（P3-01）；左栏布局测量按轻量签名触发（P3-03）。
 *   5. 插件视图 / 原生 CLI 面板不为非激活实例常驻渲染（W-04 / W-05）。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, requestJson } from "../../web/src/api-client.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

function mockFetch(response: Response) {
	const fetchMock = vi.fn(async () => response);
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("requestJson 回执解析（W-02）", () => {
	it("204 无正文：返回 {}", async () => {
		mockFetch(new Response(null, { status: 204 }));
		await expect(requestJson("/api/thing")).resolves.toEqual({});
	});

	it("200 但正文只有空白：返回 {}", async () => {
		mockFetch(new Response("  \n\t ", { status: 200 }));
		await expect(requestJson("/api/thing")).resolves.toEqual({});
	});

	it("200 合法 JSON：原样返回对象", async () => {
		mockFetch(new Response(JSON.stringify({ ok: true, items: [1, 2] }), { status: 200 }));
		await expect(requestJson("/api/thing")).resolves.toEqual({ ok: true, items: [1, 2] });
	});

	it("200 但正文是 HTML 错误页：抛 ApiError，带状态码与摘要（不再静默返回 {}）", async () => {
		mockFetch(
			new Response("<html><body><h1>502 Bad Gateway</h1></body></html>", {
				status: 200,
				headers: { "Content-Type": "text/html" },
			}),
		);
		const error = await requestJson("/api/thing").then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(ApiError);
		const apiError = error as ApiError;
		expect(apiError.status).toBe(200);
		expect(apiError.message).toContain("200");
		expect(apiError.message).toContain("502 Bad Gateway");
		// 摘要压成一行：正文里的换行/缩进不该把提示撑成多行
		expect(apiError.message.includes("\n")).toBe(false);
	});

	it("失败回执仍走 ApiError（errorFor 未提供时）", async () => {
		mockFetch(new Response(JSON.stringify({ error: "boom", code: "E_BOOM" }), { status: 500 }));
		const error = await requestJson("/api/thing").then(
			() => null,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(ApiError);
		expect((error as ApiError).status).toBe(500);
		expect((error as ApiError).message).toBe("boom");
		expect((error as ApiError).code).toBe("E_BOOM");
	});
});

describe("输入框文本单源（W-01）", () => {
	const source = read("web/src/components/ChatInput.tsx");

	it("只有 applyComposerText 同时写 text 与镜像 ref", () => {
		expect(source).toContain("const applyComposerText = (next: string, opts?: { persist?: boolean })");
		const body = source.slice(source.indexOf("const applyComposerText"));
		const fn = body.slice(0, body.indexOf("\n\t};"));
		for (const ref of ["textRef.current", "textMirrorRef.current", "menuTextRef.current", "setText(next)"]) {
			expect(fn, ref).toContain(ref);
		}
	});

	it("补全 / 回填 / 发送清空都走单入口，不再各自 setText + 镜像 ref", () => {
		const helperStart = source.indexOf("const applyComposerText");
		const helperEnd = source.indexOf("\n\t};", helperStart);
		const outsideHelper = source.slice(0, helperStart) + source.slice(helperEnd);
		// 除单入口本身，任何地方都不该再直接调 setText（否则与镜像 ref 两处各自为政）
		expect(outsideHelper.includes("setText(")).toBe(false);
		// 写入点全部汇到单入口：群成员插入 / 输入 / 补全 / 回填 / 发送后清空
		expect((source.match(/applyComposerText\(/g) ?? []).length).toBeGreaterThanOrEqual(9);
		expect(source).toContain("applyComposerText(next, { persist: true })");
		expect(source).toContain('applyComposerText("")');
	});
});

describe("@ 文件搜索防抖与取消（W-06）", () => {
	const source = read("web/src/components/ChatInput.tsx");

	it("有 200ms 防抖常量与 debouncedFileSearch", () => {
		expect(source).toContain("AT_FILE_SEARCH_DEBOUNCE_MS = 200");
		expect(source).toContain("const debouncedFileSearch = (query: string)");
		expect(source).toContain("run: () => debouncedFileSearch(query)");
	});

	it("用 AbortController 作废前一次未完成请求，并在卸载时收尾", () => {
		expect(source).toContain("new AbortController()");
		expect(source).toContain("fileSearchAbortRef.current?.abort()");
		expect(source).toContain("useEffect(() => () => cancelPendingFileSearch(), [])");
		// 菜单重算（输入变更）即作废上一轮
		expect(source).toContain("cancelPendingFileSearch();\n\t\tconst m = value.match");
	});
});

describe("右栏拉取与轮询解耦（W-03）", () => {
	const source = read("web/src/components/RightPanel.tsx");

	it("cwd 变更立即拉取只依赖 cwd", () => {
		expect(source).toContain("}, [cwd, request]);");
	});

	it("10s 轮询定时器只装一次，从 ref 读最新 request/path", () => {
		expect(source).toContain("const pollRef = useRef({ request, path: currentPath });");
		expect(source).toContain("pollRef.current = { request, path: currentPath };");
		expect(source).toContain("}, []);");
		// 旧的合并写法（cwd 变化就 return 掉、定时器依赖 currentPath）必须消失
		expect(source.includes("if (cwd !== lastCwd.current) {")).toBe(false);
		expect(source.includes("}, [cwd, currentPath, request]);")).toBe(false);
	});
});

describe("消息编辑态 effect 依赖（P3-01）", () => {
	const source = read("web/src/components/Message.tsx");

	it("值型依赖补齐到 editRequest + canEdit，回调走 ref 避免每帧重跑", () => {
		expect(source).toContain("const editHandlersRef = useRef({ startEdit, onEditRequestConsumed });");
		expect(source).toContain("editHandlersRef.current.startEdit();");
		expect(source).toContain("}, [editRequest, canEdit]);");
		expect(source.includes("}, [editRequest]);")).toBe(false);
	});
});

describe("左栏布局测量按轻量签名触发（P3-03）", () => {
	const source = read("web/src/components/LeftPanel.tsx");

	it("布局测量 effect 只依赖行序签名", () => {
		expect(source).toContain("}, [leftLayoutSignature]);");
		expect(source).toContain("const leftLayoutSignature = useMemo(");
		expect(source).toContain("layoutKey:");
	});

	it("签名包含行序 / 运行态 / 折叠与展开配额", () => {
		const start = source.indexOf("layoutKey: [");
		const block = source.slice(start, source.indexOf('].join(","),', start));
		for (const token of ["isCollapsed", "maxVisible", "isBlockRunning(block)", "isRowRunning(row)"]) {
			expect(block, token).toContain(token);
		}
	});
});

describe("插件视图与原生 CLI 面板不常驻渲染（W-04 / W-05）", () => {
	const source = read("web/src/App.tsx");

	it("插件视图套 DeferredMount（与 canvas / devices 一致）", () => {
		const start = source.indexOf("{pluginViews.map((entry) => {");
		const block = source.slice(start, source.indexOf("})}", start));
		expect(block).toContain("<DeferredMount active={active}>");
		expect(block).toContain("<PluginView entry={entry} />");
	});

	it("原生 CLI 面板只挂当前实例，其余只留空壳", () => {
		const start = source.indexOf("{Object.entries(cachedNativeClis).map(([id, info]) => {");
		const block = source.slice(start, source.indexOf("})}", start));
		expect(block).toContain("{isCurrent && (");
		expect(block).toContain("<NativeCliPanel");
	});
});
