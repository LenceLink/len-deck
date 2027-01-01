import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ClientSession } from "../../server/agent-service";
import { DshClientSession } from "../../server/dsh/dsh-agent-service";
import type {
	CollaborationSession,
	CoreEngineService,
	CoreSession,
	DispatchSession,
	EngineService,
	FileSession,
	GoalPlanSession,
	ModelProviderSession,
	PluginEngineService,
	SandboxSession,
	SettingsPluginSession,
	SharedConversationEngine,
	TerminalSession,
} from "../../server/engine-service";
import { UniversalSession } from "../../server/universal/universal-session";

/** 编译期断言：确保组合后的契约覆盖全部能力切片。 */
type AssertTrue<T extends true> = T;
type DispatchSessionSliceSet = CoreSession &
	FileSession &
	ModelProviderSession &
	SandboxSession &
	TerminalSession &
	SettingsPluginSession &
	GoalPlanSession &
	CollaborationSession;
type _DispatchSessionCoversAllSlices = AssertTrue<DispatchSession extends DispatchSessionSliceSet ? true : false>;
type EngineServiceSliceSet = CoreEngineService & SharedConversationEngine & PluginEngineService;
type _EngineServiceCoversAllSlices = AssertTrue<EngineService extends EngineServiceSliceSet ? true : false>;

