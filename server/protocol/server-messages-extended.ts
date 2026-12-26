/** 服务端消息联合（二）：其余扩展回包。 */
import type { UiMessage, UiTurnDiff } from "./base.js";
import type {
	RemoteSshDirItem,
	RemoteSshHostTrustOffer,
	RemoteSshProfileSummary,
	RemoteSshSystemInfo,
	RemoteSshToolsInfo,
} from "./device-remote.js";
import type { UiExtensionInventoryEntry } from "./extensions.js";
import type {
	PlanState,
	UiApprovalCategory,
	UiApprovalHit,
	UiPendingQuestion,
	UiQuestion,
	UiQueuedQuestion,
	UiToolApproval,
} from "./interaction.js";
import type { PluginPanelGroup, UiPluginCatalogEntry, UiPluginInfo, UiPluginUpdateInfo } from "./plugins.js";
import type {
	DshMarketPlugin,
	DshPatchFileInfo,
	DshPermissionOption,
	GoalStatus,
	UiAgentPreset,
	UiPresetCatalogEntry,
	UiPresetImportPreview,
	UiProviderConfig,
	UiSettingsState,
	UpdateItemKind,
} from "./settings.js";
import type {
	BgServer,
	SandboxDiffView,
	SchedulerTaskView,
	ScmBranchEntry,
	ScmCommitEntry,
	ScmFileEntry,
} from "./workspace.js";

