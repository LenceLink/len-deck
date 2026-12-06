import type { ReactNode } from "react";
import { FiChevronDown, FiChevronUp } from "react-icons/fi";
import type { Translate } from "../../i18n";
import type { PluginPanelGroup, PluginPanelItem } from "../../types";
import { PLUGIN_STATUS_KEY } from "./left-panel-utils";

/** 插件运行分组列表用到的 panelSend 回调（点击某一行时派发给宿主） */
export type PluginRunningAction = (group: PluginPanelGroup, item: PluginPanelItem) => void;

export interface LeftPanelPluginRunningProps {
	uiPluginRunning?: PluginPanelGroup[];
	onPluginRunningAction?: PluginRunningAction;
	t: Translate;
}

/**
 * 插件运行分组列表（左栏「运行中」下的插件面板组）。
 * 纯结构抽离：className、事件与原 renderPluginRunning 逐字一致。
 */
export function LeftPanelPluginRunning({ uiPluginRunning, onPluginRunningAction, t }: LeftPanelPluginRunningProps) {
	const groups = uiPluginRunning ?? [];
	if (groups.length === 0) return null;
	return (
		<>
			{groups.map((g) => (
				<div key={`plugin:${g.pluginId}`} className="panel-conv-group lp-plugin-group">
					<div className="panel-conv-group-title" title={g.pluginId}>
						{t("leftPanelPluginGroup")} · {g.pluginName}
					</div>
					{g.items.map((it) => (
						<div key={it.id} className="lp-row lp-plugin-row">
							<button
								type="button"
								className={`session-item lp-plugin-item${it.action ? "" : " is-static"}`}
								title={it.hint ? `${it.title} — ${it.hint}` : it.title}
								onClick={() => onPluginRunningAction?.(g, it)}
							>
								<span className={`lp-plugin-dot st-${it.status}`} title={t(PLUGIN_STATUS_KEY[it.status])} />
								{it.icon ? (
									<span className="lp-plugin-icon" aria-hidden>
										{it.icon}
									</span>
								) : null}
								<span className="session-info">
									<span className="session-title">{it.title}</span>
									{it.hint ? <span className="session-sub">{it.hint}</span> : null}
								</span>
							</button>
						</div>
					))}
				</div>
			))}
		</>
	);
}

export interface LeftPanelSectionHeaderProps {
	title: string;
	collapsed: boolean;
	onToggle: () => void;
	count?: number;
	actions?: ReactNode;
	pluginActions?: ReactNode;
	t: Translate;
}

/**
 * 通用左栏分区标题栏（插件分区使用）。
 * 纯结构抽离：className、事件与原 sectionHeader 逐字一致。
 */
export function LeftPanelSectionHeader({
	title,
	collapsed,
	onToggle,
	count,
	actions,
	pluginActions,
	t,
}: LeftPanelSectionHeaderProps) {
	return (
		<div className="lp-section-header">
			<button
				type="button"
				className="lp-section-title panel-section-title"
				onClick={onToggle}
				title={collapsed ? t("expandSection") : t("collapseSection")}
			>
				<span className="lp-section-title-text">
					{title}
					{count !== undefined ? ` (${count})` : ""}
				</span>
				<span className="lp-section-chevron">{collapsed ? <FiChevronDown /> : <FiChevronUp />}</span>
			</button>
			{actions || pluginActions ? (
				<div className="lp-section-actions">
					{actions}
					{pluginActions}
				</div>
			) : null}
		</div>
	);
}
