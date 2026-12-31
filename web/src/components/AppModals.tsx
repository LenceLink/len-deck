import { Fragment, Suspense } from "react";
import { lazyWithChunkRecovery as lazy } from "../chunk-recovery";
import { createPortal } from "react-dom";
import { FiRefreshCw } from "react-icons/fi";
import { isDesktopShell } from "../desktop";
import { getClientId } from "../chat/chat-storage";
import { appModalActions, useAppModalState } from "../hooks/useAppModalState";
import { useT } from "../i18n";
import type { SoundSettings } from "../sounds";
import type { TtsSettings } from "../tts";
import type { ClientMessage } from "../types";
import type { UiSlotEntry } from "../ui-slots";
import type { UiSlotActionTarget } from "../hooks/useAppUiSlots";
import { useChatActions, type ChatActions } from "../chat-actions-context";
import type { ChatState } from "../chat/chat-types";
import { AppDialogHost } from "./AppDialog";
import { BannerContainer } from "./BannerContainer";
import { DeferredMount } from "./DeferredMount";
import { DesktopSplitResizer } from "./DesktopSplitResizer";
import type { SettingsTerminalBridge } from "./SettingsModal";
import { resolveVisibleModalItems, type AppModalId } from "./app-modal-registry";
import { ensureModelManagementStyles, ensureQuickAskStyles, ensureSettingsStyles } from "../styles/lazy-css";

const panelCollapsedKey = (side: "left" | "right") => `pi-web-ui:${side}-panel-collapsed`;

const PiSetupModal = lazy(() => import("./PiSetupModal").then((m) => ({ default: m.PiSetupModal })));
const ModelConfigModal = lazy(() =>
	Promise.all([import("./ModelConfigModal"), ensureModelManagementStyles()]).then(([m]) => ({
		default: m.ModelConfigModal,
	})),
);
const DirectoryBrowser = lazy(() => import("./DirectoryBrowser").then((m) => ({ default: m.DirectoryBrowser })));
const SettingsModal = lazy(() =>
	Promise.all([import("./SettingsModal"), ensureSettingsStyles()]).then(([m]) => ({ default: m.SettingsModal })),
);
const BgTasksModal = lazy(() => import("./BgTasksModal").then((m) => ({ default: m.BgTasksModal })));
const SandboxModal = lazy(() => import("./SandboxModal").then((m) => ({ default: m.SandboxModal })));
const TurnReviewDrawer = lazy(() => import("./TurnReviewDrawer").then((m) => ({ default: m.TurnReviewDrawer })));
const ToolDiffDrawer = lazy(() => import("./ToolDiffDrawer").then((m) => ({ default: m.ToolDiffDrawer })));
const ModelPickerModal = lazy(() => import("./ModelPickerModal").then((m) => ({ default: m.ModelPickerModal })));
const RollbackDialog = lazy(() => import("./RollbackDialog").then((m) => ({ default: m.RollbackDialog })));
const ToolInfoDialog = lazy(() => import("./ToolInfoDialog").then((m) => ({ default: m.ToolInfoDialog })));
const ToolInspectorModal = lazy(() => import("./ToolInspectorModal").then((m) => ({ default: m.ToolInspectorModal })));
const PluginModal = lazy(() => import("./PluginModal").then((m) => ({ default: m.PluginModal })));
const TuiOverlayModal = lazy(() => import("./TuiOverlayModal").then((m) => ({ default: m.TuiOverlayModal })));
const GlobalSearchModal = lazy(() => import("./GlobalSearchModal").then((m) => ({ default: m.GlobalSearchModal })));
const DeviceGroupCreateDialog = lazy(() =>
	import("./DeviceGroups").then((m) => ({ default: m.DeviceGroupCreateDialog })),
);
const QuickAskPopover = lazy(() =>
	Promise.all([import("./QuickAskPopover"), ensureQuickAskStyles()]).then(([m]) => ({ default: m.QuickAskPopover })),
);

const NOOP_SEND: ChatActions["send"] = () => {};
const NOOP_UI_ACTION: ChatActions["onUiAction"] = () => {};
const NOOP_OPEN_FILE: ChatActions["openFile"] = () => {};
const NOOP_SET_DRAWER: ChatActions["onOpenPanel"] = () => {};

