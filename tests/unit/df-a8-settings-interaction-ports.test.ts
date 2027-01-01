/**
 * DF-A8 · SettingsPluginSession / CollaborationSession 端口化守卫。
 *
 * 覆盖：
 * 1. 三引擎 `settings` / `interaction` 端口 getter 与 WeakMap 惰性缓存一致性；
 * 2. 三引擎端口能力矩阵（支持的方法必须挂载，不支持的不挂空壳）；
 * 3. 三引擎原型及源码零残留旧扁平双轨方法；
 * 4. dispatch-settings / dispatch-interactive 对端口的派发正确性。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ClientSession } from "../../server/agent-service.js";
import type { DispatchSession } from "../../server/engine-service.js";
import { DshClientSession } from "../../server/dsh/dsh-agent-service.js";
import { handleInteractiveResponseMessage } from "../../server/routes/dispatch/dispatch-interactive.js";
import { handlePresetAndDshMessage, handleSettingsMessage } from "../../server/routes/dispatch/dispatch-settings.js";
import { UniversalSession } from "../../server/universal/universal-session.js";

/** 原 SettingsPluginSession 中收口到 SettingsPluginPort 的 46 个方法。 */
const SETTINGS_PORT_METHODS = [
	"refreshSettings",
	"setSettings",
	"reloadExtensions",
	"listDshPatches",
	"rescanDshPatches",
	"installDshPatch",
	"toggleDshPatch",
	"deleteDshPatch",
	"fetchDshMarket",
	"refreshAgentPresets",
	"refreshPermission",
	"refreshPermissionOptions",
	"pushClaudePermission",
	"selectAgentPreset",
	"setDefaultAgentPreset",
	"setPermissionPreset",
	"setDefaultPermissionPreset",
	"setClaudePermissionMode",
	"savePreset",
	"applyPreset",
	"deletePreset",
	"saveMcpServer",
	"deleteMcpServer",
	"toggleMcpServer",
	"reloadMcp",
	"handleMcpOAuth",
	"installSkill",
	"uninstallSkill",
	"fetchMcpMarket",
	"fetchSkillMarket",
	"fetchSkillContent",
	"listEngineRules",
	"readEngineRule",
	"saveEngineRule",
	"deleteEngineRule",
	"exportPreset",
	"importPreset",
	"importPresetFromUrl",
	"pushPresetCatalog",
	"sharePreset",
	"saveSubagentTemplate",
	"saveApprovalRule",
	"saveApprovalRules",
	"deleteApprovalRule",
	"resetBuiltinApprovalRule",
	"deleteSubagentTemplate",
] as const;

/** 原 CollaborationSession 中收口到 InteractionPort 的 8 个 UI 交互回调。 */
const INTERACTION_PORT_METHODS = [
	"resolveDialog",
	"handleTuiOverlayInput",
	"handleTuiOverlayResize",
	"handleTuiOverlayCancel",
	"answerQuestion",
	"resolveQuestion",
	"resolvePageCall",
	"resolvePhoneCall",
] as const;

const COMMON_SETTINGS_METHODS = [
	"refreshSettings",
	"setSettings",
	"reloadExtensions",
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
] as const;

const PI_AND_DSH_SETTINGS_METHODS = [
	"refreshAgentPresets",
	"selectAgentPreset",
	"setDefaultAgentPreset",
	"setPermissionPreset",
	"setDefaultPermissionPreset",
] as const;

const PI_ONLY_SETTINGS_METHODS = [
	"refreshPermission",
	"saveMcpServer",
	"deleteMcpServer",
	"toggleMcpServer",
	"reloadMcp",
	"handleMcpOAuth",
	"installSkill",
	"uninstallSkill",
	"fetchMcpMarket",
	"fetchSkillMarket",
	"fetchSkillContent",
	"listEngineRules",
	"readEngineRule",
	"saveEngineRule",
	"deleteEngineRule",
	"saveApprovalRule",
	"saveApprovalRules",
	"deleteApprovalRule",
	"resetBuiltinApprovalRule",
] as const;

const DSH_ONLY_SETTINGS_METHODS = [
	"listDshPatches",
	"rescanDshPatches",
	"installDshPatch",
	"toggleDshPatch",
	"deleteDshPatch",
	"fetchDshMarket",
	"refreshPermissionOptions",
] as const;

