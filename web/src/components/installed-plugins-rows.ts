import type { UiExtensionInfo, UiExtensionInventoryEntry, UiPluginInfo } from "../types";

export type DetailTab = "overview" | "config" | "page" | `page:${string}` | "logs" | "caps" | "load";
export type KindFilter = "all" | "ui" | "pi";
export type Health = "online" | "error" | "warn" | "stopped";

export interface Row {
	uid: string;
	kind: "ui" | "pi";
	name: string;
	icon?: string;
	iconSvg?: string;
	desc: string;
	scope: string;
	version?: string;
	enabled: boolean;
	switchable: boolean;
	health: Health;
	error?: string;
	plugin?: UiPluginInfo;
	extension?: UiExtensionInfo;
	inventory?: UiExtensionInventoryEntry;
	updatable?: boolean;
	jobRunning?: boolean;
}

/** 服务端统一清单 → 行状态灯：有错误原文即红；停用/停止即灰；离线黄；其余绿。 */
export function inventoryHealth(entry?: UiExtensionInventoryEntry): Health {
	if (!entry) return "online";
	if (entry.error || entry.health === "error") return "error";
	if (entry.health === "stopped" || entry.enabled === false) return "stopped";
	if (entry.health === "offline") return "warn";
	return "online";
}