export interface AppModalsProps {
	chat: ChatState;
	send?: (msg: ClientMessage, context?: any) => boolean | void | Promise<void>;
	terminal: SettingsTerminalBridge;
	sharedReadOnly: boolean;
	isNativeCliConversation: boolean;
	uiSlots: Record<string, UiSlotEntry[]>;
	sound: SoundSettings;
	onSoundChange: (s: SoundSettings) => void;
	tts: TtsSettings;
	onTtsChange: (s: TtsSettings) => void;
	openTerminalDrawer?: () => void;
	onUiAction?: (item: UiSlotEntry, value?: string, target?: UiSlotActionTarget) => void;
	openFile?: (path: string, name: string, startLine?: number, endLine?: number) => void;
	setSearchJump: (jump: { path: string; role: string; timestamp: number } | null) => void;
	setRightCollapsed: (updater: (prev: boolean) => boolean) => void;
	setDrawer?: (drawer: "left" | "right" | null) => void;
	openModalEntry: any;
	openModalPluginId: string | null;
	pluginViews: any[];
	setOpenModalId: (id: string | null) => void;
	pluginDirPicker: {
		initialPath?: string;
		resolve: (res: { ok: boolean; canceled?: boolean; path?: string }) => void;
	} | null;
	setPluginDirPicker: (v: any) => void;
	pluginModelPicker: {
		currentModelId?: string | null;
		resolve: (res: { ok: boolean; canceled?: boolean; modelId?: string; name?: string; provider?: string }) => void;
	} | null;
	setPluginModelPicker: (v: any) => void;
	pendingPermRequest: any;
	pendingPathRequest: any;
	pluginPathConfirm: { path: string; resolve: (ok: boolean) => void } | null;
	pluginPathConfirmRef: { current: any };
	setPluginPathConfirm: (v: any) => void;
	permOverlayZIndex: number;
	answerPermRequest: (id: string, allow: boolean, always?: boolean) => void;
	answerPathRequest: (id: string, allow: boolean) => void;
}

