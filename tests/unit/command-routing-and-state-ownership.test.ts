import { describe, expect, it } from "vitest";
import {
	CLIENT_COMMAND_ROUTING,
	CLIENT_ROOM_ACCESS,
	classifyClientCommand,
	classifyRoomAccess,
	isConcurrentHostCommand,
	isEngineLevelCommand,
	isHostLevelCommand,
	isRoomWriteBlocked,
} from "../../server/domains/command-routing.js";
import type { ClientMessage } from "../../server/protocol.js";
import {
	CHAT_STATE_OWNERSHIP,
	resetStateForConversationSwitch,
	resetStateForEngineSwitch,
} from "../../web/src/chat/state-ownership";
import { reducer, DEFAULT_GOAL } from "../../web/src/chat/chat-reducer";
import { createOptimisticQueueTracker } from "../../web/src/optimistic-queue";
import type { ChatState } from "../../web/src/chat/chat-state-types";
import type { SessionSummary, UiState } from "../../web/src/types";

function makeChatState(overrides: Partial<ChatState> = {}): ChatState {
	return {
		status: "open",
		ready: true,
		state: {
			cwd: "/proj/a",
			conversationId: "c1",
			messages: [],
			isStreaming: false,
			rev: 1,
		} as unknown as UiState,
		hostMetrics: null,
		latencyMs: null,
		liveOutputs: new Map([["t1", { toolName: "bash", text: "out" }]]),
		toolStatuses: new Map(),
		notices: [],
		engine: "pi",
		sessions: [],
		conversations: [],
		elsewhere: [],
		activeConversationId: "c1",
		projects: [],
		projectSessions: {},
		projectSessionsHasMore: {},
		files: null,
		fileContent: null,
		fileChanged: null,
		models: [{ id: "m1", name: "M1", provider: "p" } as any],
		modelsLoading: true,
		modelsConfig: [],
		providers: [],
		providerKeys: {},
		defaultModel: "m1",
		providerOAuthFlows: [],
		providerOAuthResults: {},
		installResult: null,
		pathCompletions: [],
		update: null,
		updatesAll: null,
		checkingUpdatesAll: false,
		updatesSdk: null,
		widgets: [],
		statuses: [],
		dialog: { id: 1, kind: "confirm", title: "x", args: [] },
		tuiOverlay: null,
		approval: null,
		approvals: [],
		globalQuestions: [],
		globalApprovals: [],
		question: { id: "q1", questions: [] } as any,
		questionQueue: [{ id: "q2" } as any],
		remoteQuestion: null,
		commands: [],
		commandsPath: "",
		slashCommands: [{ name: "/test", description: "" } as any],
		terminals: [],
		terminalActiveId: null,
		goal: DEFAULT_GOAL,
		settings: null,
		bgServers: [],
		projectScripts: null,
		schedulerTasks: [],
		pluginPanelGroups: [],
		fetchModelsResult: null,
		testModelConnectionResult: null,
		enrichModelsResult: null,
		enrichModelsProgress: null,
		refreshProviderResult: null,
		refreshBuiltinResult: null,
		appendBuiltinResult: null,
		cloneProviderResult: null,
		scmData: null,
		fileSearch: null,
		sessionSearch: null,
		plugins: [],
		pluginsEpoch: 0,
		extensionInventory: null,
		pluginUpdates: null,
		checkingPluginUpdates: false,
		pluginCatalog: [],
		pluginCatalogEpoch: 0,
		pluginJobs: {},
		catalogSync: null,
		presetExport: null,
		presetImport: null,
		presetCatalog: null,
		presetShare: null,
		installInspect: null,
		pluginGrants: [],
		pluginPermissions: [],
		pathRequests: [],
		permRequests: [],
		dsh: { patches: null, market: null, presets: null, permission: null },
		dshPatches: { patchDir: "/p", files: [] },
		dshMarket: null,
		dshPresets: null,
		dshPermission: null,
		claudePermission: { modes: ["default"], current: "default" },
		scmDirty: 0,
		extensionInventoryDirty: 0,
		protocolMismatch: false,
		mcpOAuthResult: null,
		mcpMarketResult: null,
		skillMarketResult: null,
		skillContentResult: null,
		engineRules: null,
		engineRuleContent: null,
		transition: null,
		sandboxDiff: null,
		optimisticQueue: createOptimisticQueueTracker(),
		...overrides,
	};
}