const UNIVERSAL_ONLY_SETTINGS_METHODS = ["pushClaudePermission", "setClaudePermissionMode"] as const;

function assertMethods(port: Record<string, unknown>, methods: readonly string[], label: string) {
	for (const method of methods) {
		expect(typeof port[method], `${label} 必须实现 ${method}`).toBe("function");
	}
}

function assertMissing(port: Record<string, unknown>, methods: readonly string[], label: string) {
	for (const method of methods) {
		expect(port[method], `${label} 不应挂载 ${method}`).toBeUndefined();
	}
}

describe("DF-A8 · 三引擎 settings / interaction 端口与 WeakMap 缓存", () => {
	const engines = [
		{ name: "Pi", proto: ClientSession.prototype },
		{ name: "DSH", proto: DshClientSession.prototype },
		{ name: "Universal", proto: UniversalSession.prototype },
	] as const;

	for (const { name, proto } of engines) {
		it(`${name} 原型通过 getter 暴露端口，并按实例 WeakMap 缓存同一对象`, () => {
			for (const key of ["settings", "interaction"] as const) {
				const descriptor = Object.getOwnPropertyDescriptor(proto, key);
				expect(typeof descriptor?.get, `${name}.${key} 必须是原型 getter`).toBe("function");
			}

			const first = Object.create(proto) as { settings: object; interaction: object };
			const second = Object.create(proto) as { settings: object; interaction: object };
			expect(first.settings).toBe(first.settings);
			expect(first.interaction).toBe(first.interaction);
			expect(first.settings).not.toBe(second.settings);
			expect(first.interaction).not.toBe(second.interaction);
		});
	}

	it("Pi settings 端口挂载设置/预设/审批/MCP/技能/引擎规则能力，不挂 DSH/Universal 专有方法", () => {
		const settings = (Object.create(ClientSession.prototype) as ClientSession).settings as unknown as Record<
			string,
			unknown
		>;
		assertMethods(settings, COMMON_SETTINGS_METHODS, "Pi.settings");
		assertMethods(settings, PI_AND_DSH_SETTINGS_METHODS, "Pi.settings");
		assertMethods(settings, PI_ONLY_SETTINGS_METHODS, "Pi.settings");
		assertMissing(settings, [...DSH_ONLY_SETTINGS_METHODS, ...UNIVERSAL_ONLY_SETTINGS_METHODS], "Pi.settings");
	});

	it("DSH settings 端口挂载设置/预设/DSH 补丁能力，不挂 Pi/Universal 专有方法", () => {
		const settings = (Object.create(DshClientSession.prototype) as DshClientSession).settings as unknown as Record<
			string,
			unknown
		>;
		assertMethods(settings, COMMON_SETTINGS_METHODS, "DSH.settings");
		assertMethods(settings, PI_AND_DSH_SETTINGS_METHODS, "DSH.settings");
		assertMethods(settings, DSH_ONLY_SETTINGS_METHODS, "DSH.settings");
		assertMissing(settings, [...PI_ONLY_SETTINGS_METHODS, ...UNIVERSAL_ONLY_SETTINGS_METHODS], "DSH.settings");
	});

	it("Universal settings 端口挂载设置/预设/权限/MCP/技能/引擎规则能力，不挂 DSH/Pi 专有方法", () => {
		const settings = (Object.create(UniversalSession.prototype) as UniversalSession).settings as unknown as Record<
			string,
			unknown
		>;
		assertMethods(settings, COMMON_SETTINGS_METHODS, "Universal.settings");
		assertMethods(settings, UNIVERSAL_ONLY_SETTINGS_METHODS, "Universal.settings");
		assertMissing(settings, PI_AND_DSH_SETTINGS_METHODS, "Universal.settings");
		assertMethods(
			settings,
			[
				"saveMcpServer",
				"deleteMcpServer",
				"toggleMcpServer",
				"reloadMcp",
				"installSkill",
				"uninstallSkill",
				"fetchMcpMarket",
				"fetchSkillMarket",
				"fetchSkillContent",
				"listEngineRules",
				"readEngineRule",
				"saveEngineRule",
				"deleteEngineRule",
			],
			"Universal.settings",
		);
		assertMissing(
			settings,
			["refreshPermission", "refreshPermissionOptions", "handleMcpOAuth", "saveApprovalRule", "listDshPatches"],
			"Universal.settings",
		);
	});

	it("interaction 端口按引擎能力矩阵挂载", () => {
		const pi = (Object.create(ClientSession.prototype) as ClientSession).interaction as unknown as Record<
			string,
			unknown
		>;
		assertMethods(pi, INTERACTION_PORT_METHODS, "Pi.interaction");

		const dsh = (Object.create(DshClientSession.prototype) as DshClientSession).interaction as unknown as Record<
			string,
			unknown
		>;
		assertMethods(dsh, ["resolveDialog", "answerQuestion"], "DSH.interaction");
		assertMissing(
			dsh,
			[
				"handleTuiOverlayInput",
				"handleTuiOverlayResize",
				"handleTuiOverlayCancel",
				"resolveQuestion",
				"resolvePageCall",
				"resolvePhoneCall",
			],
			"DSH.interaction",
		);

		const universal = (Object.create(UniversalSession.prototype) as UniversalSession).interaction as unknown as Record<
			string,
			unknown
		>;
		assertMethods(
			universal,
			["resolveDialog", "handleTuiOverlayInput", "handleTuiOverlayResize", "handleTuiOverlayCancel", "resolveQuestion"],
			"Universal.interaction",
		);
		assertMissing(universal, ["answerQuestion", "resolvePageCall", "resolvePhoneCall"], "Universal.interaction");
	});

	it("三引擎原型零残留旧扁平双轨方法，源码亦无顶层同名定义", () => {
		const allMethods = [...SETTINGS_PORT_METHODS, ...INTERACTION_PORT_METHODS];
		for (const { name, proto } of engines) {
			for (const method of allMethods) {
				expect(
					Object.getOwnPropertyDescriptor(proto, method),
					`${name}.prototype 不应残留扁平方法 ${method}`,
				).toBeUndefined();
			}
		}

		const sources = [
			["server/agent-service.ts", "../../server/agent-service.ts"],
			["server/dsh/dsh-agent-service.ts", "../../server/dsh/dsh-agent-service.ts"],
			["server/universal/universal-session.ts", "../../server/universal/universal-session.ts"],
		] as const;
		for (const [label, relative] of sources) {
			const source = readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
			for (const method of allMethods) {
				const flatDefinition = new RegExp(
					`^\\t(?:(?:public|private|protected)\\s+)?(?:async\\s+)?${method}\\s*\\(`,
					"m",
				);
				expect(flatDefinition.test(source), `${label} 不应保留顶层扁平方法 ${method}`).toBe(false);
			}
		}
	});
});