export function AppModals({
	chat,
	send: sendProp,
	terminal,
	sharedReadOnly,
	isNativeCliConversation,
	uiSlots,
	sound,
	onSoundChange,
	tts,
	onTtsChange,
	openTerminalDrawer: openTerminalDrawerProp,
	onUiAction: onUiActionProp,
	openFile: openFileProp,
	setSearchJump,
	setRightCollapsed,
	setDrawer: setDrawerProp,
	openModalEntry,
	openModalPluginId,
	pluginViews,
	setOpenModalId,
	pluginDirPicker,
	setPluginDirPicker,
	pluginModelPicker,
	setPluginModelPicker,
	pendingPermRequest,
	pendingPathRequest,
	pluginPathConfirm,
	pluginPathConfirmRef,
	setPluginPathConfirm,
	permOverlayZIndex,
	answerPermRequest,
	answerPathRequest,
}: AppModalsProps) {
	const actions = useChatActions();
	const send = sendProp ?? actions?.send ?? NOOP_SEND;
	const openTerminalDrawer = openTerminalDrawerProp ?? actions?.openTerminalDrawer;
	const onUiAction = onUiActionProp ?? actions?.onUiAction ?? NOOP_UI_ACTION;
	const openFile = openFileProp ?? actions?.openFile ?? NOOP_OPEN_FILE;
	const setDrawer = setDrawerProp ?? actions?.onOpenPanel ?? NOOP_SET_DRAWER;
	const t = useT();
	const modals = useAppModalState();
	const visibleModalItems = resolveVisibleModalItems({
		modals,
		sharedReadOnly,
		isNativeCliConversation,
		isDesktopShell: isDesktopShell(),
		chatReady: chat.ready,
		piConfigured: chat.state?.piConfigured,
		hasTuiOverlay: Boolean(chat.tuiOverlay),
		hasOpenModalEntry: Boolean(openModalEntry),
		hasPluginDirPicker: Boolean(pluginDirPicker),
		hasPluginModelPicker: Boolean(pluginModelPicker),
	});

	const renderRegistryModal = (id: AppModalId) => {
		switch (id) {
			case "pi-setup":
				return (
					<PiSetupModal
						piConfigured={chat.state?.piConfigured ?? false}
						piAgentInstalled={chat.state?.piAgentInstalled ?? false}
						providers={chat.providers}
						providerOAuthFlows={chat.providerOAuthFlows}
						providerOAuthResults={chat.providerOAuthResults}
						installResult={chat.installResult}
						onClose={appModalActions.dismissSetup}
					/>
				);
			case "model-config":
				return (
					<ModelConfigModal
						providers={chat.modelsConfig}
						providerStatus={chat.providers}
						providerKeys={chat.providerKeys}
						providerOAuthFlows={chat.providerOAuthFlows}
						providerOAuthResults={chat.providerOAuthResults}
						fetchModelsResult={chat.fetchModelsResult}
						testModelConnectionResult={chat.testModelConnectionResult}
						enrichModelsResult={chat.enrichModelsResult}
						enrichModelsProgress={chat.enrichModelsProgress}
						refreshBuiltinResult={chat.refreshBuiltinResult}
						refreshProviderResult={chat.refreshProviderResult}
						appendBuiltinResult={chat.appendBuiltinResult}
						cloneProviderResult={chat.cloneProviderResult}
						defaultModel={chat.defaultModel}
						onClose={() => appModalActions.setManageModelsOpen(false)}
					/>
				);
			case "settings":
				return (
					<SettingsModal
						chat={chat}
						terminal={terminal}
						initialSection={modals.settingsInitialSection}
						onSwitchToTerminal={() => {
							appModalActions.closeSettings();
							openTerminalDrawer?.();
						}}
						onClose={appModalActions.closeSettings}
						onOpenIconEdit={() => appModalActions.setIconEditOpen(true)}
						onOpenManageModels={() => {
							appModalActions.closeSettings();
							appModalActions.setManageModelsOpen(true);
						}}
						sound={sound}
						onSoundChange={onSoundChange}
						tts={tts}
						onTtsChange={onTtsChange}
					/>
				);
			case "bg-tasks":
				return (
					<BgTasksModal
						servers={chat.bgServers}
						projectScripts={chat.projectScripts}
						plugins={chat.plugins}
						epoch={chat.pluginsEpoch}
						send={send}
						onUiAction={onUiAction}
						autoCleanupMin={chat.settings?.bgAutoCleanupMin ?? 0}
						onSwitchConversation={(convId, cwd, engine) => {
							if (engine && engine !== chat.engine) {
								void send({ type: "switch_conversation", id: convId, engine });
								return;
							}
							if (cwd && cwd !== chat.state?.cwd) {
								void send({ type: "set_cwd", path: cwd });
							}
							void send({ type: "switch_conversation", id: convId });
						}}
						onClose={() => appModalActions.setBgTasksOpen(false)}
					/>
				);
			case "tool-info":
				return <ToolInfoDialog />;
			case "tool-inspector":
				return <ToolInspectorModal />;
			case "rollback":
				return <RollbackDialog />;
			case "tui-overlay":
				return chat.tuiOverlay ? <TuiOverlayModal overlay={chat.tuiOverlay} /> : null;
			case "plugin-modal":
				return openModalEntry ? (
					<PluginModal
						entry={openModalEntry}
						pluginView={openModalPluginId ? pluginViews.find((v) => v.info.id === openModalPluginId) : undefined}
						onUiAction={(item, value) => {
							onUiAction(item, value);
							setOpenModalId(null);
						}}
						onClose={() => setOpenModalId(null)}
					/>
				) : null;
			case "global-search":
				return (
					<DeferredMount active={modals.globalSearchOpen}>
						<GlobalSearchModal
							open={modals.globalSearchOpen}
							projects={chat.projects}
							fileSearch={chat.fileSearch}
							sessionSearch={chat.sessionSearch}
							uiContextSearch={uiSlots["contextmenu.search"]}
							quickAskReferenceMenus={chat.settings?.quickAskReferenceMenus !== false}
							onClose={() => appModalActions.setGlobalSearchOpen(false)}
							onSwitchSession={(path, anchors) => {
								void send({ type: "switch_session", path });
								const a = anchors && anchors[0];
								setSearchJump(a ? { path, role: a.role, timestamp: a.timestamp } : null);
							}}
							onSwitchProject={(path) => {
								void send({ type: "set_cwd", path });
							}}
							onPreviewFile={(path, name) => {
								openFile(path, name);
							}}
							onOpenFolder={(path) => {
								appModalActions.setGlobalSearchOpen(false);
								setRightCollapsed((v) => {
									if (v) {
										try {
											localStorage.setItem(panelCollapsedKey("right"), "0");
										} catch {}
									}
									return false;
								});
								setDrawer(null);
								window.setTimeout(() => {
									window.dispatchEvent(new CustomEvent("pi:open-folder", { detail: { path } }));
								}, 0);
							}}
						/>
					</DeferredMount>
				);
			case "plugin-dir-picker":
				return pluginDirPicker ? (
					<DirectoryBrowser
						currentCwd={pluginDirPicker.initialPath || chat.state?.cwd || ""}
						pathCompletions={chat.pathCompletions}
						workspaceRoots={chat.state?.workspaceRoots ?? []}
						onClose={() => {
							pluginDirPicker.resolve({ ok: false, canceled: true });
							setPluginDirPicker(null);
						}}
						onSelectDirectory={(path) => {
							pluginDirPicker.resolve({ ok: true, path });
							setPluginDirPicker(null);
						}}
						onCreateProject={(path) => {
							// 创建后保持弹窗打开，由用户确认选择或手动关闭
							void send({ type: "make_dir", path });
						}}
						mode="project"
						className="project-picker"
						backdropClassName="project-picker-backdrop"
						role="dialog"
						ariaLabel={t("projectPickerTitle")}
					/>
				) : null;
			case "plugin-model-picker":
				return pluginModelPicker ? (
					<ModelPickerModal
						currentModelId={pluginModelPicker.currentModelId ?? undefined}
						models={chat.models}
						modelsLoading={chat.modelsLoading}
						providerKeys={chat.providerKeys}
						providers={chat.providers}
						onManageModels={() => appModalActions.setManageModelsOpen(true)}
						defaultModel={chat.defaultModel}
						onClose={() => {
							pluginModelPicker.resolve({ ok: false, canceled: true });
							setPluginModelPicker(null);
						}}
						onSelect={(modelId, model) => {
							pluginModelPicker.resolve({
								ok: true,
								modelId,
								name: model?.name,
								provider: model?.provider,
							});
							setPluginModelPicker(null);
						}}
					/>
				) : null;
			case "device-group-create":
				return <DeviceGroupCreateDialog onClose={() => appModalActions.setDeviceGroupCreateOpen(false)} />;
		}
	};

	return (
		<>
			{visibleModalItems.map((item) => {
				const content = renderRegistryModal(item.id);
				if (!content) return null;
				return item.suspense ? (
					<Suspense key={item.id} fallback={null}>
						{content}
					</Suspense>
				) : (
					<Fragment key={item.id}>{content}</Fragment>
				);
			})}
			{(pendingPermRequest || pendingPathRequest || pluginPathConfirm) &&
				createPortal(
					<div className="modal-backdrop perm-modal-backdrop" style={{ zIndex: permOverlayZIndex }}>
						{pendingPermRequest && (
							<div className="dialog-inline perm-dialog-card" data-dialog-kind="confirm">
								<div className="dialog-head">
									<span className="dialog-badge">{t("pluginRequest")}</span>
									<span className="dialog-title">{t("pluginPermTitle")}</span>
									<button
										type="button"
										className="dialog-dismiss"
										title={t("cancel")}
										onClick={() => answerPermRequest(pendingPermRequest.id, false)}
									>
										✕
									</button>
								</div>
								<div className="dialog-body">
									{pendingPermRequest.family === "net"
										? t("pluginPermBodyNet")
												.replace("{plugin}", pendingPermRequest.pluginId)
												.replace("{hosts}", (pendingPermRequest.hosts ?? []).join(", "))
										: t("pluginPermBodyLlm")
												.replace("{plugin}", pendingPermRequest.pluginId)
												.replace(
													"{models}",
													(pendingPermRequest.models ?? []).length > 0
														? ` ${(pendingPermRequest.models ?? []).join(", ")}`
														: "",
												)}
									{pendingPermRequest.reason && <div className="dialog-hint">{pendingPermRequest.reason}</div>}
									<div className="dialog-actions">
										<button
											type="button"
											className="btn"
											onClick={() => answerPermRequest(pendingPermRequest.id, false)}
										>
											{t("pluginGrantDeny")}
										</button>
										<button
											type="button"
											className="btn"
											onClick={() => answerPermRequest(pendingPermRequest.id, true)}
										>
											{t("pluginPermOnce")}
										</button>
										<button
											type="button"
											className="btn primary"
											onClick={() => answerPermRequest(pendingPermRequest.id, true, true)}
										>
											{t("pluginPermAlways")}
										</button>
									</div>
								</div>
							</div>
						)}
						{pendingPathRequest && (
							<div className="dialog-inline perm-dialog-card" data-dialog-kind="confirm">
								<div className="dialog-head">
									<span className="dialog-badge">{t("pluginRequest")}</span>
									<span className="dialog-title">{t("pluginGrantRequestTitle")}</span>
									<button
										type="button"
										className="dialog-dismiss"
										title={t("cancel")}
										onClick={() => answerPathRequest(pendingPathRequest.id, false)}
									>
										✕
									</button>
								</div>
								<div className="dialog-body">
									{t("pluginGrantRequestBody")
										.replace("{plugin}", pendingPathRequest.pluginId)
										.replace("{path}", pendingPathRequest.path)}
									{pendingPathRequest.reason && <div className="dialog-hint">{pendingPathRequest.reason}</div>}
									<div className="dialog-actions">
										<button
											type="button"
											className="btn"
											onClick={() => answerPathRequest(pendingPathRequest.id, false)}
										>
											{t("pluginGrantDeny")}
										</button>
										<button
											type="button"
											className="btn primary"
											onClick={() => answerPathRequest(pendingPathRequest.id, true)}
										>
											{t("pluginGrantAllow")}
										</button>
									</div>
								</div>
							</div>
						)}
						{pluginPathConfirm && (
							<div className="dialog-inline perm-dialog-card" data-dialog-kind="confirm">
								<div className="dialog-head">
									<span className="dialog-badge">{t("pluginRequest")}</span>
									<span className="dialog-title">{t("pluginSessionGrantTitle")}</span>
									<button
										type="button"
										className="dialog-dismiss"
										title={t("cancel")}
										onClick={() => {
											pluginPathConfirmRef.current = null;
											pluginPathConfirm.resolve(false);
											setPluginPathConfirm(null);
										}}
									>
										✕
									</button>
								</div>
								<div className="dialog-body">
									{t("pluginSessionGrantBody").replace("{path}", pluginPathConfirm.path)}
									<div className="dialog-actions">
										<button
											type="button"
											className="btn"
											onClick={() => {
												pluginPathConfirmRef.current = null;
												pluginPathConfirm.resolve(false);
												setPluginPathConfirm(null);
											}}
										>
											{t("cancel")}
										</button>
										<button
											type="button"
											className="btn primary"
											onClick={() => {
												pluginPathConfirmRef.current = null;
												pluginPathConfirm.resolve(true);
												setPluginPathConfirm(null);
											}}
										>
											{t("ok")}
										</button>
									</div>
								</div>
							</div>
						)}
					</div>,
					document.body,
				)}
			{!modals.settingsOpen && Object.values(chat.pluginJobs ?? {}).some((j) => j.phase !== "done") && (
				<div
					className="active-plugin-jobs-bar"
					onClick={() => appModalActions.openSettings("plugins")}
					title={t("pluginJobRunning")}
				>
					<FiRefreshCw className="spin" />
					<span className="active-plugin-jobs-title">
						{t("pluginJobRunning")}:{" "}
						{Object.values(chat.pluginJobs ?? {})
							.filter((j) => j.phase !== "done")
							.map((j) => j.pluginId)
							.join(", ")}
					</span>
					{(() => {
						const firstRunning = Object.values(chat.pluginJobs ?? {}).find((j) => j.phase !== "done");
						const lastLine = firstRunning?.lines[firstRunning.lines.length - 1];
						return lastLine ? <span className="active-plugin-jobs-line">{lastLine}</span> : null;
					})()}
				</div>
			)}
			{modals.sandboxModalMode && (
				<Suspense fallback={null}>
					<SandboxModal
						mode={modals.sandboxModalMode}
						currentCwd={chat.state?.cwd}
						currentSandbox={chat.state?.sandbox}
						sandboxDiff={chat.sandboxDiff}
						projects={chat.projects}
						send={send}
						onClose={() => appModalActions.setSandboxModalMode(null)}
					/>
				</Suspense>
			)}
			<Suspense fallback={null}>
				<QuickAskPopover
					settings={chat.settings}
					clientId={getClientId()}
					currentConversation={
						chat.activeConversationId || chat.state?.conversationId
							? {
									kind: "conversation",
									conversationId: chat.activeConversationId || chat.state!.conversationId,
								}
							: undefined
					}
					fallbackModel={chat.state?.model ? `${chat.state.model.provider}/${chat.state.model.id}` : undefined}
				/>
			</Suspense>
			<DesktopSplitResizer />
			<BannerContainer />
			<AppDialogHost />
			<Suspense fallback={null}>
				<TurnReviewDrawer
					turnDiffs={chat.state?.turnDiffs}
					isStreaming={Boolean(chat.state?.isStreaming)}
					readOnly={sharedReadOnly}
				/>
				<ToolDiffDrawer />
			</Suspense>
		</>
	);
}
