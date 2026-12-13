import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
	capEntries,
	DEFAULT_TITLES,
	deletePrefixedEntries,
	isDefaultTitle,
	MAX_MARKER_ORIGINS,
	MAX_NOTIFIED_QUESTIONS,
	MAX_TURN_DIFF_CACHE,
	SNAPSHOT_INTERVAL_MS,
} from "../../server/domains/session-common";
import {
	clearPluginRegistrations,
	createPluginHostApi,
	emitPluginHostTheme,
	triggerPluginUiAction,
	withPluginScopeAsync,
} from "../../web/src/plugin-host";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");

function sourceOf(rel: string): string {
	return readFileSync(join(root, rel), "utf8");
}

/** 最小依赖的 host API：只用到注册类能力，其余给空实现。 */
function hostApi() {
	return createPluginHostApi({
		send: () => true,
		isReady: () => true,
		setView: () => {},
		getCwd: () => "/tmp",
		getWorkspaceRoots: () => [],
		listSessions: () => [],
		getConversationId: () => "conv-1",
		isConversationBlank: () => false,
	});
}

describe("phase3 · session-common 轻量公共规则（P3-13）", () => {
	it("SNAPSHOT_INTERVAL_MS 是唯一单源（60ms）", () => {
		expect(SNAPSHOT_INTERVAL_MS).toBe(60);
	});

	it("三处会话实现不再各写一份快照间隔 / 默认标题判定", () => {
		const universal = sourceOf("server/universal/universal-session.ts");
		const dsh = sourceOf("server/dsh/dsh-agent-service.ts");
		const pi = sourceOf("server/agent-service.ts");

		// 本地重复定义必须消失，改由 domains/session-common 提供
		for (const [name, src] of [
			["universal-session", universal],
			["dsh-agent-service", dsh],
		] as const) {
			expect(src, `${name} 不应再本地定义 SNAPSHOT_INTERVAL_MS`).not.toMatch(/^const SNAPSHOT_INTERVAL_MS = 60;$/m);
			expect(src, `${name} 应引用 domains/session-common`).toContain('from "../domains/session-common.js"');
		}
		expect(universal, "universal 不应再本地定义 isDefaultTitle").not.toContain("static isDefaultTitle(");
		expect(dsh, "dsh 不应再本地定义 isDefaultTitle").not.toContain("static isDefaultTitle(");
		expect(pi, "agent-service 应引用 domains/session-common 的快照间隔").toContain(
			'from "./domains/session-common.js"',
		);
	});

	it("isDefaultTitle 取并集：空/纯空白与中英默认标题都算默认", () => {
		for (const title of [undefined, null, "", "   ", "\t\n"]) {
			expect(isDefaultTitle(title), `${JSON.stringify(title)} 应算默认`).toBe(true);
		}
		for (const title of DEFAULT_TITLES) {
			expect(isDefaultTitle(title), `${title} 应算默认`).toBe(true);
			expect(isDefaultTitle(`  ${title}  `), `${title}（带空白）应算默认`).toBe(true);
		}
		// universal 旧实现认得的全集
		for (const title of ["新对话", "New chat", "New Chat", "对话", "Chat"]) {
			expect(isDefaultTitle(title)).toBe(true);
		}
	});

	it("isDefaultTitle 不会把已命名标题误判成默认", () => {
		for (const title of ["修复登录 bug", "New chat 后续排查", "chat", "对话列表优化", "Chatterbox", "0"]) {
			expect(isDefaultTitle(title), `${title} 不是默认标题`).toBe(false);
		}
	});
});

describe("phase3 · 只增不减容器治理（C-06 / C-09 / P3-02）", () => {
	it("capEntries 对 Set 按插入序淘汰最老条目", () => {
		const set = new Set<string>();
		for (const key of ["a", "b", "c", "d", "e"]) {
			set.add(key);
			capEntries(set, 3);
			expect(set.size).toBeLessThanOrEqual(3);
		}
		expect([...set]).toEqual(["c", "d", "e"]);
	});

	it("capEntries 对 Map 同样按插入序淘汰最老条目", () => {
		const map = new Map<string, number>();
		for (let i = 0; i < 10; i += 1) {
			map.set(`k${i}`, i);
			capEntries(map, 4);
		}
		expect(map.size).toBe(4);
		expect([...map.keys()]).toEqual(["k6", "k7", "k8", "k9"]);
	});

	it("capEntries 未超限时不动、上限为 0 时清空", () => {
		const map = new Map([
			["a", 1],
			["b", 2],
		]);
		capEntries(map, 10);
		expect([...map.keys()]).toEqual(["a", "b"]);
		capEntries(map, 0);
		expect(map.size).toBe(0);
	});

	it("deletePrefixedEntries 只清指定会话前缀的条目", () => {
		const notified = new Set(["s1:q1", "s1:q2", "s2:q1"]);
		expect(deletePrefixedEntries(notified, "s1:")).toBe(2);
		expect([...notified]).toEqual(["s2:q1"]);

		const map = new Map([
			["s1:x", 1],
			["s3:y", 2],
		]);
		expect(deletePrefixedEntries(map, "s1:")).toBe(1);
		expect([...map.keys()]).toEqual(["s3:y"]);
		// 前缀不匹配时不误删
		expect(deletePrefixedEntries(map, "s9:")).toBe(0);
	});

	it("容量上限常量是有界的正整数", () => {
		for (const max of [MAX_NOTIFIED_QUESTIONS, MAX_TURN_DIFF_CACHE, MAX_MARKER_ORIGINS]) {
			expect(Number.isInteger(max)).toBe(true);
			expect(max).toBeGreaterThan(0);
			expect(max).toBeLessThanOrEqual(10_000);
		}
	});

	it("agent-service / universal-session 的容器在写入点带容量上限、在移除点带清理", () => {
		const pi = sourceOf("server/agent-service.ts");
		expect(pi).toContain("capEntries(this.notifiedQuestions, MAX_NOTIFIED_QUESTIONS)");
		expect(pi).toContain("capEntries(this.turnDiffsBySession, MAX_TURN_DIFF_CACHE)");
		expect(pi).toContain("this.turnDiffsBySession.delete(this.turnDiffKey(conv))");
		expect(pi).toContain("deletePrefixedEntries(this.notifiedQuestions,");
		// dispose 终态必须把会话表与只增不减容器一起释放
		const disposeBody = pi.slice(pi.lastIndexOf("async dispose(): Promise<void> {"));
		expect(disposeBody).toContain("this.convs.clear();");
		expect(disposeBody).toContain("this.notifiedQuestions.clear();");
		expect(disposeBody).toContain("this.turnDiffsBySession.clear();");

		const universal = sourceOf("server/universal/universal-session.ts");
		expect(universal).toContain("capEntries(this.markerOrigins, MAX_MARKER_ORIGINS)");
		expect(universal).toContain("this.markerOrigins.delete(id)");
	});
});