export type ServerExtendedMessage =
	| {
			type: "clone_provider_result";
			reqId: number;
			ok: boolean;
			config?: UiProviderConfig;
			configs?: UiProviderConfig[];
			error?: string;
	  }
	| { type: "install_result"; ok: boolean; detail: string }
	| {
			/** #885 T1：扩展统一清单只读查询结果（不改运行时）。 */
			type: "extension_inventory_data";
			reqId: number;
			ok: boolean;
			entries: UiExtensionInventoryEntry[];
			error?: string;
	  }
	| {
			type: "scm_data";
			reqId: number;
			kind: "status" | "history" | "filediff" | "commit" | "commitmsg";
			ok: boolean;
			error?: string;
			notRepo?: boolean;
			repoRoot?: string;
			branch?: string;
			detached?: boolean;
			upstream?: string | null;
			ahead?: number;
			behind?: number;
			upstreamGone?: boolean;
			files?: ScmFileEntry[];
			branches?: ScmBranchEntry[];
			stats?: Record<string, [number, number]>;
			history?: ScmCommitEntry[];
			stagedText?: string;
			worktreeText?: string;
			untracked?: boolean;
			/** 路径在工作区已不存在（已删除文件 / 被移走），两条 diff 均为空 */
			missing?: boolean;
			text?: string;
	  }
	| {
			type: "path_completions";
			completions: { name: string; path: string; type: "dir" | "file" }[];
	  }
	| { type: "widgets"; widgets: { key: string; lines: string[] }[] }
	| { type: "statuses"; statuses: { key: string; text: string | undefined }[] }
	| {
			type: "dialog";
			id: number;
			kind: "select" | "confirm" | "input";
			title: string;
			args: unknown[];
			code?: {
				content: string;
				language?: string;
				hasRisk?: boolean;
			};
	  }
	| { type: "dialog_closed"; id: number }
	| {
			type: "tui_overlay_open";
			id: number;
			title?: string;
			cols: number;
			rows: number;
			initialAnsi?: string;
	  }
	| { type: "tui_overlay_render"; id: number; ansi: string }
	| { type: "tui_overlay_close"; id: number }
	| {
			type: "update_status";
			current: string;
			latest: string | null;
			latestPublishedAt: string | null;
			upToDate: boolean;
			error?: string;
	  }
	| {
			type: "update_status_all";
			items: {
				name: string;
				kind: UpdateItemKind;
				current: string;
				latest: string | null;
				latestPublishedAt?: string | null;
				upToDate: boolean;
				error?: string;
				source?: string;
				pluginId?: string;
				builtin?: boolean;
			}[];
			piSdk?: { running: string; bundledInUse: boolean; newerInstalled: string | null };
	  }
	| { type: "goal_status"; status: GoalStatus }
	| { type: "settings_state"; settings: UiSettingsState }
	| {
			type: "preset_export_result";
			requestId?: string;
			ok: boolean;
			name?: string;
			fileName?: string;
			json?: string;
			error?: string;
	  }
	| {
			type: "preset_import_result";
			requestId?: string;
			ok: boolean;
			dryRun: boolean;
			preview?: UiPresetImportPreview;
			applied?: boolean;
			applyDeferred?: boolean;
			applyError?: string;
			error?: string;
	  }
	| {
			type: "preset_catalog_result";
			requestId?: string;
			ok: boolean;
			entries: UiPresetCatalogEntry[];
			source: string;
			cached: boolean;
			fetchedAt: number;
			error?: string;
	  }
	| {
			type: "preset_share_result";
			requestId?: string;
			ok: boolean;
			method?: "gh" | "api" | "browser";
			url?: string;
			name?: string;
			json?: string;
			error?: string;
	  }
	| { type: "plugins"; plugins: UiPluginInfo[]; epoch: number }
	| { type: "plugin_updates"; updates: UiPluginUpdateInfo[] }
	| { type: "plugin_catalog"; entries: UiPluginCatalogEntry[]; epoch: number }
	| { type: "plugin_data"; pluginId: string; payload: unknown }
	| { type: "plugin_panel_items"; groups: PluginPanelGroup[] }
	| {
			type: "plugin_job";
			jobId: string;
			action: "install" | "update" | "uninstall";
			pluginId: string;
			phase: "start" | "log" | "done";
			line?: string;
			ok?: boolean;
			error?: string;
			output?: string;
	  }
	| {
			type: "plugin_install_inspect_result";
			requestId: string;
			source: string;
			kind: "npm" | "github" | "url" | "path" | "invalid";
			suggestedId: string;
			installed: boolean;
			problem?:
				"invalid-spec" | "already-installed" | "not-found" | "not-a-package" | "not-a-bundle" | "network" | "unknown";
			detail?: string;
			manifest?: { id?: string; name?: string; version?: string; description?: string; permissions?: string[] };
	  }
	| { type: "plugin_path_request"; id: string; pluginId: string; path: string; reason?: string }
	| { type: "plugin_dom_consent_request"; id: string; pluginId: string; from: string }
	| { type: "plugin_grants"; grants: { pluginId: string; paths: string[] }[] }
	| {
			type: "plugin_permission_request";
			id: string;
			pluginId: string;
			family: "net" | "llm";
			hosts?: string[];
			models?: string[];
			reason?: string;
	  }
	| {
			type: "plugin_permissions";
			grants: {
				pluginId: string;
				family: "net" | "llm";
				hosts?: string[];
				models?: string[];
				reason?: string;
				grantedAt: number;
				session?: boolean;
			}[];
	  }
	| { type: "plugin_permission_resolved"; id: string }
	| {
			type: "plugin_catalog_sync_result";
			requestId: string;
			ok: boolean;
			error?: string;
			entries?: UiPluginCatalogEntry[];
			installed?: { id: string; ok: boolean; error?: string }[];
	  }
	| {
			type: "dsh_market_data";
			count: number;
			updated?: string;
			categories: Record<string, { en: string; zh: string }>;
			plugins: DshMarketPlugin[];
	  }
	| { type: "dsh_patches"; patchDir: string; files: DshPatchFileInfo[] }
	| {
			type: "dsh_presets";
			presets: UiAgentPreset[];
			defaultPreset: string;
	  }
	| { type: "dsh_permission"; options: DshPermissionOption[]; defaultPreset: string }
	| { type: "claude_permission"; modes: string[]; current: string }
	| {
			type: "question_pending";
			owner?: string;
			global?: boolean;
			createdAt?: number;
			id: string;
			deadline?: number;
			questions: UiQuestion[];
			conversationId?: string;
			conversationTitle?: string;
	  }
	| {
			type: "tool_approval_pending";
			owner?: string;
			global?: boolean;
			createdAt?: number;
			id: string;
			toolCallId: string;
			toolName: string;
			params: Record<string, unknown> | unknown;
			reason?: string;
			reasonEn?: string;
			category?: UiApprovalCategory;
			hits?: UiApprovalHit[];
			parentTool?: string;
			conversationId?: string;
			conversationTitle?: string;
			scopeless?: boolean;
			disableEdit?: boolean;
	  }
	| { type: "tool_approval_resolved"; id: string; owner?: string; global?: boolean }
	| { type: "global_interactions"; questions: UiPendingQuestion[]; approvals: UiToolApproval[] }
	| {
			type: "plan_updated";
			conversationId?: string;
			plan: PlanState | null;
	  }
	| { type: "question_retracted"; id: string; owner?: string; global?: boolean }
	| { type: "question_queue"; questions: UiQueuedQuestion[] }
	| {
			type: "elsewhere_question";
			owner: string;
			convId: string;
			id: string;
			questions: UiQuestion[];
			conversationTitle?: string;
	  }
	| {
			type: "page_request";
			id: string;
			op: string;
			args?: Record<string, unknown>;
			target?: string;
			timeoutMs: number;
	  }
	| {
			type: "phone_request";
			id: string;
			op: string;
			args?: Record<string, unknown>;
			timeoutMs: number;
	  }
	| { type: "bg_servers"; servers: BgServer[] }
	| { type: "project_scripts"; cwd: string; scripts: Record<string, string>; error?: string }
	| { type: "scheduler_tasks"; tasks: SchedulerTaskView[] }
	| {
			type: "compacted_messages_result";
			compactionMessageId: string;
			conversationId: string;
			messages: UiMessage[];
			error?: string;
	  }
	| {
			type: "turn_diff_result";
			turnId: string;
			conversationId: string;
			turnDiff?: UiTurnDiff;
			error?: string;
	  }
	| {
			type: "earlier_messages";
			conversationId: string;
			messages: UiMessage[];
			historyStart: number;
			historyTotal: number;
			historyGeneration?: string;
			beforeId?: string;
			before?: number;
			resyncRequired?: boolean;
	  }
	| {
			type: "remote_ssh_probe_result";
			reqId?: string;
			ok: boolean;
			connectionId?: string;
			error?: string;
			/** 连上了但 profile 没落盘（存储文件版本不认识 / 写失败）时的原因；不影响本次连接。 */
			profileSaveError?: string;
			hostTrust?: RemoteSshHostTrustOffer;
			system?: RemoteSshSystemInfo;
			tools?: RemoteSshToolsInfo;
			packageManager?: string;
			suggestedInstall?: string[];
	  }
	| {
			type: "remote_ssh_trust_host_result";
			reqId?: string;
			ok: boolean;
			error?: string;
	  }
	| {
			type: "remote_ssh_list_dir_result";
			reqId?: string;
			ok: boolean;
			connectionId: string;
			path: string;
			parentPath?: string | null;
			items: RemoteSshDirItem[];
			error?: string;
	  }
	| {
			type: "remote_ssh_install_result";
			reqId?: string;
			ok: boolean;
			connectionId: string;
			tool: string;
			output?: string;
			error?: string;
	  }
	| {
			type: "remote_ssh_profiles_result";
			reqId?: string;
			profiles: RemoteSshProfileSummary[];
			/** 存储文件版本不认识 / 读不出时，列表是只读视图，这里说明原因。 */
			error?: string;
	  }
	| {
			type: "transition_progress";
			kind: "cwd" | "session" | "new_chat" | "conversation";
			target: string;
			phase: "fs" | "transcript" | "runtime" | "done" | "error";
			progress: number;
			text: string;
			textEn: string;
			totalMessages?: number;
			previewMessages?: UiMessage[];
			conversationId?: string;
			sessionFile?: string;
	  }
	| { type: "sandbox_diff"; diff: SandboxDiffView };
