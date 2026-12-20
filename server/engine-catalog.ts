import type { EngineId } from "./protocol.js";

export const ENGINE_CATALOG = {
	pi: {
		id: "pi",
		name: "Pi",
		packageName: "@earendil-works/pi-coding-agent",
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "npm i -g @earendil-works/pi-coding-agent",
		cliCommand: "pi",
		cliModelArgs: "provider-model",
		cliRequiresArgs: false,
	},
	dsh: {
		id: "dsh",
		name: "DSH",
		packageName: "@deepseek-ai/dsh",
		cliPackageName: "@deepseek-harness-tui/dsh-tui",
		acpPackageName: null,
		installCommand: "npm i -g @deepseek-ai/dsh @deepseek-harness-tui/dsh-tui",
		cliCommand: "dsh-tui",
		cliModelArgs: null,
		cliRequiresArgs: false,
	},
	claude: {
		id: "claude",
		name: "Claude Code",
		packageName: "@anthropic-ai/claude-code",
		cliPackageName: null,
		acpPackageName: "@agentclientprotocol/claude-agent-acp",
		installCommand: "npm i -g @anthropic-ai/claude-code",
		cliCommand: "claude",
		cliModelArgs: "model",
		cliRequiresArgs: false,
	},
	codex: {
		id: "codex",
		name: "Codex",
		packageName: "@openai/codex",
		cliPackageName: null,
		acpPackageName: "@agentclientprotocol/codex-acp",
		installCommand: "npm i -g @openai/codex",
		cliCommand: "codex",
		cliModelArgs: "model",
		cliRequiresArgs: false,
	},
	agy: {
		id: "agy",
		name: "AGY (原生)",
		packageName: null,
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "https://antigravity.google/docs/getting-started?tab=cli",
		cliCommand: "agy",
		cliModelArgs: "model",
		cliRequiresArgs: false,
	},
	"agy-acp": {
		id: "agy-acp",
		name: "AGY (ACP)",
		packageName: null,
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "https://antigravity.google/docs/getting-started?tab=cli",
		cliCommand: "agy",
		cliModelArgs: "model",
		cliRequiresArgs: false,
	},
	"agy-quick": {
		id: "agy-quick",
		name: "AGY (极简 · ACP)",
		packageName: null,
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "https://antigravity.google/docs/getting-started?tab=cli",
		cliCommand: "agy",
		cliModelArgs: "model",
		cliRequiresArgs: false,
	},
	"agy-q": {
		id: "agy-q",
		name: "AGY (极简 · 原生)",
		packageName: null,
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "https://antigravity.google/docs/getting-started?tab=cli",
		cliCommand: "agy",
		cliModelArgs: "model",
		cliRequiresArgs: false,
	},
	durable: {
		id: "durable",
		name: "Pi Durable",
		packageName: "@earendil-works/pi-durable",
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "npm i -g @earendil-works/pi-durable",
		cliCommand: null,
		cliModelArgs: null,
		cliRequiresArgs: false,
	},
	"codebuddy-acp": {
		id: "codebuddy-acp",
		name: "CodeBuddy (ACP)",
		packageName: null,
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "npm i -g @tencent-ai/codebuddy-code",
		cliCommand: "codebuddy",
		cliModelArgs: "model",
		cliRequiresArgs: false,
	},
	"qoder-acp": {
		id: "qoder-acp",
		name: "Qoder (ACP)",
		packageName: "@qoder-ai/qodercli",
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "npm i -g @qoder-ai/qodercli",
		cliCommand: "qodercli",
		cliModelArgs: "model",
		cliRequiresArgs: false,
	},
} as const;

/**
 * 全部引擎 id 的只读单源（顺序即 `ENGINE_CATALOG` 的声明顺序）。
 * 协议层 `EngineId` 就是这张表的 key 并集；任何「引擎白名单」都从 `isEngineId` / `ENGINE_IDS` 取，
 * 不要再在路由 / 状态归一 / 探测里手写 `raw === "pi" || raw === "dsh" || ...`。
 */
export const ENGINE_IDS: readonly EngineId[] = Object.freeze(Object.keys(ENGINE_CATALOG) as EngineId[]);

export type NativeCliEngineId = keyof typeof ENGINE_CATALOG;
export type BuiltinEngineId = {
	[Id in NativeCliEngineId]: (typeof ENGINE_CATALOG)[Id]["packageName"] extends string ? Id : never;
}[NativeCliEngineId];

export type NativeCliInheritModel = Partial<Record<NativeCliEngineId, boolean>>;

export function normalizeNativeCliInheritModel(value: unknown): NativeCliInheritModel {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const result: NativeCliInheritModel = {};
	for (const engine of Object.values(ENGINE_CATALOG)) {
		const enabled = (value as Record<string, unknown>)[engine.id];
		if (engine.cliModelArgs && Object.hasOwn(value, engine.id) && typeof enabled === "boolean") {
			result[engine.id] = enabled;
		}
	}
	return result;
}

export function isNativeCliEngineId(value: unknown): value is NativeCliEngineId {
	return typeof value === "string" && Object.hasOwn(ENGINE_CATALOG, value);
}

/**
 * 引擎 id 白名单单源（P3-07）。收窄类型就是协议层的 `EngineId`：
 * `EngineId` = `BuiltinEngineId | "agy" | "agy-acp" | "agy-quick" | "agy-q" | "codebuddy-acp"`，
 * 其中 `BuiltinEngineId` 已自动包含 `"qoder-acp"`（因其 `packageName` 非空）；
 * 并集正好是 `ENGINE_CATALOG` 的 11 个 key（`NativeCliEngineId` 与它同构，见 tests/unit/phase2-backend.test.ts）。
 */
export function isEngineId(value: unknown): value is EngineId {
	return typeof value === "string" && Object.hasOwn(ENGINE_CATALOG, value);
}

export function isBuiltinEngineId(value: unknown): value is BuiltinEngineId {
	return isNativeCliEngineId(value) && ENGINE_CATALOG[value].packageName !== null;
}
