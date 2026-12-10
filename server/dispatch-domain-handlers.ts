/**
 * 领域消息处理器薄聚合出口。
 *
 * 具体实现按业务域拆分到 `server/routes/dispatch/*`；本文件只保留原有导出函数签名与返回值，
 * 调用方（`server/index.ts`、`server/routes/ws-dispatch-routes.ts`、单测）继续从原路径导入。
 * 本次拆分为纯结构调整，运行时行为不变。
 */

// 文件 / SCM / 后台服务
export { handleFileMessage, handleScmMessage, handleBgServerMessage } from "./routes/dispatch/dispatch-files.js";

// 模型与 Provider 配置
export { handleModelAndProviderMessage } from "./routes/dispatch/dispatch-models.js";

// 终端 / 原生 CLI
export { handleTerminalMessage } from "./routes/dispatch/dispatch-terminal.js";

// 会话生命周期
export { handleSessionLifecycleMessage } from "./routes/dispatch/dispatch-sessions.js";

// 目标 / 计划与定时任务
export { handlePlanAndGoalMessage, handleScheduleMessage } from "./routes/dispatch/dispatch-plan-schedule.js";

// 设置 / 预设 / DSH 配置
export { handlePresetAndDshMessage, handleSettingsMessage } from "./routes/dispatch/dispatch-settings.js";

// 交互应答
export { handleInteractiveResponseMessage } from "./routes/dispatch/dispatch-interactive.js";

// 远程 SSH
export { handleRemoteSshMessage } from "./routes/dispatch/dispatch-remote-ssh.js";