describe("DF-A8 · 路由派发走显式端口", () => {
	it("dispatch-settings 将设置/预设/DSH 命令派发到 cs.settings", () => {
		const settings = {
			refreshSettings: vi.fn(),
			setSettings: vi.fn(() => undefined),
			applyPreset: vi.fn(),
			savePreset: vi.fn(),
			deletePreset: vi.fn(),
			handleMcpOAuth: vi.fn(),
			installSkill: vi.fn(),
			listEngineRules: vi.fn(),
		};
		const cs = { cwd: "/work", emitNotice: vi.fn(), settings } as unknown as DispatchSession;

		expect(handleSettingsMessage({ type: "get_settings" } as never, cs)).toBe(true);
		expect(settings.refreshSettings).toHaveBeenCalledTimes(1);

		expect(handleSettingsMessage({ type: "set_settings" } as never, cs)).toBe(true);
		expect(settings.setSettings).toHaveBeenCalledTimes(1);

		const oauthMsg = { type: "mcp_oauth_start", reqId: "1", name: "srv", scope: "global" } as never;
		expect(handleSettingsMessage(oauthMsg, cs)).toBe(true);
		expect(settings.handleMcpOAuth).toHaveBeenCalledWith(oauthMsg);

		expect(handleSettingsMessage({ type: "install_skill", name: "s1", scope: "global" } as never, cs)).toBe(true);
		expect(settings.installSkill).toHaveBeenCalledWith("s1", "global", undefined, undefined);

		expect(handleSettingsMessage({ type: "engine_rules_list" } as never, cs)).toBe(true);
		expect(settings.listEngineRules).toHaveBeenCalledTimes(1);

		expect(handlePresetAndDshMessage({ type: "apply_preset", name: "p1" } as never, cs)).toBe(true);
		expect(settings.applyPreset).toHaveBeenCalledWith("p1");

		expect(handlePresetAndDshMessage({ type: "save_preset", name: "p2", groups: ["prompt"] } as never, cs)).toBe(true);
		expect(settings.savePreset).toHaveBeenCalledWith("p2", ["prompt"]);

		expect(handlePresetAndDshMessage({ type: "delete_preset", name: "p3" } as never, cs)).toBe(true);
		expect(settings.deletePreset).toHaveBeenCalledWith("p3");
	});

	it("dispatch-interactive 将 8 个交互回调派发到 cs.interaction", async () => {
		const interaction = {
			resolveDialog: vi.fn(),
			handleTuiOverlayInput: vi.fn(),
			handleTuiOverlayResize: vi.fn(),
			handleTuiOverlayCancel: vi.fn(),
			answerQuestion: vi.fn(async () => {}),
			resolveQuestion: vi.fn(() => true),
			resolvePageCall: vi.fn(),
			resolvePhoneCall: vi.fn(),
		};
		const cs = { interaction, goals: {} } as unknown as DispatchSession;
		const service = {
			resolveSharedQuestion: vi.fn(() => false),
			resolveGlobalQuestion: vi.fn(() => false),
		};
		const send = vi.fn();

		expect(
			handleInteractiveResponseMessage(
				{ type: "dialog_response", id: 1, value: true } as never,
				cs,
				service,
				undefined,
				send,
			),
		).toBe(true);
		expect(interaction.resolveDialog).toHaveBeenCalledWith(1, true);

		expect(
			handleInteractiveResponseMessage(
				{ type: "tui_overlay_input", id: 2, data: "x" } as never,
				cs,
				service,
				undefined,
				send,
			),
		).toBe(true);
		expect(interaction.handleTuiOverlayInput).toHaveBeenCalledWith(2, "x");

		expect(
			handleInteractiveResponseMessage(
				{ type: "tui_overlay_resize", id: 2, cols: 80, rows: 24 } as never,
				cs,
				service,
				undefined,
				send,
			),
		).toBe(true);
		expect(interaction.handleTuiOverlayResize).toHaveBeenCalledWith(2, 80, 24);

		expect(
			handleInteractiveResponseMessage({ type: "tui_overlay_cancel", id: 2 } as never, cs, service, undefined, send),
		).toBe(true);
		expect(interaction.handleTuiOverlayCancel).toHaveBeenCalledWith(2);

		expect(
			handleInteractiveResponseMessage(
				{ type: "page_response", id: "p1", ok: true, result: { ok: 1 } } as never,
				cs,
				service,
				undefined,
				send,
			),
		).toBe(true);
		expect(interaction.resolvePageCall).toHaveBeenCalledWith("p1", true, { ok: 1 }, undefined);

		expect(
			handleInteractiveResponseMessage(
				{ type: "phone_response", id: "ph1", ok: false, error: "denied" } as never,
				cs,
				service,
				undefined,
				send,
			),
		).toBe(true);
		expect(interaction.resolvePhoneCall).toHaveBeenCalledWith("ph1", false, undefined, "denied");

		const questionMsg = {
			type: "question_answer",
			id: "q1",
			answers: [{ id: "q1", selected: ["yes"] }],
			cancelled: false,
		} as never;
		expect(handleInteractiveResponseMessage(questionMsg, cs, service, undefined, send)).toBe(true);
		expect(interaction.resolveQuestion).toHaveBeenCalledWith("q1", [{ id: "q1", selected: ["yes"] }], false, undefined);
		expect(interaction.answerQuestion).not.toHaveBeenCalled();

		interaction.resolveQuestion.mockReturnValue(false);
		expect(handleInteractiveResponseMessage(questionMsg, cs, service, undefined, send)).toBe(true);
		expect(interaction.answerQuestion).toHaveBeenCalledWith("q1", [{ id: "q1", selected: ["yes"] }], false, undefined);
	});
});
