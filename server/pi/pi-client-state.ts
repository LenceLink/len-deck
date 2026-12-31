/**
 * Layer 1：Pi 引擎客户端公共状态与类型底座。
 *
 * 职责：
 * 1. 为 `server/pi/*` 各协作者提供公共类型再导出（绝不反向导入 `agent-service.ts`）；
 * 2. 承载跨会话的进程内单调计数器与一次性清理标记，避免零散模块级变量滞留在 `agent-service.ts`。
 */

export type { Conversation, ProjectRunnerInfo, SessionOwnerInfo } from "../contracts/agent-contracts.js";
export type { PromptMode } from "../client-state.js";
export type {
	ClientMessage,
	McpEngineId,
	McpScope,
	ServerMessage,
	ThinkingLevel,
	UiApprovalCategory,
	UiMcpServer,
} from "../protocol.js";

/** 全局对话 ID 编号下界，保证跨重建/过户不回绕复用旧编号 */
let globalConversationIdFloor = 0;

/** 进程级孤立临时会话目录清理是否已调度 */
let ephemeralCleanupScheduled = false;

/** 抬升全局对话 ID 编号下界（例如过户导入更大编号时） */
export function bumpGlobalConversationIdFloor(seq: number): void {
	if (seq > globalConversationIdFloor) globalConversationIdFloor = seq;
}

/** 分配下一个全局单调递增的对话序号 */
export function allocateGlobalConversationSeq(currentNext: number): number {
	const seq = Math.max(currentNext, globalConversationIdFloor + 1);
	if (seq > globalConversationIdFloor) globalConversationIdFloor = seq;
	return seq;
}

/** 读取当前全局对话序号下界（主要用于测试断言） */
export function getGlobalConversationIdFloor(): number {
	return globalConversationIdFloor;
}

/** 消费一次性临时目录清理标志：首次返回 true，后续返回 false */
export function claimEphemeralCleanupSchedule(): boolean {
	if (ephemeralCleanupScheduled) return false;
	ephemeralCleanupScheduled = true;
	return true;
}
