import { useCallback, useEffect, useMemo, useRef } from "react";
import { ensurePluginViewLoaded } from "../plugin-loader";
import { triggerPluginUiAction } from "../plugin-host";
import { isMessageBeforeCompaction, openRollbackDialog } from "../rollback-state";
import { buildUiSlots, withPluginViewItems, type UiDiagnostic, type UiSlotEntry, type UiSlotId } from "../ui-slots";
import type { ViewName } from "../components/BarItem.types";
import type { AppSend } from "../app-globals";
import type { ChatState } from "../chat/chat-types";
import type { Translate } from "../i18n";

/** 槽位动作目标：消息 / 文件等宿主对象，原样透传给插件动作处理器 */
export type UiSlotActionTarget = { id: string; kind?: string; label?: string };

/** 入参全部由 App.tsx 注入：本 hook 不反向依赖入口组件 */
export interface AppUiSlotsParams {
	chat: ChatState;
	locale: string;
	t: Translate;
	send: AppSend;
	setView: (view: ViewName) => void;
	pushNotice: (level: "info" | "warning" | "error", text: string) => void;
}

export interface AppUiSlotsResult {
	uiSlots: Record<UiSlotId, UiSlotEntry[]>;
	uiPrimary: UiSlotEntry[];
	uiOverflow: UiSlotEntry[];
	/** 顶栏「更多」菜单排序用的布局序号（含隐藏条目的真实位置）。 */
	uiTopbarRank: ReadonlyMap<string, number>;
	uiLeftSessions: UiSlotEntry[];
	uiLeftProjectsActions: UiSlotEntry[];
	uiLeftProject: UiSlotEntry[];
	uiLeftSections: UiSlotEntry[];
	uiLeftRunning: UiSlotEntry[];
	uiLeftHistory: UiSlotEntry[];
	uiTerminalToolbar: UiSlotEntry[];
	uiScmToolbar: UiSlotEntry[];
	uiGoalbarActions: UiSlotEntry[];
	uiChatHeader: UiSlotEntry[];
	uiChatEmpty: UiSlotEntry[];
	uiFilePreviewToolbar: UiSlotEntry[];
	uiNoticeActions: UiSlotEntry[];
	uiSidebarLeft: UiSlotEntry[];
	uiSidebarRight: UiSlotEntry[];
	onUiAction: (item: UiSlotEntry, value?: string, target?: UiSlotActionTarget) => void;
	onPluginRunningAction: (group: { pluginId: string }, item: { id: string; title: string; action?: string }) => void;
}

/**
 * UI 槽位领域：把插件声明的 UI 条目合并进宿主内置条目，生成各区域投影，
 * 并统一承接槽位点击（宿主动作 / 视图切换 / 插件动作）。
 */
