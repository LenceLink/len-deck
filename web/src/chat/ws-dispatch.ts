import type { ServerMessage } from "../types";
import { logUnknownServerMessage } from "./chat-storage";
import type { WsDispatchContext, WsMessageHandler } from "./ws-dispatch-types";
import { interactionWsHandlers } from "./ws-handlers-interactions";
import { modelWsHandlers } from "./ws-handlers-models";
import { pluginWsHandlers } from "./ws-handlers-plugins";
import { sessionWsHandlers } from "./ws-handlers-session";
import { workspaceWsHandlers } from "./ws-handlers-workspace";

export type { WsDispatchContext } from "./ws-dispatch-types";

const WS_HANDLERS: Record<string, WsMessageHandler> = {
	...sessionWsHandlers,
	...modelWsHandlers,
	...interactionWsHandlers,
	...workspaceWsHandlers,
	...pluginWsHandlers,
};

export function dispatchServerMessage(msg: ServerMessage, ctx: WsDispatchContext): void {
	const handler = WS_HANDLERS[msg.type];
	if (handler) {
		handler(msg, ctx);
		return;
	}
	// 未处理的服务端消息：去抖 debug 一条，不再静默吞掉（issue #980）。
	logUnknownServerMessage(msg.type);
}
