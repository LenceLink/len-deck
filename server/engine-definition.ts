/**
 * 服务端引擎声明式定义单源（DF-09 / OPT-E1）。
 *
 * 将纯元数据（`shared/engine-catalog-meta.ts`）与服务端运行时家族、默认能力声明、
 * 同源后台任务互通组装配为单一只读注册表 `ENGINE_DEFINITIONS`，避免新增或调整引擎时
 * 在 `engine-capabilities.ts` / `engine-runtime.ts` / 路由层散落维护。
 */
import type { AgentEngineCapabilities, EngineId } from "./protocol.js";
import { ENGINE_CATALOG, ENGINE_IDS, type EngineMeta } from "../shared/engine-catalog-meta.js";
import {
	DEFAULT_DSH_CAPABILITIES,
	DEFAULT_DURABLE_CAPABILITIES,
	DEFAULT_PI_CAPABILITIES,
	DEFAULT_UNIVERSAL_CAPABILITIES,
} from "./engine-capabilities.js";

export type EngineRuntimeFamily = "pi" | "dsh" | "durable" | "universal";

export interface EngineDefinition<Id extends EngineId = EngineId> {
	readonly id: Id;
	readonly meta: (typeof ENGINE_CATALOG)[Id];
	readonly family: EngineRuntimeFamily;
	readonly defaultCapabilities: Readonly<AgentEngineCapabilities>;
	/** 同一底层 CLI 互通后台任务观测的兄弟组标识（如 agy 四模式） */
	readonly bgSiblingGroup?: "agy";
}

function def<Id extends EngineId>(
	id: Id,
	family: EngineRuntimeFamily,
	defaultCapabilities: Readonly<AgentEngineCapabilities>,
	bgSiblingGroup?: "agy",
): EngineDefinition<Id> {
	return Object.freeze({
		id,
		meta: ENGINE_CATALOG[id],
		family,
		defaultCapabilities,
		...(bgSiblingGroup ? { bgSiblingGroup } : {}),
	});
}

export const ENGINE_DEFINITIONS: Readonly<{ [Id in EngineId]: EngineDefinition<Id> }> = Object.freeze({
	pi: def("pi", "pi", DEFAULT_PI_CAPABILITIES),
	dsh: def("dsh", "dsh", DEFAULT_DSH_CAPABILITIES),
	claude: def("claude", "universal", DEFAULT_UNIVERSAL_CAPABILITIES),
	codex: def("codex", "universal", DEFAULT_UNIVERSAL_CAPABILITIES),
	agy: def("agy", "universal", DEFAULT_UNIVERSAL_CAPABILITIES, "agy"),
	"agy-acp": def("agy-acp", "universal", DEFAULT_UNIVERSAL_CAPABILITIES, "agy"),
	"agy-quick": def("agy-quick", "universal", DEFAULT_UNIVERSAL_CAPABILITIES, "agy"),
	"agy-q": def("agy-q", "universal", DEFAULT_UNIVERSAL_CAPABILITIES, "agy"),
	durable: def("durable", "durable", DEFAULT_DURABLE_CAPABILITIES),
	"codebuddy-acp": def("codebuddy-acp", "universal", DEFAULT_UNIVERSAL_CAPABILITIES),
	"qoder-acp": def("qoder-acp", "universal", DEFAULT_UNIVERSAL_CAPABILITIES),
	"cursor-acp": def("cursor-acp", "universal", DEFAULT_UNIVERSAL_CAPABILITIES),
});

export const ENGINE_DEFINITION_LIST: readonly EngineDefinition[] = Object.freeze(
	ENGINE_IDS.map((id) => ENGINE_DEFINITIONS[id]),
);

export function getEngineDefinition<Id extends EngineId>(engine: Id): EngineDefinition<Id> {
	return ENGINE_DEFINITIONS[engine];
}

export function getEngineDefaultCapabilities(engine: EngineId): Readonly<AgentEngineCapabilities> {
	return ENGINE_DEFINITIONS[engine].defaultCapabilities;
}

export function getEngineBgSiblings(engine: EngineId): readonly EngineId[] {
	const group = ENGINE_DEFINITIONS[engine].bgSiblingGroup;
	if (!group) return [];
	return ENGINE_IDS.filter((id) => id !== engine && ENGINE_DEFINITIONS[id].bgSiblingGroup === group);
}

export type { EngineMeta };
