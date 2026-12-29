import type { MouseEvent as ReactMouseEvent } from "react";
import { FiCpu } from "react-icons/fi";
import type { ChatState } from "../chat/chat-types";
import { useHostMetrics, useWsLatencyMs } from "../host-telemetry-store";
import { useT } from "../i18n";
import type { UiSlotEntry } from "../ui-slots";

export interface TelemetryLeafProps {
	entry: UiSlotEntry;
	chat: ChatState;
	onContextMenu: (e: ReactMouseEvent) => void;
}

/** 连接状态叶节点：独立订阅 WS 延迟，心跳更新不穿透顶层 reducer */
export function ConnBarItem({ entry, chat, onContextMenu }: TelemetryLeafProps) {
	const t = useT();
	const storeLatencyMs = useWsLatencyMs();
	const latencyMs = storeLatencyMs ?? chat.latencyMs;
	const custom = entry.labelExplicit ? entry.label : "";
	const withName = (value: string) => (custom ? `${custom} ${value}` : value);
	const connClass = chat.ready || chat.transportSwitching ? "ok" : chat.status === "closed" ? "error" : "busy";
	const connLabel =
		chat.ready || chat.transportSwitching
			? t("connected")
			: chat.status === "closed"
				? t("reconnecting")
				: t("connecting");
	const hasLatency = chat.ready && typeof latencyMs === "number" && Number.isFinite(latencyMs) && latencyMs >= 0;
	const latencyVal = hasLatency ? Math.round(latencyMs as number) : null;
	const latencyText = latencyVal !== null ? `${latencyVal}ms` : null;
	const latencyClass = latencyVal === null ? "" : latencyVal < 100 ? "ok" : latencyVal < 300 ? "mid" : "warn";
	const connTitle = latencyText ? `${connLabel} · ${t("networkLatency")}: ${latencyText}` : connLabel;
	return (
		<span
			className={`bar-item status-item status-conn ${connClass} bar-item-conn`}
			title={connTitle}
			data-tip={connTitle}
			onContextMenu={onContextMenu}
			data-bar-item={entry.id}
		>
			<span className={`status-dot ${connClass}`} />
			<span className="status-conn-label bar-item-text">{withName(connLabel)}</span>
			{latencyText && <span className={`status-latency ${latencyClass}`}>{latencyText}</span>}
		</span>
	);
}

/** 宿主资源叶节点：独立订阅 cpu/内存指标，心跳更新不穿透顶层 reducer */
export function HostMetricsBarItem({ entry, chat, onContextMenu }: TelemetryLeafProps) {
	const t = useT();
	const storeMetrics = useHostMetrics();
	const metrics = storeMetrics ?? chat.hostMetrics;
	if (!metrics) return null;
	const custom = entry.labelExplicit ? entry.label : "";
	const withName = (value: string) => (custom ? `${custom} ${value}` : value);
	const cpu =
		metrics.cpuPercent === null || !Number.isFinite(metrics.cpuPercent) ? "—" : `${Math.round(metrics.cpuPercent)}%`;
	const memory = Number.isFinite(metrics.memoryPercent) ? `${Math.round(metrics.memoryPercent)}%` : "—";
	return (
		<span
			className="bar-item status-item status-host-metrics bar-item-host-metrics"
			title={`${t("hostResourcesTip")}\n${t("hostProcessor")}: ${cpu} · ${t("hostMemory")}: ${memory}`}
			data-tip={`${t("hostResourcesTip")}\n${t("hostProcessor")}: ${cpu} · ${t("hostMemory")}: ${memory}`}
			onContextMenu={onContextMenu}
			data-bar-item={entry.id}
		>
			<FiCpu className="bar-item-icon" />
			<span className="bar-item-text">{withName(`${cpu} · ${memory}`)}</span>
		</span>
	);
}
