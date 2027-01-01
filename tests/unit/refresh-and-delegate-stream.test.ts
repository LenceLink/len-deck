import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PiSessionCatalog } from "../../server/domains/session-catalog.js";
import { SessionListDiskIndex } from "../../server/session-list-index.js";
import { MultiEngineBroker } from "../../server/multi-engine.js";
import type { DispatchSession, EngineService } from "../../server/engine-service.js";
import type { ServerMessage } from "../../server/protocol.js";
import { UnifiedSessionIndex } from "../../server/unified-sessions.js";
import { fakeAgentService } from "../helpers/fake-session.js";

const prevSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
const dirs: string[] = [];

afterEach(() => {
	if (prevSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
	else process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionDir;
	while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("刷新失效与 pi-delegate 实时流观测修复", () => {
	it("PiSessionCatalog.list 在 force=true 时跳过 diskIndex 缓存重扫磁盘", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-catalog-force-"));
		dirs.push(dir);
		process.env.PI_CODING_AGENT_SESSION_DIR = dir;
		const sessionFile = join(dir, "2026-12-06T00-00-00-000Z_s1.jsonl");
		writeFileSync(
			sessionFile,
			[
				JSON.stringify({ type: "session", id: "s1", timestamp: "2026-12-06T00:00:00.000Z", cwd: dir }),
				JSON.stringify({
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2026-12-06T00:00:01.000Z",
					message: { role: "user", content: [{ type: "text", text: "fresh prompt" }] },
				}),
			].join("\n") + "\n",
			"utf-8",
		);

		const lookup = vi.fn(() => ({
			info: {
				path: sessionFile,
				id: "s1",
				cwd: dir,
				name: "stale-from-disk-index",
				created: "2026-12-06T00:00:00.000Z",
				modified: "2026-12-06T00:00:00.000Z",
				messageCount: 1,
				firstMessage: "stale-from-disk-index",
			},
			scan: undefined,
		}));
		const fakeDiskIndex = {
			ensureLoaded: vi.fn(async () => {}),
			lookup,
			previousScan: vi.fn(() => undefined),
			remember: vi.fn(),
			reconcile: vi.fn(),
		};
		vi.spyOn(SessionListDiskIndex, "open").mockReturnValue(fakeDiskIndex as any);
		const catalog = new PiSessionCatalog();

		// 非强制刷新会命中 diskIndex
		const cached = await catalog.loadInfos({ cwd: dir, dataDir: dir });
		expect(lookup).toHaveBeenCalledTimes(1);
		expect(cached.infos[0]?.firstMessage).toBe("stale-from-disk-index");

		// 强制刷新必须跳过 diskIndex，读取磁盘真实内容
		const forced = await catalog.loadInfos({ cwd: dir, dataDir: dir, force: true });
		expect(lookup).toHaveBeenCalledTimes(1);
		expect(forced.infos[0]?.firstMessage).toBe("fresh prompt");
	});

	it("listExternalRunning 在 piElsewhereEnabled=false 时放行在线 pi-delegate-* 且标 independent=false", () => {
		const svc = fakeAgentService() as any;
		svc.clients = new Map();
		svc.offlineSince = new Map();
		svc.isPiElsewhereEnabled = () => false;

		const makeClient = (opts: { sinks: number; streaming: boolean; convId: string; title: string }) => ({
			sinkCount: () => opts.sinks,
			takeoverBriefs: () => [],
			streamingSummariesAll: () => [
				{
					convId: opts.convId,
					title: opts.title,
					cwd: "/projects/pi-web-ui-update",
					isStreaming: opts.streaming,
					hasQuestion: false,
					activity: Date.now(),
				},
			],
		});

		svc.clients.set("viewer", { sinkCount: () => 1, takeoverBriefs: () => [], streamingSummariesAll: () => [] });
		svc.clients.set("other-browser", makeClient({ sinks: 1, streaming: true, convId: "c-browser", title: "other" }));
		svc.clients.set(
			"pi-delegate-online",
			makeClient({ sinks: 1, streaming: true, convId: "c-delegate", title: "delegate task" }),
		);
		svc.clients.set(
			"pi-delegate-offline",
			makeClient({ sinks: 0, streaming: false, convId: "c-offline", title: "offline delegate" }),
		);

		const rows = svc.listExternalRunning("viewer");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			owner: "pi-delegate-online",
			convId: "c-delegate",
			independent: false,
			isStreaming: true,
		});
	});

	it("MultiEngineBroker 在 list_sessions(force=true) 时刷新外部运行列表并推送合并对话", async () => {
		const sent: ServerMessage[] = [];
		const refreshSessions = vi.fn(async () => {});
		const refreshExternalRunning = vi.fn();
		const fakeCs = {
			cwd: "/tmp/proj",
			refreshSessions,
			refreshExternalRunning,
			flushSnapshot: vi.fn(),
			pushSettings: vi.fn(),
			models: { listModels: vi.fn(async () => {}) },
			pushProjects: vi.fn(),
			settings: { pushClaudePermission: vi.fn() },
		} as unknown as DispatchSession;

		const service = {
			attach: vi.fn(async () => fakeCs),
			detach: vi.fn(),
			get: vi.fn(() => fakeCs),
		} as unknown as EngineService;

		const broker = new MultiEngineBroker({
			clientId: "viewer-1",
			initialEngine: "pi",
			allEngines: ["pi"],
			ensureEngine: () => service,
			probeEngine: async () => ({ installed: true }),
			send: (m) => {
				sent.push(m);
			},
			sendShared: () => {},
			buildReady: (engine) => ({ type: "ready", engine, capabilities: {} }) as unknown as ServerMessage,
			onEngineChanged: () => {},
			sessionIndex: new UnifiedSessionIndex(),
		});

		await broker.attachInitial();
		sent.length = 0;
		await broker.routeMessage({ type: "list_sessions", path: "/tmp/proj", force: true });
		expect(refreshSessions).toHaveBeenCalledWith({ force: true });
		expect(refreshExternalRunning).toHaveBeenCalledTimes(1);
		expect(sent.some((m) => m.type === "conversations")).toBe(true);
	});

	it("只读共享会话放行全局列表查询并在导航消息到达时自动解除共享绑定", () => {
		const svc = fakeAgentService() as any;
		const closeMock = vi.fn();
		let bound = true;
		svc.sharedConversationTarget = () =>
			bound
				? {
						ownerClientId: "pi-delegate-1",
						owner: {},
						conversation: { id: "conv-1", cwd: "/tmp" },
						send: vi.fn(),
						readOnly: true,
						close: closeMock,
					}
				: undefined;
		svc.closeSharedConversation = vi.fn(() => {
			bound = false;
			closeMock();
		});

		// 全局只读查询（含 refresh_worktrees 及任意非共享会话操作）应返回 false 交回 viewer 自身，不报错也不关闭共享绑定
		const sendMock = vi.fn();
		svc.sharedConversationTarget = () =>
			bound
				? {
						ownerClientId: "pi-delegate-1",
						owner: {},
						conversation: { id: "conv-1", cwd: "/tmp" },
						send: sendMock,
						readOnly: true,
						close: closeMock,
					}
				: undefined;
		expect(svc.dispatchSharedConversationMessage("viewer-1", { type: "list_projects" })).toBe(false);
		expect(svc.dispatchSharedConversationMessage("viewer-1", { type: "refresh_worktrees" })).toBe(false);
		expect(svc.dispatchSharedConversationMessage("viewer-1", { type: "list_commands" })).toBe(false);
		expect(svc.dispatchSharedConversationMessage("viewer-1", { type: "mark_session_read" })).toBe(false);
		expect(svc.closeSharedConversation).not.toHaveBeenCalled();
		expect(sendMock).not.toHaveBeenCalled();

		// 对只读共享会话本身的写/控流操作仍必须拒绝并下发错误提示
		expect(svc.dispatchSharedConversationMessage("viewer-1", { type: "prompt", text: "hi" })).toBe(true);
		expect(svc.dispatchSharedConversationMessage("viewer-1", { type: "write_file", path: "a", text: "b" })).toBe(true);
		expect(svc.dispatchSharedConversationMessage("viewer-1", { type: "abort" })).toBe(true);
		expect(sendMock).toHaveBeenCalledTimes(3);

		// 切换到其他共享会话或切换引擎应先解除旧绑定并返回 false
		expect(
			svc.dispatchSharedConversationMessage("viewer-1", {
				type: "open_shared_conversation",
				owner: "pi-delegate-2",
				id: "conv-2",
			}),
		).toBe(false);
		expect(svc.closeSharedConversation).toHaveBeenCalledWith("viewer-1");
	});
});
