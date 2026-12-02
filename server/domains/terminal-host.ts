import type { ServerLang } from "../i18n.js";
import type { ServerMessage } from "../protocol.js";
import { TerminalManager } from "../terminals.js";

export interface TerminalReplayItem {
	terminalId: string;
	data: string;
}

export interface TerminalManagerMinimal {
	list(): ReturnType<TerminalManager["list"]>;
	replay(): TerminalReplayItem[];
	has(terminalId: string): boolean;
}

export interface ClientTerminalManagerOptions {
	emit: (msg: ServerMessage) => void;
	onPushTerminals: () => void;
	getCwd: () => string;
	getLang: () => ServerLang;
}

/**
 * 创建客户端作用域（ownerKind="client"）的 TerminalManager，
 * 并统一将 `terminal_list` 广播重定向为聚合推送，避免各引擎重复编写过滤胶水。
 */
export function createClientTerminalManager(options: ClientTerminalManagerOptions): TerminalManager {
	return new TerminalManager(
		(msg) => {
			if (msg.type === "terminal_list") {
				options.onPushTerminals();
				return;
			}
			options.emit(msg);
		},
		options.getCwd,
		options.getLang,
		"client",
	);
}

export interface PushTerminalHostSnapshotOptions {
	emit: (msg: ServerMessage) => void;
	conversationId?: string;
	userTerminals?: TerminalManagerMinimal;
	convTerminals?: TerminalManagerMinimal;
}

/**
 * 统一向客户端推送当前终端列表与客户端/会话双通道历史输出回放。
 */
export function pushTerminalHostSnapshot(options: PushTerminalHostSnapshotOptions): void {
	const userList = options.userTerminals ? options.userTerminals.list() : [];
	const convList = options.convTerminals ? options.convTerminals.list() : [];
	options.emit({
		type: "terminal_list",
		conversationId: options.conversationId,
		terminals: [...userList, ...convList],
	});
	if (options.userTerminals) {
		for (const output of options.userTerminals.replay()) {
			options.emit({
				type: "terminal_output",
				conversationId: options.conversationId,
				ownerKind: "client",
				terminalId: output.terminalId,
				data: output.data,
				reset: true,
			});
		}
	}
	if (options.convTerminals) {
		for (const output of options.convTerminals.replay()) {
			options.emit({
				type: "terminal_output",
				conversationId: options.conversationId,
				ownerKind: "conversation",
				terminalId: output.terminalId,
				data: output.data,
				reset: true,
			});
		}
	}
}

export interface FindTerminalManagerOptions<T extends TerminalManagerMinimal = TerminalManager> {
	terminalId: string;
	conversationId?: string;
	ownerKind?: "client" | "conversation";
	userTerminals?: T;
	activeConvTerminals?: T;
	getConvTerminals: (conversationId?: string) => T | undefined;
	listConvTerminals: () => Iterable<T>;
}

/**
 * 统一跨 client / conversation 作用域查找 `terminalId` 所属的 TerminalManager。
 */
export function findTerminalManagerInHost<T extends TerminalManagerMinimal = TerminalManager>(
	options: FindTerminalManagerOptions<T>,
): T | undefined {
	const { terminalId, conversationId, ownerKind, userTerminals, activeConvTerminals } = options;
	if (ownerKind === "client") {
		return userTerminals?.has(terminalId) ? userTerminals : undefined;
	}
	if (ownerKind === "conversation") {
		const manager = options.getConvTerminals(conversationId);
		return manager?.has(terminalId) ? manager : undefined;
	}
	if (userTerminals?.has(terminalId)) {
		return userTerminals;
	}
	if (conversationId) {
		const convTm = options.getConvTerminals(conversationId);
		if (convTm?.has(terminalId)) return convTm;
	}
	if (activeConvTerminals?.has(terminalId)) {
		return activeConvTerminals;
	}
	for (const tm of options.listConvTerminals()) {
		if (tm.has(terminalId)) return tm;
	}
	return options.getConvTerminals(conversationId);
}
