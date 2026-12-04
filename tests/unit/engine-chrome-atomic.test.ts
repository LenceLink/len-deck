import { describe, expect, it } from "vitest";
import {
	buildDshEngineChrome,
	buildEngineChromeSnapshot,
	buildPiEngineChrome,
} from "../../server/domains/engine-chrome.js";
import { reducer } from "../../web/src/chat/chat-reducer";
import type { ChatState } from "../../web/src/chat/chat-state-types";
import type { UiSettingsState, UiState } from "../../web/src/types";

function makeUiState(overrides: Partial<UiState> = {}): UiState {
	return {
		clientId: "cid-1",
		cwd: "/tmp/proj",
		sessionId: "sess-1",
		sessionFile: "/tmp/proj/sess-1.jsonl",
		conversationId: "conv-1",
		rev: 1,
		isStreaming: false,
		streamingMessage: null,
		messages: [],
		model: null,
		thinkingLevel: "medium",
		availableThinkingLevels: ["off", "medium"],
		queue: { steering: [], followUp: [] },
		tools: [],
		version: 1,
		piConfigured: true,
		piAgentInstalled: true,
		stats: {
			totalMessages: 0,
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: null, contextWindow: 200000, percent: null },
		},
		...overrides,
	};
}

describe("engine-chrome atomic snapshot commit", () => {
	it("builds normalized EngineChromeSnapshot across pi / universal / dsh helpers", () => {
		expect(buildEngineChromeSnapshot({ goalModeEnabled: false })).toEqual({
			goalModeEnabled: false,
			dshPresets: null,
			dshPermission: null,
			claudePermission: null,
		});
		expect(
			buildPiEngineChrome(
				{ goalModeEnabled: true, defaultAgentPreset: "coder", defaultPermissionPreset: "read-only" },
				[{ id: "coder", name: "编码" } as any],
				[{ value: "read-only", label: "只读" } as any],
			),
		).toEqual({
			goalModeEnabled: true,
			dshPresets: { presets: [{ id: "coder", name: "编码" }], defaultPreset: "coder" },
			dshPermission: { options: [{ value: "read-only", label: "只读" }], defaultPreset: "read-only" },
			claudePermission: null,
		});
		expect(
			buildDshEngineChrome({
				settings: { goalModeEnabled: false, defaultPermissionPreset: "auto" },
				agentPresetsAvailable: false,
				agentPresets: [],
				agentPresetDefault: "standard",
				permissionOptions: [],
			}),
		).toEqual({
			goalModeEnabled: false,
			dshPresets: null,
			dshPermission: null,
			claudePermission: null,
		});
	});

	it("preserves chrome during engine transition and commits atomically on snapshot", () => {
		const piPresets = { presets: [{ id: "standard", name: "标准" } as any], defaultPreset: "standard" };
		const piPerm = {
			options: [{ value: "workspace-write-never", label: "自动" } as any],
			defaultPreset: "workspace-write-never",
		};
		let state = {
			engine: "pi",
			settings: { goalModeEnabled: true } as UiSettingsState,
			dshPresets: piPresets,
			dshPermission: piPerm,
			dsh: { patches: null, market: null, presets: piPresets, permission: piPerm },
			claudePermission: null,
			transition: null,
			sessions: [],
			projectSessions: {},
			optimisticQueue: { adds: [], removes: [], echoes: [] },
			liveOutputs: new Map(),
			toolStatuses: new Map(),
		} as unknown as ChatState;

		// 1. 开始切到 agy-quick
		state = reducer(state, {
			type: "transition_start",
			kind: "engine",
			target: "agy-quick",
			progress: 25,
			textKey: "transitionSwitchConversation",
		});
		expect(state.transition?.kind).toBe("engine");

		// 2. ready 到达：过渡期内不应提前把旧 PI 底栏清空
		state = reducer(state, { type: "ready", serverVersion: "0.122.0", engine: "agy-quick" });
		expect(state.engine).toBe("agy-quick");
		expect(state.dshPresets).toEqual(piPresets);
		expect(state.dshPermission).toEqual(piPerm);

		// 3. 过渡期内提前到达的 settings 与 dsh_presets / claude_permission 不应引发中间帧变化
		state = reducer(state, {
			type: "settings",
			settings: { goalModeEnabled: false } as UiSettingsState,
		});
		expect(state.settings?.goalModeEnabled).toBe(true);
		state = reducer(state, { type: "claude_permission", modes: ["default"], current: "default" });
		expect(state.claudePermission).toBeNull();

		// 4. 目标 snapshot 携带 engineChrome 到达：同帧原子切换并清除 transition
		state = reducer(state, {
			type: "snapshot",
			state: makeUiState({ conversationId: "conv-agy" }),
			engineChrome: {
				goalModeEnabled: false,
				dshPresets: null,
				dshPermission: null,
				claudePermission: null,
			},
		});
		expect(state.transition).toBeNull();
		expect(state.settings?.goalModeEnabled).toBe(false);
		expect(state.dshPresets).toBeNull();
		expect(state.dshPermission).toBeNull();
		expect(state.dsh).toBeNull();
	});

	it("clears engine chrome immediately on unexpected engine switch outside transition", () => {
		const piPresets = { presets: [{ id: "standard", name: "标准" } as any], defaultPreset: "standard" };
		const state = {
			engine: "pi",
			transition: null,
			dshPresets: piPresets,
			claudePermission: { modes: ["default"], current: "default" },
		} as unknown as ChatState;
		const next = reducer(state, { type: "ready", serverVersion: "0.122.0", engine: "agy-quick" });
		expect(next.dshPresets).toBeNull();
		expect(next.claudePermission).toBeNull();
	});
});
