/**
 * 会话能力统一调用与结构化不支持回执（DF-09 / OPT-E1）。
 *
 * 复用既有 `notice` 协议消息（不 bump `PROTOCOL_VERSION`），避免目标引擎未实现可选方法时
 * 静默吞掉用户交互（按钮点击无反馈）。
 */
import type { AgentEngineCapabilities, ServerMessage } from "../protocol.js";

export interface SessionCapabilityDescriptor {
	/** 对应的能力位（无直接 wire 能力位时可省略） */
	readonly capability?: keyof AgentEngineCapabilities;
	/** 结构化错误码（写入 notice 便于前端/测试精确识别） */
	readonly code: string;
	readonly labelZh: string;
	readonly labelEn: string;
}

export function buildUnsupportedCapabilityNotice(desc: SessionCapabilityDescriptor): ServerMessage {
	return {
		type: "notice",
		level: "warning",
		text: `[unsupported:${desc.code}] 当前引擎不支持${desc.labelZh}`,
		textEn: `[unsupported:${desc.code}] The current engine does not support ${desc.labelEn}.`,
	};
}

/**
 * 安全调用会话上的可选能力方法：
 * - 方法存在时执行 `invoke(fn)` 并返回 `{ supported: true, result }`；
 * - 方法缺失时向前端发送结构化双语 `notice`（不再静默吞掉）并返回 `{ supported: false }`。
 */
export function invokeSessionCapability<TSession extends object, TKey extends keyof TSession, TResult = unknown>(
	session: TSession,
	methodName: TKey,
	desc: SessionCapabilityDescriptor,
	emitNotice: ((msg: ServerMessage) => void) | undefined,
	invoke: (fn: NonNullable<TSession[TKey]>) => TResult,
): { supported: true; result: TResult } | { supported: false } {
	const fn = session[methodName];
	if (typeof fn !== "function") {
		emitNotice?.(buildUnsupportedCapabilityNotice(desc));
		return { supported: false };
	}
	return { supported: true, result: invoke(fn as NonNullable<TSession[TKey]>) };
}

/**
 * 安全调用会话可选域端口（如 `cs.goals`、`cs.terminals`）上的方法：
 * - 端口缺失或对应方法缺失时统一发送结构化双语 `notice` 并返回 `{ supported: false }`；
 * - 存在时执行 `invoke(fn)`（需要 `this` 时由调用方通过 `fn.call(port, ...)` 绑定）并返回 `{ supported: true, result }`。
 */
export function invokePortCapability<TPort extends object, TKey extends keyof TPort, TResult = unknown>(
	port: TPort | undefined,
	methodName: TKey,
	desc: SessionCapabilityDescriptor,
	emitNotice: ((msg: ServerMessage) => void) | undefined,
	invoke: (fn: NonNullable<TPort[TKey]>) => TResult,
): { supported: true; result: TResult } | { supported: false } {
	const fn = port?.[methodName];
	if (typeof fn !== "function") {
		emitNotice?.(buildUnsupportedCapabilityNotice(desc));
		return { supported: false };
	}
	return { supported: true, result: invoke(fn as NonNullable<TPort[TKey]>) };
}
