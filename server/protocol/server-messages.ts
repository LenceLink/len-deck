/** 服务端消息联合出口：ServerMessage = 核心 ∪ 扩展。 */
import type { ServerCoreMessage } from "./server-messages-core.js";
import type { ServerExtendedMessage } from "./server-messages-extended.js";

export type ServerMessage = ServerCoreMessage | ServerExtendedMessage;