describe("4.3c command routing & state ownership", () => {
	it("明确区分宿主级命令与引擎级命令", () => {
		expect(Object.keys(CLIENT_COMMAND_ROUTING).length).toBeGreaterThan(200);
		expect(isHostLevelCommand("list_sessions")).toBe(true);
		expect(isHostLevelCommand("terminal_create")).toBe(true);
		expect(isHostLevelCommand("schedule_save")).toBe(true);
		expect(isHostLevelCommand("save_approval_rule")).toBe(true);
		expect(isConcurrentHostCommand("list_sessions")).toBe(true);
		expect(isConcurrentHostCommand("search_sessions")).toBe(true);
		expect(isConcurrentHostCommand("prompt")).toBe(false);

		expect(isEngineLevelCommand("prompt")).toBe(true);
		expect(isEngineLevelCommand("abort")).toBe(true);
		expect(isEngineLevelCommand("set_model")).toBe(true);
		expect(isEngineLevelCommand("fork_session")).toBe(true);
		expect(classifyClientCommand("claude_permission_mode")).toBe("engine");
	});

	it("前端三层状态归属表在切引擎时统一收口 Engine/Conversation 瞬态字段并保留 Host 级字段", () => {
		expect(CHAT_STATE_OWNERSHIP.projects).toBe("host");
		expect(CHAT_STATE_OWNERSHIP.models).toBe("engine");
		expect(CHAT_STATE_OWNERSHIP.questionQueue).toBe("conversation");

		const prev = makeChatState({ projects: [{ path: "/proj/a", lastUsed: 1 }] });
		const next = reducer(prev, { type: "ready", engine: "claude-code", serverVersion: "1.0" } as any);
		expect(next.projects).toEqual([{ path: "/proj/a", lastUsed: 1 }]);
		expect(next.models).toEqual([]);
		expect(next.modelsLoading).toBe(false);
		expect(next.defaultModel).toBeNull();
		expect(next.slashCommands).toEqual([]);
		expect(next.dsh).toBeNull();
		expect(next.claudePermission).toBeNull();
		expect(next.question).toBeNull();
		expect(next.questionQueue).toBeNull();
		expect(next.dialog).toBeNull();
		expect(next.liveOutputs.size).toBe(0);

		const sameEnginePatch = resetStateForEngineSwitch(makeChatState({ engine: "claude-code" }), "claude-code");
		expect(sameEnginePatch).toEqual({ questionQueue: null });

		const convPatch = resetStateForConversationSwitch();
		expect(convPatch.question).toBeNull();
		expect(convPatch.sandboxDiff).toBeNull();

		// 验证 snapshot 切会话时自动收口 conversation 级瞬态字段且保留 host/engine 级字段
		const prevConv = makeChatState({
			projects: [{ path: "/proj/a", lastUsed: 1 }],
			sandboxDiff: { path: "a.ts" } as any,
			tuiOverlay: { title: "overlay" } as any,
		});
		const switched = reducer(prevConv, {
			type: "snapshot",
			state: { cwd: "/proj/a", conversationId: "c2", messages: [], isStreaming: false, rev: 1 } as any,
		});
		expect(switched.projects).toEqual([{ path: "/proj/a", lastUsed: 1 }]);
		expect(switched.models).toHaveLength(1);
		expect(switched.question).toBeNull();
		expect(switched.questionQueue).toBeNull();
		expect(switched.sandboxDiff).toBeNull();
		expect(switched.tuiOverlay).toBeNull();
	});

	it("CLIENT_ROOM_ACCESS 编译期完备表覆盖全部 CLIENT_COMMAND_ROUTING key 且每项策略合法", () => {
		expect(Object.keys(CLIENT_ROOM_ACCESS).sort()).toEqual(Object.keys(CLIENT_COMMAND_ROUTING).sort());
		const valid = new Set(["global", "attach", "read", "write"]);
		for (const policy of Object.values(CLIENT_ROOM_ACCESS)) {
			expect(valid.has(policy)).toBe(true);
		}
		expect(classifyRoomAccess("prompt")).toBe("write");
		expect(classifyRoomAccess("set_room_mode")).toBe("attach");
		expect(classifyRoomAccess("attach_conversation")).toBe("attach");
		expect(classifyRoomAccess("get_state")).toBe("read");
		expect(classifyRoomAccess("list_projects")).toBe("global");
		expect(CLIENT_COMMAND_ROUTING.attach_conversation).toBe("engine");
		expect(CLIENT_COMMAND_ROUTING.set_room_mode).toBe("engine");
	});

	it("共享分发不再手写白名单：关键写操作在 CLIENT_ROOM_ACCESS 单源里均为 write，scm_commit 保持 read 兼容", () => {
		// 原 SHARED_OWNER_WRITE_OPS 覆盖的关键写/控流操作必须仍为 write（防旧只读观战行为回退）
		const keyWriteOps: ClientMessage["type"][] = [
			"run_command",
			"file_open_default",
			"make_dir",
			"set_workspace_roots",
			"extensions_reload",
			"save_commands",
			"open_path",
			"write_file",
			"upload_file",
			"file_create",
			"file_rename",
			"file_delete",
			"file_copy",
			"file_reveal",
			"scm_commitmsg",
			"terminal_create",
			"terminal_attach",
			"terminal_input",
			"terminal_resize",
			"terminal_kill",
			"rename_terminal",
			"terminal_cli_control",
			"set_goal",
			"clear_goal",
			"apply_preset",
			"persist_conversation",
			"dismiss_conversation",
			"rename_conversation",
			"pin_conversation",
			"prompt",
			"abort",
			"set_model",
			"set_thinking",
			"abort_bash",
			"fork_session",
			"rollback_session",
			"edit_message",
			"retry_last",
			"queue_remove",
			"queue_send_now",
		];
		for (const op of keyWriteOps) {
			expect(CLIENT_ROOM_ACCESS[op], `CLIENT_ROOM_ACCESS.${op}`).toBe("write");
		}
		// scm_commit 仍是 read（旧只读共享视图放行它，保持兼容）
		expect(CLIENT_ROOM_ACCESS.scm_commit).toBe("read");
		// 只读可转发的查询与交互应答保持 read
		for (const op of [
			"get_state",
			"list_files",
			"read_file",
			"search_files",
			"complete_path",
			"scm_status",
			"scm_history",
			"scm_filediff",
			"get_compacted_messages",
			"question_answer",
			"tool_approval_response",
		] as const) {
			expect(CLIENT_ROOM_ACCESS[op], `CLIENT_ROOM_ACCESS.${op}`).toBe("read");
		}
	});

	it("isRoomWriteBlocked：ro 拦截写操作、放行 ownerKind=client 终端/attach 类/读与全局，rw 全部放行", () => {
		const prompt = { type: "prompt", text: "hi" } as ClientMessage;
		const writeFile = { type: "write_file", path: "a.txt", text: "x" } as ClientMessage;
		const agentTerminalInput = {
			type: "terminal_input",
			terminalId: "t1",
			data: "ls",
			ownerKind: "conversation",
		} as ClientMessage;
		const clientTerminalInput = {
			type: "terminal_input",
			terminalId: "t1",
			data: "ls",
			ownerKind: "client",
		} as ClientMessage;
		const clientTerminalResize = {
			type: "terminal_resize",
			terminalId: "t1",
			cols: 40,
			rows: 20,
			ownerKind: "client",
		} as ClientMessage;
		const setRoomMode = { type: "set_room_mode", roomId: "conv_x", mode: "rw" } as ClientMessage;
		const attach = {
			type: "attach_conversation",
			conversationId: "conv_x",
			mode: "rw",
			viewSeq: 2,
		} as ClientMessage;
		const getState = { type: "get_state" } as ClientMessage;
		const readFile = { type: "read_file", path: "a.txt" } as ClientMessage;
		const listProjects = { type: "list_projects" } as ClientMessage;

		// ro：写操作被拦截
		expect(isRoomWriteBlocked(prompt, "ro")).toBe(true);
		expect(isRoomWriteBlocked(writeFile, "ro")).toBe(true);
		expect(isRoomWriteBlocked(agentTerminalInput, "ro")).toBe(true);
		// ro：用户自建终端（ownerKind=client）归 ClientView，永不被 Room 只读拦截
		expect(isRoomWriteBlocked(clientTerminalInput, "ro")).toBe(false);
		expect(isRoomWriteBlocked(clientTerminalResize, "ro")).toBe(false);
		// ro：attach 类（含 set_room_mode，防死锁）与读/全局操作放行
		expect(isRoomWriteBlocked(setRoomMode, "ro")).toBe(false);
		expect(isRoomWriteBlocked(attach, "ro")).toBe(false);
		expect(isRoomWriteBlocked(getState, "ro")).toBe(false);
		expect(isRoomWriteBlocked(readFile, "ro")).toBe(false);
		expect(isRoomWriteBlocked(listProjects, "ro")).toBe(false);

		// rw：全部放行
		for (const msg of [
			prompt,
			writeFile,
			agentTerminalInput,
			clientTerminalInput,
			clientTerminalResize,
			setRoomMode,
			attach,
			getState,
			readFile,
			listProjects,
		]) {
			expect(isRoomWriteBlocked(msg, "rw"), `${msg.type} in rw`).toBe(false);
		}
	});

	it("4.3b 前端 sessions 与 projectSessions 单源同步：切项目 snapshot 优先复用 projectSessions", () => {
		const sB: SessionSummary = {
			path: "/s/b.jsonl",
			sessionId: "sb",
			cwd: "/proj/b",
			modified: 1_700_000_001_000,
			messageCount: 1,
			firstMessage: "hello b",
		};
		const prev = makeChatState({
			projectSessions: { "/proj/b": [sB] },
		});
		const next = reducer(prev, {
			type: "snapshot",
			state: { cwd: "/proj/b", conversationId: "c2", messages: [], isStreaming: false, rev: 1 } as any,
		});
		expect(next.sessions).toEqual([sB]);
		expect(next.projectSessions?.["/proj/b"]).toEqual([sB]);
	});
});
