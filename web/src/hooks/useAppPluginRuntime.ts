import {
	useCallback,
	useMemo,
	useRef,
	useState,
	type Dispatch,
	type MutableRefObject,
	type SetStateAction,
} from "react";
import { useOverlayZIndex } from "../overlay-stack";
import { useAppPluginEvents } from "./useAppPluginEvents";
import {
	useAppPluginHost,
	type PluginDialogState,
	type PluginDirPickerState,
	type PluginModelPickerState,
	type PluginNotifyState,
	type PluginPathConfirmState,
} from "./useAppPluginHost";
import type { LoadedPluginView } from "../plugin-loader";
import type { ViewName } from "../components/BarItem.types";
import type { AppSend } from "../app-globals";
import type { ChatState } from "../chat/chat-types";
import type { Translate } from "../i18n";
import type { UiSlotEntry } from "../ui-slots";

/** 入参全部由 App.tsx 注入：本 hook 不反向依赖入口组件 */
export interface AppPluginRuntimeParams {
	chat: ChatState;
	send: AppSend;
	t: Translate;
	locale: string;
	setView: (view: ViewName) => void;
	/** 槽位表：插件 modal 查找与 contextmenu.file 过滤都依赖它 */
	uiSlots: Record<string, UiSlotEntry[]>;
	pushNotice: (level: "info" | "warning" | "error", text: string) => void;
	theme: string | null;
	view: ViewName;
}

export interface AppPluginRuntimeResult {
	/** 已启用插件（按 settings.disabledPlugins 过滤后的同源列表） */
	enabledPlugins: ChatState["plugins"];
	pluginViews: LoadedPluginView[];
	failedPluginViews: string[];
	openModalId: string | null;
	setOpenModalId: Dispatch<SetStateAction<string | null>>;
	openModalEntry: UiSlotEntry | undefined;
	openModalPluginId: string;
	pluginDirPicker: PluginDirPickerState;
	setPluginDirPicker: Dispatch<SetStateAction<PluginDirPickerState>>;
	pluginModelPicker: PluginModelPickerState;
	setPluginModelPicker: Dispatch<SetStateAction<PluginModelPickerState>>;
	pluginPathConfirm: PluginPathConfirmState;
	setPluginPathConfirm: Dispatch<SetStateAction<PluginPathConfirmState>>;
	pluginPathConfirmRef: MutableRefObject<PluginPathConfirmState>;
	pluginDialog: PluginDialogState;
	setPluginDialog: Dispatch<SetStateAction<PluginDialogState>>;
	pluginDialogRef: MutableRefObject<PluginDialogState>;
	pluginDialogSel: number[];
	setPluginDialogSel: Dispatch<SetStateAction<number[]>>;
	pluginDialogInput: string;
	setPluginDialogInput: Dispatch<SetStateAction<string>>;
	pluginNotify: PluginNotifyState;
	setPluginNotify: Dispatch<SetStateAction<PluginNotifyState>>;
	pluginNotifyRef: MutableRefObject<PluginNotifyState>;
	answerPathRequest: (id: string, ok: boolean) => void;
	pendingPathRequest: ChatState["pathRequests"][number] | null;
	answerPermRequest: (id: string, ok: boolean, remember?: boolean) => void;
	pendingPermRequest: ChatState["permRequests"][number] | null;
	permOverlayZIndex: number;
}

/**
 * 插件运行态领域：组合 useAppPluginHost（视图 / 宿主 API / OCR 安装器）与
 * useAppPluginEvents（主题 / 语言 / 视图 / 模型同步），并托管插件弹窗、目录/模型选择器
 * 与路径/权限请求的挂起态。文件预览等宿主桥接仍由 useAppHostBridges 负责，不在此重复。
 */
