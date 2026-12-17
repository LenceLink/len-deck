import type { AgentEngineCapabilities } from "./protocol.js";

export const DEFAULT_PI_CAPABILITIES: Readonly<AgentEngineCapabilities> = Object.freeze({
	remoteSsh: true,
	sandboxes: true,
	workspaceRoots: true,
	conversationRef: true,
	pageRef: true,
	presentFiles: true,
	planMode: true,
	delegateMode: true,
	subagents: true,
	toolPromptOverride: true,
	lazyTools: true,
	softCap: true,
	bgTaskStopAll: true,
	bgTaskAutoCleanup: true,
	stopBash: true,
	treeFork: true,
	messageEdit: true,
	steer: true,
	ephemeralChat: true,
});

export const DEFAULT_DSH_CAPABILITIES: Readonly<AgentEngineCapabilities> = Object.freeze({
	remoteSsh: false,
	sandboxes: false,
	workspaceRoots: false,
	conversationRef: false,
	pageRef: false,
	presentFiles: false,
	planMode: false,
	delegateMode: false,
	subagents: false,
	toolPromptOverride: false,
	lazyTools: false,
	softCap: false,
	bgTaskStopAll: true,
	bgTaskAutoCleanup: true,
	// DSH 不支持单独中止 bash（abortBash 仅提示），隐藏工具卡停止按钮
	stopBash: false,
	treeFork: false,
	messageEdit: true,
	steer: false,
	ephemeralChat: false,
});

export const DEFAULT_UNIVERSAL_CAPABILITIES: Readonly<AgentEngineCapabilities> = Object.freeze({
	remoteSsh: false,
	sandboxes: false,
	workspaceRoots: false,
	conversationRef: false,
	pageRef: false,
	presentFiles: false,
	planMode: false,
	delegateMode: false,
	subagents: true,
	toolPromptOverride: false,
	lazyTools: false,
	softCap: false,
	// agy/agy-acp/agy-quick/codex/claude/codebuddy-acp：后台任务为引擎只读观测，面板不提供停止/自动清理
	bgTaskStopAll: false,
	bgTaskAutoCleanup: false,
	// universal 的 abortBash 会整体 abort 当前轮次而非原生单停 bash，隐藏工具卡停止按钮
	stopBash: false,
	treeFork: false,
	messageEdit: false,
	steer: true,
	ephemeralChat: true,
});

export const DEFAULT_DURABLE_CAPABILITIES: Readonly<AgentEngineCapabilities> = Object.freeze({
	remoteSsh: false,
	sandboxes: false,
	workspaceRoots: true,
	conversationRef: true,
	pageRef: true,
	presentFiles: true,
	planMode: false,
	delegateMode: false,
	subagents: true,
	toolPromptOverride: false,
	lazyTools: false,
	softCap: false,
	// durable 内部同样使用 UniversalSession，后台任务为只读观测，abortBash 也非原生单停
	bgTaskStopAll: false,
	bgTaskAutoCleanup: false,
	stopBash: false,
	treeFork: true,
	messageEdit: true,
	steer: true,
	ephemeralChat: true,
});

export interface DriverCapabilitiesShape {
	supportsTreeFork?: boolean;
	supportsHistoryEdit?: boolean;
	supportsToolPromptOverride?: boolean;
	supportsSubagents?: boolean;
	steerAsQueue?: boolean;
}

/**
 * 将后端驱动能力（AgentCapabilities）单向派生为前端 wire 协议开关（AgentEngineCapabilities）。
 * 避免各驱动手动覆盖时漏掉字段或与默认基线漂移。
 */
export function mapDriverCapabilitiesToEngine(
	caps: DriverCapabilitiesShape,
	base: AgentEngineCapabilities = DEFAULT_UNIVERSAL_CAPABILITIES,
): AgentEngineCapabilities {
	return {
		...base,
		treeFork: caps.supportsTreeFork ?? base.treeFork,
		messageEdit: caps.supportsHistoryEdit ?? base.messageEdit,
		toolPromptOverride: caps.supportsToolPromptOverride ?? base.toolPromptOverride,
		subagents: caps.supportsSubagents ?? base.subagents,
		steer: caps.steerAsQueue === true ? false : base.steer,
	};
}

export function resolveEngineCapabilities(
	caps?: Partial<AgentEngineCapabilities> | null,
	base: AgentEngineCapabilities = DEFAULT_UNIVERSAL_CAPABILITIES,
): AgentEngineCapabilities {
	return {
		...base,
		...caps,
	};
}
