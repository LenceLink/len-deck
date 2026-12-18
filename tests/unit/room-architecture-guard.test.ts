import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { isPseudoClientId } from "../../server/client-id-utils.js";
import { fakeClientSession } from "../helpers/fake-session.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** 剥掉注释但保留字符串内容（避免把注释里的旧名字当成真实调用）。 */
function stripComments(src: string): string {
	let out = "";
	let i = 0;
	while (i < src.length) {
		const ch = src[i];
		const next = src[i + 1];
		if (ch === "/" && next === "/") {
			const end = src.indexOf("\n", i);
			i = end === -1 ? src.length : end;
			continue;
		}
		if (ch === "/" && next === "*") {
			const end = src.indexOf("*/", i + 2);
			i = end === -1 ? src.length : end + 2;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			const quote = ch;
			let k = i + 1;
			while (k < src.length) {
				if (src[k] === "\\") {
					k += 2;
					continue;
				}
				if (src[k] === quote) {
					k++;
					break;
				}
				k++;
			}
			out += src.slice(i, k);
			i = k;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

/** 递归收集目录下所有 .ts/.tsx 文件（跳过 node_modules 与构建产物）。 */
function collectSourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "dist") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...collectSourceFiles(full));
		else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
	}
	return out;
}

describe("room 架构守卫（阶段 2）", () => {
	it("server/shared-conversation-dispatch.ts 不再手写 SHARED_OWNER_WRITE_OPS / SHARED_READONLY_ALLOWED_OPS", () => {
		const source = readFileSync(join(ROOT, "server/shared-conversation-dispatch.ts"), "utf8");
		expect(source).not.toContain("SHARED_OWNER_WRITE_OPS");
		expect(source).not.toContain("SHARED_READONLY_ALLOWED_OPS");
		// 只读门禁必须单源消费 command-routing 的判定函数
		expect(source).toContain("isRoomWriteBlocked");
		expect(source).toContain("classifyRoomAccess");
	});

	it("前端组件与路由不再直接发送 open_shared_conversation", () => {
		const files = [
			...collectSourceFiles(join(ROOT, "web/src/components")),
			join(ROOT, "web/src/question-queue.ts"),
			join(ROOT, "web/src/mobile-runtime.ts"),
		];
		const offenders: string[] = [];
		for (const file of files) {
			const code = stripComments(readFileSync(file, "utf8"));
			if (code.includes("open_shared_conversation")) offenders.push(file.slice(ROOT.length));
		}
		expect(offenders).toEqual([]);
	});

	it("isPseudoClientId 识别 pi-delegate 伪客户端", () => {
		expect(isPseudoClientId("pi-delegate-abc")).toBe(true);
		expect(isPseudoClientId("plugin:x")).toBe(true);
		expect(isPseudoClientId("phone-1")).toBe(false);
	});

	it("removeProject 清理该项目非流式会话、切走激活会话，不强杀正在流式运行的会话", async () => {
		const { cs, convs, removeConversation, switchConversation, pushProjects, emitConversations, stateStore } =
			makeSession({
				convs: [
					makeConv("c-idle", "/proj/removed", false),
					makeConv("c-running", "/proj/removed", true),
					makeConv("c-other", "/proj/other", false),
				],
				activeId: "c-idle",
				cwd: "/proj/removed",
			});

		await cs.removeProject("/proj/removed");

		expect(stateStore.removeProject).toHaveBeenCalledWith("client-1", "/proj/removed");
		expect(removeConversation).toHaveBeenCalledWith("c-idle");
		expect(removeConversation).not.toHaveBeenCalledWith("c-running");
		expect(switchConversation).toHaveBeenCalledWith("c-other");
		expect(convs.has("c-running")).toBe(true);
		expect(cs.activeId).toBe("c-other");
		expect(emitConversations).toHaveBeenCalled();
		expect(pushProjects).toHaveBeenCalled();
	});

	it("removeProject 无其他会话时切到剩余项目目录并新建/切换", async () => {
		const { cs, removeConversation, setCwd, pushProjects, stateStore } = makeSession({
			convs: [makeConv("c-idle", "/proj/removed", false)],
			activeId: "c-idle",
			cwd: "/proj/removed",
		});
		stateStore.getRecentProjects.mockResolvedValue([{ path: "/proj/other", lastUsed: 2 }]);

		await cs.removeProject("/proj/removed");

		expect(removeConversation).toHaveBeenCalledWith("c-idle");
		expect(setCwd).toHaveBeenCalledWith("/proj/other", { forNewChat: true });
		expect(cs.cwd).toBe("/proj/other");
		expect(pushProjects).toHaveBeenCalled();
	});

	it("removeProject 激活会话正在流式运行时保留会话且不切走 cwd", async () => {
		const { cs, convs, removeConversation, switchConversation, setCwd, pushProjects } = makeSession({
			convs: [makeConv("c-running", "/proj/removed", true)],
			activeId: "c-running",
			cwd: "/proj/removed",
		});

		await cs.removeProject("/proj/removed");

		expect(removeConversation).not.toHaveBeenCalled();
		expect(switchConversation).not.toHaveBeenCalled();
		expect(setCwd).not.toHaveBeenCalled();
		expect(convs.has("c-running")).toBe(true);
		expect(cs.cwd).toBe("/proj/removed");
		expect(pushProjects).toHaveBeenCalled();
	});
});

function makeConv(id: string, cwd: string, isStreaming: boolean) {
	return {
		id,
		title: id,
		cwd,
		isSubagent: false,
		lastActiveAt: 1,
		session: { isStreaming, sessionFile: `/tmp/${id}.jsonl`, sessionId: `sid-${id}` },
	} as any;
}

/** 构造带 removeProject 所需最小桩的 ClientSession 假体（流式/切换只做内存记账）。 */
function makeSession(opts: { convs: any[]; activeId: string; cwd: string }) {
	const convs = new Map<string, any>(opts.convs.map((c) => [c.id, c]));
	const stateStore = {
		removeProject: vi.fn(),
		getRecentProjects: vi.fn(async () => [] as { path: string; lastUsed: number }[]),
	};
	const removeConversation = vi.fn((id: string) => {
		convs.delete(id);
	});
	const cs: any = fakeClientSession({
		clientId: "client-1",
		convs,
		activeId: opts.activeId,
		cwd: opts.cwd,
		sandboxes: { get: () => undefined, getByCwd: () => undefined },
		stateStore,
		removeConversation,
		switchConversation: vi.fn(async (id: string) => {
			cs.activeId = id;
			const target = convs.get(id);
			if (target) cs.cwd = target.cwd;
		}),
		setCwd: vi.fn(async (next: string) => {
			// 模拟真实 setCwd：在目标目录新建/切换会话并把 activeId 移过去（旧会话由 displaced 清理或后续循环清理）
			cs.cwd = next;
			const fresh = makeConv(`c-new-${next}`, next, false);
			convs.set(fresh.id, fresh);
			cs.activeId = fresh.id;
		}),
		pushProjects: vi.fn(async () => {}),
		emitConversations: vi.fn(),
		flushSnapshot: vi.fn(),
	});
	return {
		cs,
		convs,
		stateStore,
		removeConversation,
		switchConversation: cs.switchConversation,
		setCwd: cs.setCwd,
		pushProjects: cs.pushProjects,
		emitConversations: cs.emitConversations,
		flushSnapshot: cs.flushSnapshot,
	};
}
