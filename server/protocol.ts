/**
 * 协议类型唯一出口：本文件只做纯类型 re-export，实体定义按协议域落在 server/protocol/*.ts。
 * 任何外部模块（含 web/src/types.ts）都必须且只能从这里引用协议类型。
 */
export type * from "./protocol/base.js";
export type * from "./protocol/canvas.js";
export type * from "./protocol/client-messages.js";
export type * from "./protocol/client-messages-core.js";
export type * from "./protocol/client-messages-extended.js";
export type * from "./protocol/device-center.js";
export type * from "./protocol/device-delivery.js";
export type * from "./protocol/device-remote.js";
export type * from "./protocol/device-tasks.js";
export type * from "./protocol/extensions.js";
export type * from "./protocol/interaction.js";
export type * from "./protocol/plugins.js";
export type * from "./protocol/server-messages.js";
export type * from "./protocol/server-messages-core.js";
export type * from "./protocol/server-messages-extended.js";
export type * from "./protocol/settings.js";
export type * from "./protocol/workspace.js";
