import type { ConversationSummary } from "../../types";

/**
 * 左栏行用的对话形状：在 ConversationSummary 上叠加「别处运行」行的扩展字段。
 * 原先定义在 LeftPanel.tsx 内，抽离子组件后提到这里供多个文件复用（纯结构搬运，字段逐字保留）。
 */
export type RowConv = ConversationSummary & {
	elsewhere?: boolean;
	owner?: string;
	convId?: string;
	hasQuestion?: boolean;
	pseudo?: boolean;
	independent?: boolean;
	ownerOffline?: boolean;
	/** 在线外部会话：非运行态也优先排在普通历史会话之前 */
	preferTop?: boolean;
};

/** 历史行关联到的运行中对话信息（原先为 LeftPanel.tsx 内的局部 interface）。 */
export interface HistoryRunningInfo {
	conv: RowConv;
	isStreaming: boolean;
	hasQuestion: boolean;
	hasError: boolean;
	error?: string;
}

/** 未读判定入参（与 LeftPanel 内 checkUnread 的参数一致）。 */
export interface UnreadCheckKeys {
	id?: string;
	sessionId?: string;
	sessionFile?: string;
	path?: string;
}
