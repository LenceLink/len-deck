/**
 * 跨引擎 Hook 观测契约（零运行时依赖，仅类型声明）。
 *
 * 「Hook」在不同引擎里形态完全不同：
 * - pi：SDK 扩展事件（`pi.on(event, handler)`），不落转录；
 * - agy / claude / codex：CLI 侧脚本 hook，注入内容出现在各自 transcript 里；
 * - dsh / custom：没有 hook 源（见 `server/native-cli-hooks.ts` 的 `NATIVE_CLI_HOOK_CAPABILITIES`）。
 *
 * 本文件只定义「一条 hook 观测长什么样」，具体提取与渲染落在 `server/domains/hook-observer.ts`。
 */

/** hook 观测的来源通道 */
export type HookSource =
	/** pi SDK 扩展事件（`pi.on`） */
	| "pi-extension"
	/** 引擎 transcript 中的注入系统消息（agy / claude / codex） */
	| "transcript"
	/** 原生 CLI 的 hook spool 文件（`server/native-cli-session.ts`） */
	| "native-cli-spool";

/** hook 相对被观测动作的时机 */
export type HookPhase = "before" | "after";

/** 一条归一化后的 hook 观测记录 */
export interface HookObservation {
	/** 稳定去重键（同一 hook 重复投递时用于幂等） */
	id: string;
	source: HookSource;
	/** 引擎侧事件名，例如 `PreInvocation` / `tool_call` / `context` */
	event: string;
	/** hook 归属：扩展路径 / hook 配置名 / 引擎名 */
	origin?: string;
	phase: HookPhase;
	/** 面向 UI 的一句话摘要 */
	summary: string;
	/** hook 注入或改写的完整内容（可为空） */
	detail?: string;
	/** 是否改变了后续行为（拦截 / 改写 / 注入） */
	mutated?: boolean;
	timestamp: number;
}

/**
 * 各引擎薄层实现的发射出口：共享域只产出纯数据，
 * 由各引擎按自己的 wire 通道（伪工具调用 / 自定义消息）投递。
 */
export interface HookObservationSink {
	onHookObservation(observation: HookObservation): void;
}

/** 引擎无关的 hook 事件名 → 是否默认展示。白名单单源，避免高频事件刷屏。 */
export type HookSurfacePolicy = (event: string) => boolean;
