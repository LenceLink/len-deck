/** 客户端消息联合出口：ClientMessage = 核心 ∪ 扩展。 */
import type { ClientCoreMessage } from "./client-messages-core.js";
import type { ClientExtendedMessage } from "./client-messages-extended.js";

export type ClientMessage = ClientCoreMessage | ClientExtendedMessage;