export function useAppUiSlots({ chat, locale, t, send, setView, pushNotice }: AppUiSlotsParams): AppUiSlotsResult {
	// 槽位表 + 诊断：插件条目在 buildUiSlots 内完成校验、排序与布局合并
	const [uiSlots, uiDiagnostics] = useMemo(() => {
		const diagnostics: UiDiagnostic[] = [];
		const slots = buildUiSlots(withPluginViewItems(chat.plugins), {
			locale,
			t: (key: string) => t(key as Parameters<typeof t>[0]),
			disabledPlugins: chat.settings?.disabledPlugins ?? [],
			layout: chat.settings?.uiLayout,
			diagnostics,
		});
		return [slots, diagnostics] as const;
	}, [chat.plugins, chat.settings?.disabledPlugins, chat.settings?.uiLayout, locale, t]);

	// 诊断日志按指纹去重，避免同一批问题每次渲染重复刷控制台
	const lastUiDiagFingerprintRef = useRef("");
	useEffect(() => {
		const fp = uiDiagnostics.map((d) => `${d.level}:${d.pluginId ?? ""}:${d.entryId ?? ""}:${d.message}`).join("\n");
		if (fp === lastUiDiagFingerprintRef.current) return;
		lastUiDiagFingerprintRef.current = fp;
		for (const d of uiDiagnostics) {
			const prefix = `[ui-slot] ${d.pluginId ? `[${d.pluginId}] ` : ""}`;
			if (d.level === "error") {
				console.error(`${prefix}${d.message}`);
			} else if (d.level === "warn") {
				console.warn(`${prefix}${d.message}`);
			} else {
				console.debug(`${prefix}${d.message}`);
			}
		}
	}, [uiDiagnostics]);

	// 各区域投影：默认只暴露未隐藏条目；顶栏 overflow 额外带上被折叠的 primary 项
	const uiPrimary = useMemo(() => uiSlots["topbar.primary"].filter((e) => !e.hidden), [uiSlots]);
	const uiOverflow = useMemo(
		() => [...uiSlots["topbar.primary"].filter((e) => e.hidden), ...uiSlots["topbar.overflow"]],
		[uiSlots],
	);
	// 「更多」菜单的排序序号：直接取未过滤的槽位顺序（隐藏条目仍在它原本的布局位置），
	// 这样隐藏项不会因为被拼到 uiOverflow 末尾而沉底，也不会被顶到最前面。
	const uiTopbarRank = useMemo(() => {
		const rank = new Map<string, number>();
		[...uiSlots["topbar.primary"], ...uiSlots["topbar.overflow"]].forEach((e, i) => {
			if (!rank.has(e.id)) rank.set(e.id, i);
		});
		return rank;
	}, [uiSlots]);
	const uiLeftSessions = useMemo(() => uiSlots["leftpanel.sessions"].filter((e) => !e.hidden), [uiSlots]);
	const uiLeftProjectsActions = useMemo(
		() => uiSlots["leftpanel.projects.actions"].filter((e) => !e.hidden),
		[uiSlots],
	);
	const uiLeftProject = useMemo(() => uiSlots["leftpanel.project"].filter((e) => !e.hidden), [uiSlots]);
	const uiLeftSections = uiSlots["leftpanel.sections"];
	const uiLeftRunning = useMemo(() => uiSlots["leftpanel.running"].filter((e) => !e.hidden), [uiSlots]);
	const uiLeftHistory = useMemo(() => uiSlots["leftpanel.history"].filter((e) => !e.hidden), [uiSlots]);
	const uiTerminalToolbar = useMemo(() => uiSlots["terminal.toolbar"].filter((e) => !e.hidden), [uiSlots]);
	const uiScmToolbar = useMemo(() => uiSlots["scm.toolbar"].filter((e) => !e.hidden), [uiSlots]);
	const uiGoalbarActions = useMemo(() => uiSlots["goalbar.actions"].filter((e) => !e.hidden), [uiSlots]);
	const uiChatHeader = useMemo(() => uiSlots["chat.header"].filter((e) => !e.hidden), [uiSlots]);
	const uiChatEmpty = useMemo(() => uiSlots["chat.empty"].filter((e) => !e.hidden), [uiSlots]);
	const uiFilePreviewToolbar = useMemo(() => uiSlots["file.preview.toolbar"].filter((e) => !e.hidden), [uiSlots]);
	const uiNoticeActions = useMemo(() => uiSlots["notice.actions"].filter((e) => !e.hidden), [uiSlots]);
	const uiSidebarLeft = useMemo(() => uiSlots["sidebar.left"] ?? [], [uiSlots]);
	const uiSidebarRight = useMemo(() => uiSlots["sidebar.right"] ?? [], [uiSlots]);

	// 槽位回调需要同步读取最新 chat 快照（插件动作懒加载 bundle 时用到）
	const chatRef = useRef(chat);
	chatRef.current = chat;
	const loadPluginBundle = useCallback(async (pluginId: string) => {
		const info = chatRef.current.plugins.find((x) => x.id === pluginId);
		if (!info) return false;
		return ensurePluginViewLoaded(info, chatRef.current.pluginsEpoch);
	}, []);

	const onUiAction = useCallback(
		(item: UiSlotEntry, value?: string, target?: UiSlotActionTarget) => {
			// 宿主内置消息动作：分支 / 回滚由 App 直接处理，不派发给插件
			if (item.id === "host:msg-fork") {
				if (target?.id) {
					send({ type: "fork_session", messageId: target.id, position: "before" });
				}
				return;
			}
			if (item.id === "host:msg-rollback") {
				if (target?.id) {
					openRollbackDialog({
						messageId: target.id,
						beforeCompaction: isMessageBeforeCompaction(chatRef.current.state?.messages, target.id),
					});
				}
				return;
			}
			const action = (item.action ?? "").trim();
			if (item.kind === "view" || ((!action || action === "view") && item.source !== "host")) {
				setView((item.view ?? `plugin:${item.source.startsWith("plugin:") ? item.source.slice(7) : ""}`) as ViewName);
				return;
			}
			if (!action) return;
			const pluginId = item.source.startsWith("plugin:") ? item.source.slice(7) : "";
			void triggerPluginUiAction(pluginId, action, item.id, {
				...(value !== undefined ? { value } : {}),
				...(target !== undefined ? { target } : {}),
				loadBundle: loadPluginBundle,
			}).then((handled) => {
				if (!handled) pushNotice("info", t("pluginUiNoHandler"));
			});
		},
		[t, pushNotice, send, setView, loadPluginBundle],
	);

	const onPluginRunningAction = useCallback(
		(group: { pluginId: string }, item: { id: string; title: string; action?: string }) => {
			if (!item.action) return;
			void triggerPluginUiAction(group.pluginId, item.action, item.id, {
				target: { id: item.id, kind: "plugin-running", label: item.title },
				loadBundle: loadPluginBundle,
			}).then((handled) => {
				if (!handled) pushNotice("info", t("pluginUiNoHandler"));
			});
		},
		[t, pushNotice, loadPluginBundle],
	);

	return {
		uiSlots,
		uiPrimary,
		uiOverflow,
		uiTopbarRank,
		uiLeftSessions,
		uiLeftProjectsActions,
		uiLeftProject,
		uiLeftSections,
		uiLeftRunning,
		uiLeftHistory,
		uiTerminalToolbar,
		uiScmToolbar,
		uiGoalbarActions,
		uiChatHeader,
		uiChatEmpty,
		uiFilePreviewToolbar,
		uiNoticeActions,
		uiSidebarLeft,
		uiSidebarRight,
		onUiAction,
		onPluginRunningAction,
	};
}