describe("phase3 · 错误吞没修复（E-01 / E-02）", () => {
	it("universal-session 的 setModel 失败不再静默空 catch", () => {
		const src = sourceOf("server/universal/universal-session.ts");
		expect(src).not.toContain("turnDriver.setModel(turn.model).catch(() => {})");
		expect(src).toContain("setModel(${turn.model}) 失败");
		expect(src).toContain('this.emitNotice(\n\t\t\t\t\t\t\t\t"warning",');
	});

	it("agy 驱动的事件处理失败会带事件类型打 warn，而不是空 catch", () => {
		const src = sourceOf("server/universal/drivers/agy.ts");
		expect(src).not.toMatch(/this\.handleAgyEvent\(event, this\.activeSink\);\s*\n\s*\} catch \{\}/);
		expect(src).toContain("流事件处理失败（type=${eventType}）");
		expect(src).toContain("console.warn(");
	});
});

describe("phase3 · 扩展清单原子写防覆写（B-04）", () => {
	it("installed.json 写回走临时文件 + rename，且读取区分 ENOENT 与解析失败", () => {
		const src = sourceOf("desktop/browser-host.ts");
		// 原子写：先落 tmp 再 rename
		expect(src).toContain("const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;");
		expect(src).toContain("await rename(tmp, file);");
		// 读取：只有文件不存在才当空清单，解析失败必须抛错阻断写回
		expect(src).toContain('code === "ENOENT"');
		expect(src).toContain("无法解析，已阻断写回");
		// 只读消费方走宽松读取，坏清单不影响启动/列表
		expect(src).toContain("await this.readInstalledSafe()");
	});
});

describe("phase3 · 插件注册清理（防热重载残留）", () => {
	it("clearPluginRegistrations 清掉该插件的顶栏动作、快捷键、提供方与钩子", async () => {
		const api = hostApi();
		const action = vi.fn();
		const shortcut = vi.fn();
		const theme = vi.fn();

		await withPluginScopeAsync("plugin-a", async () => {
			api.onTopbarAction("refresh", action);
			api.shortcuts.register("ctrl+shift+r", shortcut);
			api.searchProviders.register({ id: "a-search", label: "A", search: async () => [] });
			api.onTheme(theme);
		});

		// 注册生效
		await expect(triggerPluginUiAction("plugin-a", "refresh", "item-1")).resolves.toBe(true);
		expect(action).toHaveBeenCalledTimes(1);
		emitPluginHostTheme("dark");
		expect(theme).toHaveBeenCalledTimes(1);

		expect(clearPluginRegistrations("plugin-a")).toBe(4);

		// 清理后不再触发
		await expect(triggerPluginUiAction("plugin-a", "refresh", "item-1")).resolves.toBe(false);
		expect(action).toHaveBeenCalledTimes(1);
		emitPluginHostTheme("light");
		expect(theme).toHaveBeenCalledTimes(1);
	});

	it("clearPluginRegistrations 只清目标插件，不影响其他插件", async () => {
		const api = hostApi();
		const keep = vi.fn();
		await withPluginScopeAsync("plugin-b", async () => api.onTopbarAction("act", keep));
		await withPluginScopeAsync("plugin-c", async () => api.onTopbarAction("act", vi.fn()));

		expect(clearPluginRegistrations("plugin-c")).toBe(1);
		await expect(triggerPluginUiAction("plugin-b", "act", "x")).resolves.toBe(true);
		expect(keep).toHaveBeenCalledTimes(1);
	});

	it("手动反注册后台账不再累积，未知插件清理返回 0", async () => {
		const api = hostApi();
		const dispose = await withPluginScopeAsync("plugin-d", async () => api.onTopbarAction("act", vi.fn()));
		dispose();
		// 已自己摘掉，台账里不该再留条目
		expect(clearPluginRegistrations("plugin-d")).toBe(0);
		expect(clearPluginRegistrations("never-registered")).toBe(0);
	});
});
