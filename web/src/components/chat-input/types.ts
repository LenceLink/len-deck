// 输入框相关共享类型（抽离自 ChatInput.tsx，供主组件与 chat-input 子模块复用）。
// 说明：子模块只能向下依赖本文件与 web/src 下的公共模块，禁止反向 import ../ChatInput。
import type {
	DshPermissionOption,
	FileSearchResult,
	GoalStatus,
	ModelInfo,
	ProviderKeyInfo,
	ProviderStatus,
	SlashCommandInfo,
	TextQuote,
	UiAgentPreset,
	UiState,
} from "../../types";
import type { DshPresetInfo } from "../DshPresetBar";

/** 输入框单条附件（图片/文件/引用/页面/画布/终端/会话/引用文本等）。 */
export type ChatInputAttachment = {
	path: string;
	name: string;
	mode?: "inline" | "reference" | "lines" | "page" | "conversation" | "quote" | "canvas" | "terminal";
	quote?: TextQuote;
	terminalId?: string;
	conversationId?: string;
	sessionPath?: string;
	isDir?: boolean;
	lines?: { start: number; end: number };
	imageData?: string;
	mimeType?: string;
	fileData?: string;
	/** 待通过 HTTP 上传的原始大文件对象（点击发送前上传为 `uploadPath`，避免塞进 WS 单帧）。 */
	file?: File;
	/** 已上传到服务端的临时文件路径（由 `/api/chat-upload` 返回）。 */
	uploadPath?: string;
	size?: number;
	key?: string;
};

export interface ChatInputProps {
	groupDevices?: readonly import("../../device-group-messages").GroupDevice[];
	groupReady?: boolean;
	groupPrimaryBotName?: string;
	groupConversationError?: string;
	groupConversations?: readonly import("../../device-group-messages").GroupBotConversation[];
	onGroupSend?: (
		text: string,
		targets: string[],
		conversationId?: string,
		options?: { planOnly?: boolean },
	) => Promise<boolean>;
	onAbort?: () => void;
	composerLeading?: import("../../ui-slots").UiSlotEntry[];
	composerActions?: import("../../ui-slots").UiSlotEntry[];
	onUiAction?: (item: import("../../ui-slots").UiSlotEntry, value?: string) => void;
	streaming: boolean;
	hasMessages: boolean;
	slashCommands: SlashCommandInfo[];
	modelState: {
		model: UiState["model"];
		thinkingLevel: UiState["thinkingLevel"];
		availableThinkingLevels: UiState["availableThinkingLevels"];
	} | null;
	models: ModelInfo[];
	modelsLoading: boolean;
	attachments: ChatInputAttachment[];
	onRemoveAttachment: (path: string) => void;
	onAnnotateImage?: (attachment: ChatInputAttachment, dataUrl: string) => void | Promise<void>;
	onAddImageFiles: (files: File[]) => void;
	onAddLocalFiles: (files: File[]) => void;
	onAddPathAttachment?: (a: {
		path: string;
		name: string;
		mode?: "inline" | "reference" | "lines" | "page" | "canvas";
		isDir?: boolean;
		lines?: { start: number; end: number };
		silent?: boolean;
	}) => void;
	fileSearch?: { reqId: number; ok: boolean; results: FileSearchResult[] } | null;
	onSearchFiles?: (reqId: number, query: string) => void;
	onNotice: (level: "info" | "warning" | "error", text: string) => void;
	onSent: () => void;
	onManageModels: () => void;
	recallDrafts?: { text: string; seq: number }[];
	/** 消费回填草稿后通知父级移除 `seq <= maxSeq` 的已消费项，防止 ChatInput 卸载重挂载时重复回填 */
	onRecallDraftsConsumed?: (maxSeq: number) => void;
	providerKeys: Record<string, ProviderKeyInfo[]>;
	providers?: ProviderStatus[];
	defaultModel?: string | null;
	quickPhrases: string[];
	quickPhrasesEnabled: boolean;
	dshPermCurrent?: string | null;
	claudePermCurrent?: string | null;
	claudePermModes?: string[];
	dshPermOptions?: DshPermissionOption[];
	dshPermDefault?: string;
	dshPreset?: DshPresetInfo | null;
	dshPresets?: UiAgentPreset[];
	dshPresetDefault?: string;
	dshBlank?: boolean;
	conversationId?: string;
	planMode?: boolean;
	sessionDraft?: { text: string; ts: number } | null;
	sessionId?: string;
	preserveDraftAcrossConversations?: boolean;
	agySteerOnSend?: boolean;
	goal?: GoalStatus | null;
	goalModeEnabled?: boolean;
}
