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
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: true,
		alwaysInstalled: true,
		hostsNativeCli: true,
		supportsTakeover: true,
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
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	claude: {
		id: "claude",
		name: "Claude Code",
		packageName: "@anthropic-ai/claude-code",
		cliPackageName: null,
		acpPackageName: "@agentclientprotocol/claude-agent-acp",
		installCommand: "npm i -g @anthropic-ai/claude-code @agentclientprotocol/claude-agent-acp",
		cliCommand: "claude",
		cliModelArgs: "model",
		cliRequiresArgs: false,
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	codex: {
		id: "codex",
		name: "Codex",
		packageName: "@openai/codex",
		cliPackageName: null,
		acpPackageName: "@agentclientprotocol/codex-acp",
		installCommand: "npm i -g @openai/codex @agentclientprotocol/codex-acp",
		cliCommand: "codex",
		cliModelArgs: "model",
		cliRequiresArgs: false,
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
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
		storageGroup: "agy",
		storageGroupPriority: 0,
		/** 编码模式互斥存储组：仅主引擎隐藏时允许向下委托给同组可用分支，避免默认隐藏的 agy-acp 反向泄漏 */
		storageGroupDelegateWhenHidden: true,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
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
		storageGroup: "agy",
		storageGroupPriority: 1,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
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
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 1,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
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
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 1,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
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
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	"codebuddy-acp": {
		id: "codebuddy-acp",
		name: "CodeBuddy (ACP)",
		packageName: "@tencent-ai/codebuddy-code",
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "npm i -g @tencent-ai/codebuddy-code",
		cliCommand: "codebuddy",
		cliModelArgs: "model",
		cliRequiresArgs: false,
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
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
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
	},
	"cursor-acp": {
		id: "cursor-acp",
		name: "Cursor (ACP)",
		packageName: null,
		cliPackageName: null,
		acpPackageName: null,
		installCommand: "curl https://cursor.com/install -fsSL | bash",
		cliCommand: "agent",
		cliModelArgs: "model",
		cliRequiresArgs: false,
		storageGroup: null,
		storageGroupPriority: 0,
		storageGroupDelegateWhenHidden: false,
		mountPriority: 0,
		supportsElsewhere: false,
		alwaysInstalled: false,
		hostsNativeCli: false,
		supportsTakeover: false,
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
 * `EngineId` = `BuiltinEngineId | "agy" | "agy-acp" | "agy-quick" | "agy-q" | "cursor-acp"`，
 * 其中 `BuiltinEngineId` 已自动包含 `"qoder-acp"` 与 `"codebuddy-acp"`（因其 `packageName` 非空）；
 * 并集正好是 `ENGINE_CATALOG` 的 12 个 key（`NativeCliEngineId` 与它同构，见 tests/unit/phase2-backend.test.ts）。
 */
export function isEngineId(value: unknown): value is EngineId {
	return typeof value === "string" && Object.hasOwn(ENGINE_CATALOG, value);
}

export function isBuiltinEngineId(value: unknown): value is BuiltinEngineId {
	return isNativeCliEngineId(value) && ENGINE_CATALOG[value].packageName !== null;
}

/** 单条引擎目录项的类型（联合，按具体引擎收窄由调用方自行判别）。 */
export type EngineMeta = (typeof ENGINE_CATALOG)[EngineId];

/**
 * 按引擎 id 读取声明式元数据（目录是唯一事实源，路由 / 预挂载 / 探测都从这张表推导）。
 */
export function getEngineMeta(engine: EngineId): EngineMeta {
	return ENGINE_CATALOG[engine];
}

/** 从目录中按谓词查找首个命中引擎；未命中时返回调用方指定的兜底引擎。 */
function findCatalogEngine(predicate: (meta: EngineMeta) => boolean, fallback: EngineId): EngineId {
	for (const meta of Object.values(ENGINE_CATALOG)) {
		if (predicate(meta)) return meta.id;
	}
	return fallback;
}

/** 原生 CLI 宿主引擎（`hostsNativeCli === true`），默认由 `pi` 兜底。 */
export function getNativeCliHostEngine(): EngineId {
	return findCatalogEngine((meta) => meta.hostsNativeCli, "pi");
}

/** 支持会话过户的宿主引擎（`supportsTakeover === true`）。 */
export function getTakeoverHostEngine(): EngineId {
	return findCatalogEngine((meta) => meta.supportsTakeover, "pi");
}

/** 始终已安装的默认附着引擎（`alwaysInstalled === true`），用于缺省/回退挂载。 */
export function getFallbackAttachEngine(): EngineId {
	return findCatalogEngine((meta) => meta.alwaysInstalled, "pi");
}

/** 是否需要安装探测：非常驻已安装引擎才需要探测（未知引擎默认保守返回 true，不抛错）。 */
export function engineRequiresProbe(engine: EngineId): boolean {
	return !isEngineId(engine) || !ENGINE_CATALOG[engine].alwaysInstalled;
}

/** 该引擎是否支持 elsewhere（跨端运行态）展示（未知引擎安全返回 false）。 */
export function engineSupportsElsewhere(engine: EngineId): boolean {
	return isEngineId(engine) && ENGINE_CATALOG[engine].supportsElsewhere;
}

/**
 * 计算后台预挂载引擎列表（纯函数，输入顺序即稳定排序基准）：
 * - 排除当前活动引擎、未知引擎与用户隐藏引擎；
 * - 活动引擎属于某个编码模式互斥存储组时，跳过同组其他引擎（同组共用存储，避免重复扫描）；
 * - 其余非空存储组每组只保留 `storageGroupPriority` 最小的未隐藏引擎（同优先级保留原顺序）；
 * - 最终按 `mountPriority` 升序稳定排序。
 */
export function selectBackgroundMountEngines(
	allEngines: readonly EngineId[],
	activeEngine: EngineId,
	hiddenSet: ReadonlySet<string>,
): EngineId[] {
	const activeGroup = isEngineId(activeEngine) ? ENGINE_CATALOG[activeEngine].storageGroup : null;
	const candidates: EngineId[] = [];
	for (const engine of allEngines) {
		if (!isEngineId(engine) || engine === activeEngine || hiddenSet.has(engine)) continue;
		const meta = ENGINE_CATALOG[engine];
		if (activeGroup !== null && meta.storageGroup === activeGroup) continue;
		candidates.push(engine);
	}
	// 每个非空存储组只选优先级最高（数值最小）的一个候选
	const bestByGroup = new Map<string, EngineId>();
	for (const engine of candidates) {
		const meta = ENGINE_CATALOG[engine];
		if (meta.storageGroup === null) continue;
		const prev = bestByGroup.get(meta.storageGroup);
		if (prev === undefined) {
			bestByGroup.set(meta.storageGroup, engine);
			continue;
		}
		if (meta.storageGroupPriority < ENGINE_CATALOG[prev].storageGroupPriority) {
			bestByGroup.set(meta.storageGroup, engine);
		}
	}
	const selected = candidates.filter((engine) => {
		const meta = ENGINE_CATALOG[engine];
		if (meta.storageGroup === null) return true;
		return bestByGroup.get(meta.storageGroup) === engine;
	});
	// 显式携带原下标做稳定排序，避免依赖引擎实现差异
	return selected
		.map((engine, index) => ({ engine, index }))
		.sort((a, b) => {
			const diff = ENGINE_CATALOG[a.engine].mountPriority - ENGINE_CATALOG[b.engine].mountPriority;
			return diff !== 0 ? diff : a.index - b.index;
		})
		.map((item) => item.engine);
}

/**
 * 存储组委托：仅当引擎声明了 `storageGroupDelegateWhenHidden === true` 且处于隐藏状态（且非活动引擎）时，
 * 委托给同组内未隐藏且 `storageGroupPriority` 最小的引擎；
 * 未知引擎、未声明允许委托的引擎（如默认隐藏的 `agy-acp`）、当前活动引擎、未隐藏引擎或无可用替代时原样返回。
 * `availableEngines` 可选，用于把替代候选限定在当前可用引擎集合内。
 */
export function resolveStorageGroupDelegate(
	engine: EngineId,
	activeEngine: EngineId,
	hiddenSet: ReadonlySet<string>,
	availableEngines?: readonly EngineId[],
): EngineId {
	if (!isEngineId(engine) || engine === activeEngine || !hiddenSet.has(engine)) return engine;
	const meta = ENGINE_CATALOG[engine];
	if (meta.storageGroup === null || !meta.storageGroupDelegateWhenHidden) return engine;
	const group = meta.storageGroup;
	const pool = availableEngines ?? ENGINE_IDS;
	let best: EngineId | undefined;
	let bestPriority = Number.POSITIVE_INFINITY;
	for (const candidate of pool) {
		if (!isEngineId(candidate) || candidate === engine) continue;
		const candidateMeta = ENGINE_CATALOG[candidate];
		if (candidateMeta.storageGroup !== group || hiddenSet.has(candidate)) continue;
		if (candidateMeta.storageGroupPriority < bestPriority) {
			best = candidate;
			bestPriority = candidateMeta.storageGroupPriority;
		}
	}
	return best ?? engine;
}
