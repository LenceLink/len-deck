import type { ClientStateStore } from "../client-state.js";
import type { BaseAgentDriver } from "./driver-base.js";
import type { UniversalConversation } from "./universal-types.js";

export interface PermissionModeStateContext {
	engine: string;
	clientId: string;
	driver: BaseAgentDriver;
	stateStore?: Pick<ClientStateStore, "getSettings" | "getNewChatPermissionMode" | "saveNewChatPermissionMode">;
}

/** 提取指定会话最近使用的权限模式（优先 conv.lastPermissionMode，缺省时回溯最近一条带 permissionMode 的消息） */
export function resolveConversationPermissionMode(
	conv: UniversalConversation | null | undefined,
	options: readonly string[],
): string | undefined {
	if (!conv || options.length === 0) return undefined;
	if (typeof conv.lastPermissionMode === "string" && options.includes(conv.lastPermissionMode)) {
		return conv.lastPermissionMode;
	}
	if (Array.isArray(conv.messages)) {
		for (let i = conv.messages.length - 1; i >= 0; i--) {
			const mode = (conv.messages[i] as { permissionMode?: string } | undefined)?.permissionMode;
			if (typeof mode === "string" && options.includes(mode)) return mode;
		}
	}
	return undefined;
}

/** 解析当前引擎的新会话默认权限模式：优先按引擎记忆的新会话保存项，其次旧全局配置，最后回退引擎默认 */
export function resolveNewChatPermissionMode(ctx: PermissionModeStateContext): string | undefined {
	const options = ctx.driver.permissionModeOptions?.() ?? [];
	if (options.length === 0) return undefined;
	const savedNewChat = ctx.stateStore?.getNewChatPermissionMode?.(ctx.engine);
	if (savedNewChat && options.includes(savedNewChat)) return savedNewChat;
	// 旧全局 claudePermissionMode 只属于 Claude 引擎，避免污染 Qoder 等其他引擎的新会话默认模式
	if (ctx.engine === "claude" || ctx.engine === "claude-code") {
		try {
			const legacy = ctx.stateStore?.getSettings?.(ctx.clientId)?.claudePermissionMode;
			if (legacy && options.includes(legacy)) return legacy;
		} catch {}
	}
	if (
		(ctx.engine === "agy-acp" || ctx.engine === "agy" || ctx.engine === "claude") &&
		options.includes("bypassPermissions")
	) {
		return "bypassPermissions";
	}
	return ctx.driver.currentPermissionMode?.() || options[0];
}

/** 按目标会话恢复权限模式：历史会话按其最近模式恢复，新会话按新会话保存项恢复；实际变化时返回 true */
export function restoreConversationPermissionMode(
	ctx: PermissionModeStateContext,
	conv?: UniversalConversation | null,
): boolean {
	const options = ctx.driver.permissionModeOptions?.() ?? [];
	if (options.length === 0) return false;
	const target =
		(conv && conv.messages.length > 0 ? resolveConversationPermissionMode(conv, options) : undefined) ??
		resolveNewChatPermissionMode(ctx);
	if (!target || target === ctx.driver.currentPermissionMode?.()) return false;
	ctx.driver.setPermissionMode?.(target);
	return true;
}

/** 引擎侧官方 plan 模式的模式名（ACP `session/set_mode` 的 `modeId="plan"`） */
export const ENGINE_PLAN_MODE = "plan";

/** 引擎是否支持官方 plan 模式：只看驱动自报的权限模式清单，不猜引擎名 */
export function engineSupportsPlanMode(driver: BaseAgentDriver): boolean {
	return (driver.permissionModeOptions?.() ?? []).includes(ENGINE_PLAN_MODE);
}

/** 退出计划模式时回退到哪个模式：优先进入前记住的那个，其次清单里第一个非 plan 选项 */
export function planModeFallback(driver: BaseAgentDriver, previous?: string): string | undefined {
	const options = driver.permissionModeOptions?.() ?? [];
	if (previous && previous !== ENGINE_PLAN_MODE && options.includes(previous)) return previous;
	return options.find((mode) => mode !== ENGINE_PLAN_MODE);
}

export type PlanModeToggleReason = "ok" | "unsupported" | "already-on" | "already-off" | "no-fallback" | "failed";

export interface PlanModeToggleResult {
	ok: boolean;
	/** 切换后的权限模式（失败时是期望值，供提示文案引用） */
	mode?: string;
	persistConv: boolean;
	reason: PlanModeToggleReason;
}

/**
 * 把 `/plan` 映射到引擎官方 plan 模式，而不是 pi-web-ui 应用层的只读工具闸门。
 * 进入前记住原权限模式，退出时优先还原——否则 `/plan off` 会把用户原本的 bypassPermissions
 * 悄悄降成 default，用户下次跑命令才发现权限被收紧了。
 */
export function toggleEnginePlanMode(
	ctx: PermissionModeStateContext,
	enabled: boolean,
	conv: UniversalConversation | undefined,
	isConvStreaming: boolean,
	previousByConv: Map<string, string>,
): PlanModeToggleResult {
	if (!engineSupportsPlanMode(ctx.driver)) {
		return { ok: false, persistConv: false, reason: "unsupported" };
	}
	const key = conv?.id ?? "";
	const current = ctx.driver.currentPermissionMode?.() ?? "";
	if (enabled) {
		if (current === ENGINE_PLAN_MODE) return { ok: false, persistConv: false, reason: "already-on" };
		const previous = planModeFallback(ctx.driver, current);
		const res = applyUserPermissionMode(ctx, ENGINE_PLAN_MODE, conv, isConvStreaming);
		if (res.ok && previous) previousByConv.set(key, previous);
		return {
			ok: res.ok,
			mode: ENGINE_PLAN_MODE,
			persistConv: res.persistConv,
			reason: res.ok ? "ok" : "failed",
		};
	}
	if (current !== ENGINE_PLAN_MODE) return { ok: false, persistConv: false, reason: "already-off" };
	const target = planModeFallback(ctx.driver, previousByConv.get(key));
	if (!target) return { ok: false, persistConv: false, reason: "no-fallback" };
	const res = applyUserPermissionMode(ctx, target, conv, isConvStreaming);
	if (res.ok) previousByConv.delete(key);
	return { ok: res.ok, mode: target, persistConv: res.persistConv, reason: res.ok ? "ok" : "failed" };
}

/** 用户主动切换权限模式：空白新会话写入新会话保存项，历史会话仅更新当前会话记录 */
export function applyUserPermissionMode(
	ctx: PermissionModeStateContext,
	mode: string,
	conv: UniversalConversation | undefined,
	isConvStreaming: boolean,
): { ok: boolean; persistConv: boolean } {
	const options = ctx.driver.permissionModeOptions?.() ?? [];
	if (options.length === 0 || !options.includes(mode)) {
		return { ok: false, persistConv: false };
	}
	ctx.driver.setPermissionMode?.(mode);
	const isBlankNewChat = !conv || (conv.messages.length === 0 && !isConvStreaming);
	if (isBlankNewChat) {
		ctx.stateStore?.saveNewChatPermissionMode?.(mode, ctx.engine);
	}
	if (conv) {
		conv.lastPermissionMode = mode;
	}
	return { ok: true, persistConv: Boolean(conv && !isBlankNewChat && !conv.isEphemeral) };
}