export function useAppPluginRuntime({
	chat,
	send,
	t,
	locale,
	setView,
	uiSlots,
	pushNotice,
	theme,
	view,
}: AppPluginRuntimeParams): AppPluginRuntimeResult {
	// 已启用插件：UI 槽位、插件视图与宿主桥接共用同一份过滤结果
	const enabledPlugins = useMemo(
		() => chat.plugins.filter((p) => !chat.settings?.disabledPlugins?.includes(p.id)),
		[chat.plugins, chat.settings?.disabledPlugins],
	);

	// 插件路径授权确认浮层的挂起态（state 驱动渲染，ref 供宿主 API 同步判重）
	const [pluginPathConfirm, setPluginPathConfirm] = useState<PluginPathConfirmState>(null);
	const pluginPathConfirmRef = useRef<PluginPathConfirmState>(null);

	// 插件 dialog（select / confirm / input）挂起态
	const [pluginDialog, setPluginDialog] = useState<PluginDialogState>(null);
	const pluginDialogRef = useRef<PluginDialogState>(null);
	const [pluginDialogSel, setPluginDialogSel] = useState<number[]>([]);
	const [pluginDialogInput, setPluginDialogInput] = useState("");

	// 插件 notifyAction 挂起态
	const [pluginNotify, setPluginNotify] = useState<PluginNotifyState>(null);
	const pluginNotifyRef = useRef<PluginNotifyState>(null);

	// 插件视图 / Host API / OCR 安装器等宿主副作用；挂起态 ref/setter 从这里注入
	const {
		pluginViews,
		failedPluginViews,
		openModalId,
		setOpenModalId,
		openModalEntry,
		openModalPluginId,
		pluginDirPicker,
		setPluginDirPicker,
		pluginModelPicker,
		setPluginModelPicker,
	} = useAppPluginHost({
		chat,
		send,
		t,
		locale,
		setView,
		enabledPlugins,
		uiSlots,
		pushNotice,
		pluginPathConfirmRef,
		setPluginPathConfirm,
		pluginDialogRef,
		setPluginDialog,
		setPluginDialogSel,
		setPluginDialogInput,
		pluginNotifyRef,
		setPluginNotify,
	});

	// 插件宿主事件生命周期：主题 / 语言 / 视图 / 模型同步 + 弹窗 Escape / 通知超时
	useAppPluginEvents({
		theme,
		locale,
		view,
		modelProvider: chat.state?.model?.provider,
		modelId: chat.state?.model?.id,
		pluginDialog,
		pluginDialogRef,
		setPluginDialog,
		pluginNotify,
		pluginNotifyRef,
		setPluginNotify,
	});

	// 路径 / 权限请求：已应答的 id 记入集合，避免服务端重放时重复弹层
	const [answeredPathRequests, setAnsweredPathRequests] = useState<Set<string>>(() => new Set());
	const answerPathRequest = useCallback(
		(id: string, ok: boolean) => {
			send({ type: "plugin_path_response", id, ok });
			setAnsweredPathRequests((prev) => new Set(prev).add(id));
		},
		[send],
	);
	const pendingPathRequest = chat.pathRequests.find((r) => !answeredPathRequests.has(r.id)) ?? null;

	const [answeredPermRequests, setAnsweredPermRequests] = useState<Set<string>>(() => new Set());
	const answerPermRequest = useCallback(
		(id: string, ok: boolean, remember = false) => {
			send({ type: "plugin_permission_response", id, ok, ...(remember ? { remember: true } : {}) });
			setAnsweredPermRequests((prev) => new Set(prev).add(id));
		},
		[send],
	);
	const pendingPermRequest = chat.permRequests.find((r) => !answeredPermRequests.has(r.id)) ?? null;

	// 插件授权/路径请求是打断式浮层：层级跟着叠栈走，才能盖住已打开的预览/详情
	const permOverlayZIndex = useOverlayZIndex(!!(pendingPermRequest || pendingPathRequest || pluginPathConfirm));

	return {
		enabledPlugins,
		pluginViews,
		failedPluginViews,
		openModalId,
		setOpenModalId,
		openModalEntry,
		openModalPluginId,
		pluginDirPicker,
		setPluginDirPicker,
		pluginModelPicker,
		setPluginModelPicker,
		pluginPathConfirm,
		setPluginPathConfirm,
		pluginPathConfirmRef,
		pluginDialog,
		setPluginDialog,
		pluginDialogRef,
		pluginDialogSel,
		setPluginDialogSel,
		pluginDialogInput,
		setPluginDialogInput,
		pluginNotify,
		setPluginNotify,
		pluginNotifyRef,
		answerPathRequest,
		pendingPathRequest,
		answerPermRequest,
		pendingPermRequest,
		permOverlayZIndex,
	};
}
