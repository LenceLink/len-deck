import { useEffect, type Dispatch, type SetStateAction } from "react";
import { emitPluginHostLocale, emitPluginHostModel, emitPluginHostTheme, emitPluginHostView } from "../plugin-host";
import type { ViewName } from "../components/BarItem.types";

/** 插件 dialog（select / confirm / input）在宿主侧的挂起态 */
export type PluginDialogState = {
	kind: "select" | "confirm" | "input";
	title: string;
	options?: { label: string; description?: string }[];
	multi?: boolean;
	placeholder?: string;
	initial?: string;
	resolve: (v: any) => void;
};

/** 插件 notifyAction 挂起态 */
export type PluginNotifyState = {
	text: string;
	actions: { id: string; label: string }[];
	resolve: (v: string | null) => void;
};

/** 挂起态及其 ref 的配对：ref 供同步判重 / 读取当前挂起项，state 驱动渲染 */
export type PendingRef<T> = { current: T | null };

/**
 * 插件宿主事件生命周期：theme / locale / view / model 同步给插件、
 * 插件 dialog 的 Escape 关闭、notifyAction 的 8s 超时自动关闭。
 * 状态本体（state + ref）仍由 App.tsx 持有并注入，本 hook 不反向依赖入口组件。
 */
export interface AppPluginEventsParams {
	theme: string | null | undefined;
	locale: string;
	view: ViewName;
	/** 当前模型的 provider / id（来自 chat 快照），任一变化都重新同步给插件 */
	modelProvider: string | undefined;
	modelId: string | undefined;
	pluginDialog: PluginDialogState | null;
	pluginDialogRef: PendingRef<PluginDialogState>;
	setPluginDialog: Dispatch<SetStateAction<PluginDialogState | null>>;
	pluginNotify: PluginNotifyState | null;
	pluginNotifyRef: PendingRef<PluginNotifyState>;
	setPluginNotify: Dispatch<SetStateAction<PluginNotifyState | null>>;
}

/** notifyAction 自动关闭超时（ms），与宿主 API 行为保持一致 */
export const PLUGIN_NOTIFY_TIMEOUT_MS = 8000;

export function useAppPluginEvents({
	theme,
	locale,
	view,
	modelProvider,
	modelId,
	pluginDialog,
	pluginDialogRef,
	setPluginDialog,
	pluginNotify,
	pluginNotifyRef,
	setPluginNotify,
}: AppPluginEventsParams): void {
	useEffect(() => {
		try {
			if (typeof emitPluginHostTheme === "function") emitPluginHostTheme(theme ?? "");
		} catch {}
	}, [theme]);
	useEffect(() => {
		try {
			if (typeof emitPluginHostLocale === "function") emitPluginHostLocale(locale);
		} catch {}
	}, [locale]);
	useEffect(() => {
		try {
			if (typeof emitPluginHostView === "function") emitPluginHostView(view);
		} catch {}
	}, [view]);
	useEffect(() => {
		try {
			const mid = modelProvider && modelId ? `${modelProvider}/${modelId}` : null;
			if (typeof emitPluginHostModel === "function") emitPluginHostModel(mid);
		} catch {}
	}, [modelProvider, modelId]);
	// 插件对话框：Escape 关闭并按种类回填“取消”结果
	useEffect(() => {
		if (!pluginDialog) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			const cur = pluginDialogRef.current;
			pluginDialogRef.current = null;
			setPluginDialog(null);
			try {
				if (!cur) return;
				if (cur.kind === "confirm") cur.resolve(false);
				else cur.resolve({ ok: false });
			} catch {}
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [pluginDialog]);
	// 插件通知：超时无人操作视为取消，回填 null
	useEffect(() => {
		if (!pluginNotify) return;
		const timer = setTimeout(() => {
			const cur = pluginNotifyRef.current;
			pluginNotifyRef.current = null;
			setPluginNotify(null);
			try {
				cur?.resolve(null);
			} catch {}
		}, PLUGIN_NOTIFY_TIMEOUT_MS);
		return () => clearTimeout(timer);
	}, [pluginNotify]);
}
