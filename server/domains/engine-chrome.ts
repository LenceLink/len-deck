import type { DshPermissionOption, EngineChromeSnapshot, UiAgentPreset } from "../protocol.js";

export interface BuildEngineChromeInput {
	goalModeEnabled?: boolean;
	dshPresets?: { presets: UiAgentPreset[]; defaultPreset: string } | null;
	dshPermission?: { options: DshPermissionOption[]; defaultPreset: string } | null;
	claudePermission?: { modes: string[]; current: string } | null;
}

/**
 * 统一构造随全量 snapshot 原子下发的引擎底栏/顶栏首屏元数据。
 * 由 pi / universal / dsh 三引擎共享，避免切引擎时多条零散 WS 消息到达顺序不同导致中间帧布局跳动。
 */
export function buildEngineChromeSnapshot(input: BuildEngineChromeInput): EngineChromeSnapshot {
	return {
		goalModeEnabled: input.goalModeEnabled !== false,
		dshPresets: input.dshPresets ?? null,
		dshPermission: input.dshPermission ?? null,
		claudePermission: input.claudePermission ?? null,
	};
}

/** PI 引擎首屏底栏元数据单源构造（收敛在共享域避免主类膨胀）。 */
export function buildPiEngineChrome(
	settings: { goalModeEnabled?: boolean; defaultAgentPreset?: string; defaultPermissionPreset?: string },
	presets: UiAgentPreset[],
	permissionOptions: DshPermissionOption[],
): EngineChromeSnapshot {
	return buildEngineChromeSnapshot({
		goalModeEnabled: settings.goalModeEnabled,
		dshPresets: { presets, defaultPreset: settings.defaultAgentPreset ?? "standard" },
		dshPermission: {
			options: permissionOptions,
			defaultPreset: settings.defaultPermissionPreset ?? "workspace-write-never",
		},
	});
}

/** DSH 引擎首屏底栏元数据单源构造（直接读取会话窄字段，避免调用端参数折行膨胀）。 */
export function buildDshEngineChrome(src: {
	settings: { goalModeEnabled?: boolean; defaultPermissionPreset: string };
	agentPresetsAvailable: boolean;
	agentPresets: UiAgentPreset[];
	agentPresetDefault: string;
	permissionOptions: DshPermissionOption[];
}): EngineChromeSnapshot {
	return buildEngineChromeSnapshot({
		goalModeEnabled: src.settings?.goalModeEnabled,
		dshPresets: src.agentPresetsAvailable ? { presets: src.agentPresets, defaultPreset: src.agentPresetDefault } : null,
		dshPermission:
			src.permissionOptions.length > 0
				? { options: src.permissionOptions, defaultPreset: src.settings.defaultPermissionPreset }
				: null,
	});
}
