import type { ReactNode } from "react";
import type { BottomDockTab } from "./BottomDock";
import type { UiSlotEntry } from "../ui-slots";
import type { UiPluginInfo } from "../types";

export interface BottomDockHostTab {
	label: string;
	element: ReactNode;
}

export interface BuildBottomDockTabsParams {
	hostTabs: Record<string, BottomDockHostTab>;
	uiSlots: Record<string, UiSlotEntry[]>;
	enabledPlugins: ReadonlyArray<UiPluginInfo>;
	renderPluginElement: (plugin: UiPluginInfo) => ReactNode;
}

/** 底部面板标签：宿主项（终端）+ 插件 `bottomdock.tabs` 注册项，顺序与显隐统一走 uiSlots。 */
export function buildBottomDockTabs({
	hostTabs,
	uiSlots,
	enabledPlugins,
	renderPluginElement,
}: BuildBottomDockTabsParams): BottomDockTab[] {
	const bottomDockTabs: BottomDockTab[] = [];
	for (const entry of uiSlots["bottomdock.tabs"] ?? []) {
		if (entry.hidden || entry.kind === "divider") continue;
		if (entry.source === "host") {
			const host = hostTabs[entry.id];
			if (host)
				bottomDockTabs.push({
					id: entry.id,
					label: entry.labelExplicit ? entry.label : host.label,
					element: host.element,
				});
			continue;
		}
		const plugin = enabledPlugins.find((p) => p.id === entry.source.slice("plugin:".length));
		if (!plugin) continue;
		bottomDockTabs.push({
			id: entry.id,
			label: entry.label || plugin.name,
			hint: entry.hint || entry.label || plugin.name,
			element: renderPluginElement(plugin),
		});
	}
	return bottomDockTabs;
}