describe("引擎接口一致性门禁 (DispatchSession Interface Conformance)", () => {
	const CORE_PLATFORM_METHODS = [
		"setModel",
		"setDefaultModel",
		"clearDefaultModel",
		"setThinking",

		"saveDraft",
		"newChat",
		"switchSession",
		"switchConversation",
		"deleteSession",
		"renameSession",
		"renameConversation",
		"pinSession",
		"setConversationPinned",
		"searchSessions",
		"refreshSessions",

		"getToolInfo",
		"getToolPrompt",
		"getCompactedMessages",

		"setCwd",
		"setWorkspaceRoots",

		"flushSnapshot",
		"pushSettings",
	] as const;

	it("Pi 引擎 (ClientSession) 完整实现核心平台契约", () => {
		const proto = ClientSession.prototype as unknown as Record<string, unknown>;
		for (const method of CORE_PLATFORM_METHODS) {
			expect(typeof proto[method], `ClientSession 必须实现 ${method}`).toBe("function");
		}
	});

	it("DSH 引擎 (DshClientSession) 完整实现核心平台契约", () => {
		const proto = DshClientSession.prototype as unknown as Record<string, unknown>;
		for (const method of CORE_PLATFORM_METHODS) {
			expect(typeof proto[method], `DshClientSession 必须实现 ${method}`).toBe("function");
		}
	});

	it("Universal / Claude 引擎 (UniversalSession) 完整实现核心平台契约", () => {
		const proto = UniversalSession.prototype as unknown as Record<string, unknown>;
		for (const method of CORE_PLATFORM_METHODS) {
			expect(typeof proto[method], `UniversalSession 必须实现 ${method}`).toBe("function");
		}
	});

	it("沙盒全套生命周期与工作树能力在三大引擎上通过 sandbox 端口统一暴露", () => {
		const sandboxMethods = ["create", "reset", "persist", "promote", "diff", "applyToSource", "destroy"] as const;
		for (const [name, proto] of [
			["ClientSession", ClientSession.prototype],
			["DshClientSession", DshClientSession.prototype],
			["UniversalSession", UniversalSession.prototype],
		] as const) {
			const desc = Object.getOwnPropertyDescriptor(proto, "sandbox");
			expect(typeof desc?.get, `${name} 必须提供 sandbox 端口 getter`).toBe("function");
			const instance = Object.create(proto) as { sandbox: Record<string, unknown> };
			const port = instance.sandbox;
			for (const m of sandboxMethods) {
				expect(typeof port[m], `${name}.sandbox 必须实现 ${m}`).toBe("function");
			}
			if (name !== "DshClientSession") {
				expect(typeof port.refreshWorktreeInfo, `${name}.sandbox 必须实现 refreshWorktreeInfo`).toBe("function");
				expect(typeof port.switchWorktree, `${name}.sandbox 必须实现 switchWorktree`).toBe("function");
				expect(typeof port.removeWorktree, `${name}.sandbox 必须实现 removeWorktree`).toBe("function");
			}
		}
	});

	it("模型与供应商能力在三大引擎上通过 models 端口统一暴露（DF-A7）", () => {
		const modelPortMethods = [
			"listModels",
			"setModel",
			"setDefaultModel",
			"clearDefaultModel",
			"setThinking",
			"installPiAgent",
			"setProviderApiKey",
			"clearProviderApiKey",
			"startProviderOAuth",
			"replyProviderOAuth",
			"cancelProviderOAuth",
			"listProviderOAuthFlows",
			"logoutProviderOAuth",
			"listModelsConfig",
			"reloadModelsConfig",
			"saveModelConfig",
			"setModelProviderEnabled",
			"deleteModelConfig",
			"listProviders",
			"listProviderKeys",
			"addProviderKey",
			"activateProviderKey",
			"removeProviderKey",
			"fetchModelsList",
			"testModelConnection",
			"refreshProviderModels",
			"refreshBuiltinModels",
			"appendBuiltinModel",
			"cloneProvider",
			"enrichModels",
			"abortEnrichModels",
		] as const;
		for (const [name, proto] of [
			["ClientSession", ClientSession.prototype],
			["DshClientSession", DshClientSession.prototype],
			["UniversalSession", UniversalSession.prototype],
		] as const) {
			const desc = Object.getOwnPropertyDescriptor(proto, "models");
			expect(typeof desc?.get, `${name} 必须提供 models 端口 getter`).toBe("function");
			const instance = Object.create(proto) as { models: Record<string, unknown> };
			const port = instance.models;
			for (const m of modelPortMethods) {
				expect(typeof port[m], `${name}.models 必须实现 ${m}`).toBe("function");
			}
		}
	});

	it("目标、计划与审批能力在三大引擎上通过 goals 端口按真实能力暴露（零空壳）", () => {
		const pi = Object.create(ClientSession.prototype) as { goals: Record<string, unknown> };
		for (const m of [
			"setGoal",
			"clearGoal",
			"startGoalWizard",
			"setGoalPrefs",
			"updatePlan",
			"updatePlanStep",
			"deletePlanStep",
			"addPlanStep",
			"planCleanHandoff",
			"setPlanMode",
			"setDelegateMode",
			"resolveToolApproval",
			"setApprovalPolicy",
		]) {
			expect(typeof pi.goals[m], `ClientSession.goals 必须实现 ${m}`).toBe("function");
		}
		const dsh = Object.create(DshClientSession.prototype) as { goals: Record<string, unknown> };
		for (const m of ["setGoal", "clearGoal", "startGoalWizard", "setGoalPrefs", "setDelegateMode"]) {
			expect(typeof dsh.goals[m], `DshClientSession.goals 必须实现 ${m}`).toBe("function");
		}
		const uni = Object.create(UniversalSession.prototype) as { goals: Record<string, unknown> };
		for (const m of ["resolveToolApproval", "updatePlan", "updatePlanStep"]) {
			expect(typeof uni.goals[m], `UniversalSession.goals 必须实现 ${m}`).toBe("function");
		}
		// Universal 不支持目标模式：绝不挂空壳方法
		expect(uni.goals.setGoal).toBeUndefined();
		expect(uni.goals.clearGoal).toBeUndefined();
	});

	it("会话回滚与分叉在 UniversalSession 上具备统一实现", () => {
		const proto = UniversalSession.prototype as unknown as Record<string, unknown>;
		expect(typeof proto.forkSession, "UniversalSession 必须实现 forkSession").toBe("function");
		expect(typeof proto.rollbackSession, "UniversalSession 必须实现 rollbackSession").toBe("function");
	});

	it("DSH 与 Universal 引擎均提供定制的会话展示名解析回调 (resolveSessionDisplayName)", () => {
		const dshProto = DshClientSession.prototype as any;
		expect(typeof dshProto.resolveSessionDisplayName, "DSH 必须提供 resolveSessionDisplayName 回调").toBe("function");

		const dshMockSession = {
			defaultTitle: () => "新对话",
		};
		const dshName1 = dshProto.resolveSessionDisplayName.call(
			dshMockSession,
			"chat-1",
			"Dockerfile 解析",
			"@Dockerfile 这是啥",
		);
		expect(dshName1).toBe("Dockerfile 解析");

		const dshName2 = dshProto.resolveSessionDisplayName.call(dshMockSession, "chat-2", undefined, "@Dockerfile 这是啥");
		expect(dshName2).toBe("@Dockerfile 这是啥");

		const dshName3 = dshProto.resolveSessionDisplayName.call(dshMockSession, "chat-3", undefined, undefined);
		expect(dshName3).toBe("新对话");

		const universalProto = UniversalSession.prototype as any;
		expect(typeof universalProto.resolveSessionDisplayName, "Universal 必须提供 resolveSessionDisplayName 回调").toBe(
			"function",
		);

		const uniMockSession = { lang: "zh" };
		const uniName1 = universalProto.resolveSessionDisplayName.call(
			uniMockSession,
			{ title: "自定义标题" },
			"首条消息内容",
		);
		expect(uniName1).toBe("自定义标题");

		const uniName2 = universalProto.resolveSessionDisplayName.call(
			uniMockSession,
			{ title: "新对话" },
			"首条长文本内容这是一段非常长的主题描述超过三十个字符的内容测试超长文本",
		);
		expect(uniName2).toBe("首条长文本内容这是一段非常长的主题描述超过三十个字符的内容测…");
	});

	it("DSH 引擎重命名回调能同步内存标题、持久化至 stateStore 并触发刷新", async () => {
		const dshProto = DshClientSession.prototype as any;
		let savedCwd = "";
		let savedKey = "";
		let savedTitle = "";
		const conv = {
			id: "c-rename-1",
			sessionId: "web-test-sid-1",
			sessionFile: "C:/fake/path/session.jsonl",
			title: "旧标题",
		};
		const mockSession = {
			cwd: "E:/my-project",
			convs: new Map([["c-rename-1", conv]]),
			stateStore: {
				saveSessionTitle: vi.fn((cwd, key, title) => {
					savedCwd = cwd;
					savedKey = key;
					savedTitle = title;
				}),
				getSessionTitle: vi.fn((cwd, key) => (key === savedKey ? savedTitle : undefined)),
			},
			emitConversations: vi.fn(),
			flushSnapshot: vi.fn(),
			pushSessions: vi.fn(async () => {}),
		};

		await dshProto.renameConversation.call(mockSession, "c-rename-1", "新的项目分析标题");

		expect(conv.title).toBe("新的项目分析标题");
		expect(mockSession.stateStore.saveSessionTitle).toHaveBeenCalled();
		expect(savedTitle).toBe("新的项目分析标题");
		expect(savedCwd).toBe("E:/my-project");
		expect(mockSession.emitConversations).toHaveBeenCalled();
		expect(mockSession.flushSnapshot).toHaveBeenCalled();
		expect(mockSession.pushSessions).toHaveBeenCalled();
	});

	it("Universal 引擎接入 MarkerService 并支持模型 [[conv:rename:...]] 内联重命名生效", async () => {
		const uniProto = UniversalSession.prototype as any;
		let savedStoreTitle = "";
		const conv = {
			id: "uconv-test-1",
			title: "未命名对话",
			messages: [],
			isEphemeral: false,
			updatedAt: 0,
		};
		const mockSession = {
			cwd: "E:/test-cwd",
			activeConvId: "uconv-test-1",
			conversations: new Map([["uconv-test-1", conv]]),
			store: {
				saveConversation: vi.fn((_cwd, c) => {
					savedStoreTitle = c.title;
				}),
			},
			stateStore: {
				saveSessionTitle: vi.fn(),
			},
			flushSnapshot: vi.fn(),
			refreshSessions: vi.fn(),
		};

		await uniProto.renameConversation.call(mockSession, "uconv-test-1", "通过Marker重命名的标题");

		expect(conv.title).toBe("通过Marker重命名的标题");
		expect(savedStoreTitle).toBe("通过Marker重命名的标题");
		expect(mockSession.flushSnapshot).toHaveBeenCalled();
		expect(mockSession.refreshSessions).toHaveBeenCalled();
	});

	it("Universal 引擎完整实现高级扩展能力契约（命令、预设、技能与 SCM）", () => {
		const uniProto = UniversalSession.prototype as unknown as Record<string, unknown>;
		const UNIVERSAL_FLAT_METHODS = ["pushSlashCommands"];
		const UNIVERSAL_SETTINGS_METHODS = [
			"installSkill",
			"uninstallSkill",
			"fetchSkillMarket",
			"fetchSkillContent",
			"fetchMcpMarket",

			"savePreset",
			"applyPreset",
			"deletePreset",
			"exportPreset",
			"importPreset",
			"importPresetFromUrl",
			"pushPresetCatalog",
			"sharePreset",

			"saveSubagentTemplate",
			"deleteSubagentTemplate",
		];

		for (const m of UNIVERSAL_FLAT_METHODS) {
			expect(typeof uniProto[m], `UniversalSession 必须实现顶层方法 ${m}`).toBe("function");
		}

		// 设置/预设/技能能力收口到 settings 端口（DF-A8），不再是会话原型顶层方法。
		const uniSettings = (Object.create(UniversalSession.prototype) as { settings: Record<string, unknown> }).settings;
		for (const m of UNIVERSAL_SETTINGS_METHODS) {
			expect(typeof uniSettings[m], `UniversalSession.settings 必须实现方法 ${m}`).toBe("function");
			expect(
				Object.getOwnPropertyDescriptor(uniProto, m),
				`UniversalSession 原型不应残留扁平方法 ${m}`,
			).toBeUndefined();
		}

		// SCM 提交信息生成改由 files 端口暴露（DF-A6），不再是会话原型顶层方法。
		const uniFiles = (Object.create(UniversalSession.prototype) as { files: Record<string, unknown> }).files;
		expect(typeof uniFiles.scmGenCommitMessage, "UniversalSession.files 必须暴露 scmGenCommitMessage").toBe("function");
	});
});

