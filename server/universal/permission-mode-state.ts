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
	try {
		const legacy = ctx.stateStore?.getSettings?.(ctx.clientId)?.claudePermissionMode;
		if (legacy && options.includes(legacy)) return legacy;
	} catch {}
	if ((ctx.engine === "agy-acp" || ctx.engine === "agy" || ctx.engine === "claude") && options.includes("bypassPermissions")) {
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
