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

	it("P1-4：removeProject 不误杀待交互（未决审批/待答问题）会话", async () => {
		const waiting = makeConv("c-waiting", "/proj/removed", false);
		waiting.pendingApprovals = new Map([["approval-1", { id: "approval-1" }]]);
		const { cs, convs, removeConversation, pushProjects } = makeSession({
			convs: [waiting, makeConv("c-idle", "/proj/removed", false), makeConv("c-other", "/proj/other", false)],
			activeId: "c-waiting",
			cwd: "/proj/other",
		});

		await cs.removeProject("/proj/removed");

		expect(removeConversation).toHaveBeenCalledWith("c-idle");
		expect(removeConversation).not.toHaveBeenCalledWith("c-waiting");
		expect(convs.has("c-waiting")).toBe(true);
		expect(pushProjects).toHaveBeenCalled();
	});

	it("P0-1 / P0-3：daemon 解绑、断连与宿主销毁同步清理 Room 附着", () => {
		const source = readFileSync(join(ROOT, "server/agent-service-daemon.ts"), "utf8");
		// closeSharedConversation 解绑时清 viewer（不再仅 registry.detach）
		expect(source).toContain("this.roomHub.detachViewer(viewerClientId)");
		expect(source).not.toContain("this.roomHub.registry.detach(viewerClientId)");
		// detach 与 releaseSharedClient 均补调 detachViewer
		expect(source.match(/this\.roomHubStore\?\.detachViewer\(clientId\)/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
	});

	it("P0-1 / P0-2：Room 共享内核不回落到旧只读 Room 且门控 viewSeq", () => {
		const source = readFileSync(join(ROOT, "server/domains/session-core/room-hub-core.ts"), "utf8");
		// stateConvId 未命中 Room 时不得回落 viewRoom（仅共享帧可回落）
		expect(source).not.toContain("this.registry.getRoom(stateConvId) ?? viewRoom");
		expect(source).toContain("belongsToViewerRoom");
	});

	it("P0-2 / P1-3：ws 分发不再提前记录 attach 类 viewSeq，set_room_mode 进入 broker 路由", () => {
		const source = readFileSync(join(ROOT, "server/boot/ws-hello-dispatch.ts"), "utf8");
		// BROKER_ROUTED_MSG_TYPES 必须包含 set_room_mode
		const brokerSet = /const BROKER_ROUTED_MSG_TYPES = new Set\(([\s\S]*?)\);/.exec(source)?.[1] ?? "";
		expect(brokerSet).toContain("set_room_mode");
		// recordViewSeq 仅限 switch_conversation / switch_session，不得提前处理 attach 类消息（先去注释防误匹配说明文字）
		const stripped = stripComments(source);
		const recordIdx = stripped.indexOf("service.recordViewSeq?.(");
		expect(recordIdx).toBeGreaterThan(0);
		const recordBlock = stripped.slice(Math.max(0, recordIdx - 300), recordIdx);
		expect(recordBlock).not.toContain("attach_conversation");
		expect(recordBlock).not.toContain("open_shared_conversation");
	});

	it("P1-2：universal-session 直接改写 activeConvId 已收口到 setActiveConvId", () => {
		const source = stripComments(readFileSync(join(ROOT, "server/universal/universal-session.ts"), "utf8"));
		const assigns = source.match(/this\.activeConvId\s*=(?!=)/g) ?? [];
		expect(assigns.length).toBe(1);
		expect(source).toContain("private setActiveConvId(id: string): void");
	});

	it("P1-2：Stage B2 新抽出的 universal-*.ts 禁止直接写 activeConvId", () => {
		const files = [
			"universal-model-controller.ts",
			"universal-interaction.ts",
			"universal-conv-ops.ts",
			"universal-history-ops.ts",
			"universal-settings-ops.ts",
			"universal-scm-commit.ts",
			"universal-subagent-helpers.ts",
			"universal-subagents.ts",
		];
		const offenders: string[] = [];
		for (const file of files) {
			const source = stripComments(readFileSync(join(ROOT, "server/universal", file), "utf8"));
			// 限定属性写入与解构写入，避免误伤 const activeConvId = ... 局部变量声明
			if (
				/(?:this|host|self)\.activeConvId\s*=(?!=)/.test(source) ||
				/\{[^}]*\bactiveConvId\b[^}]*\}\s*=/.test(source)
			) {
				offenders.push(file);
			}
		}
		expect(offenders).toEqual([]);
	});

	it("P2-5：multi-engine 的 open_shared_conversation 不再写死 pi", () => {
		const source = readFileSync(join(ROOT, "server/multi-engine.ts"), "utf8");
		expect(source).not.toContain('const targetEngine: EngineId = "pi"');
		expect(source).toContain("resolveAttachTargetEngine");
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