const ENGINE_SERVICE_SOURCE = readFileSync(
	fileURLToPath(new URL("../../server/engine-service.ts", import.meta.url)),
	"utf8",
);

/** 解析文件内所有导出的接口名（含从纯类型切片文件 re-export 的名字）。 */
function exportedInterfaceNames(source: string): Set<string> {
	const names = new Set<string>();
	for (const match of source.matchAll(/export interface\s+(\w+)/g)) names.add(match[1]);
	for (const match of source.matchAll(/export type\s*\{([\s\S]*?)\}\s*from\s*"[^"]+"/g)) {
		for (const part of match[1].split(",")) {
			const name = part
				.trim()
				.split(/\s+as\s+/)[0]
				.trim();
			if (name) names.add(name);
		}
	}
	return names;
}

/** 解析指定接口 extends 子句里的接口名列表。 */
function extendedInterfaceNames(source: string, interfaceName: string): string[] {
	const match = source.match(new RegExp(`export interface ${interfaceName}\\s+extends\\s+([\\s\\S]*?)\\{`));
	if (!match) return [];
	return match[1]
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean);
}

describe("引擎接口能力切片分组 (Engine Interface Slices)", () => {
	const DISPATCH_SESSION_SLICES = [
		"CoreSession",
		"FileSession",
		"ModelProviderSession",
		"SandboxSession",
		"TerminalSession",
		"SettingsPluginSession",
		"GoalPlanSession",
		"CollaborationSession",
	] as const;
	const ENGINE_SERVICE_SLICES = ["CoreEngineService", "SharedConversationEngine", "PluginEngineService"] as const;

	it("DispatchSession 由全部会话能力切片继承，切片均从 engine-service.ts 导出", () => {
		const exported = exportedInterfaceNames(ENGINE_SERVICE_SOURCE);
		const extended = extendedInterfaceNames(ENGINE_SERVICE_SOURCE, "DispatchSession");
		for (const slice of DISPATCH_SESSION_SLICES) {
			expect(exported.has(slice), `${slice} 必须由 server/engine-service.ts 导出`).toBe(true);
			expect(extended, `DispatchSession 必须继承 ${slice}`).toContain(slice);
		}
		expect([...extended].sort(), "DispatchSession 不应遗漏或新增未登记的能力切片").toEqual(
			[...DISPATCH_SESSION_SLICES].sort(),
		);
		expect(exported.has("ModelProviderPort"), "ModelProviderPort 必须由 server/engine-service.ts re-export").toBe(true);
		expect(exported.has("SettingsPluginPort"), "SettingsPluginPort 必须由 server/engine-service.ts re-export").toBe(
			true,
		);
		expect(exported.has("InteractionPort"), "InteractionPort 必须由 server/engine-service.ts re-export").toBe(true);
	});

	it("EngineService 由全部引擎能力切片继承，切片均从 engine-service.ts 导出", () => {
		const exported = exportedInterfaceNames(ENGINE_SERVICE_SOURCE);
		const extended = extendedInterfaceNames(ENGINE_SERVICE_SOURCE, "EngineService");
		for (const slice of ENGINE_SERVICE_SLICES) {
			expect(exported.has(slice), `${slice} 必须由 server/engine-service.ts 导出`).toBe(true);
			expect(extended, `EngineService 必须继承 ${slice}`).toContain(slice);
		}
		expect([...extended].sort(), "EngineService 不应遗漏或新增未登记的能力切片").toEqual(
			[...ENGINE_SERVICE_SLICES].sort(),
		);
	});
});
