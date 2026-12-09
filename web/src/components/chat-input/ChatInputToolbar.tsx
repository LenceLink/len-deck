// 输入框底部工具按钮栏：附件/模板/模型/思考档/权限/发送按钮、目标靶心、插件槽位与群组工具栏。
// 从 ChatInput.tsx 抽离的展示组件，仅渲染 composer-tools 及其内部节点，动作通过 props 回调主组件。
import { Fragment, useMemo, type MouseEvent, type ReactNode, type RefObject } from "react";
import { FiList, FiSquare, FiPaperclip, FiArrowUp, FiBookOpen, FiMic, FiCamera, FiTarget } from "react-icons/fi";
import { appSend } from "../../app-globals";
import { sendBlockedReason, hasSendableContent } from "../../composer-gate";
import { useT } from "../../i18n";
import { groupByAlign } from "../../ui-slots";
import type { GroupDevice } from "../../device-group-messages";
import type {
	DshPermissionOption,
	ModelInfo,
	ProviderKeyInfo,
	ProviderStatus,
	UiAgentPreset,
	UiState,
} from "../../types";
import type { UiSlotEntry } from "../../ui-slots";
import type { DshPresetInfo } from "../DshPresetBar";
import { ModelThinking } from "../ModelThinking";
import { SystemScreenshotButton } from "../SystemScreenshotButton";
import { ClaudePermissionBar } from "../ClaudePermissionBar";
import { DshPermissionBar } from "../DshPermissionBar";
import { DshPresetBar } from "../DshPresetBar";
import type { ChatInputAttachment } from "./types";

export function ChatInputToolbar({
	streaming,
	goalMode,
	goalToggle,
	connected,
	sessionReady,
	canSteer,
	isModEnter,
	text,
	attachments,
	conversationRefSupported,
	taRef,
	fileInputRef,
	onAbort,
	submit,
	onSubmitPointerDown,
	handleTextChange,
	groupDevices,
	groupPlanOnly,
	setGroupPlanOnly,
	composerActions,
	composerLeading,
	onUiAction,
	openPicker,
	onNotice,
	modelState,
	models,
	modelsLoading,
	onManageModels,
	providerKeys,
	providers,
	defaultModel,
	claudePermCurrent,
	claudePermModes,
	dshPermCurrent,
	dshPermOptions,
	dshPermDefault,
	dshPreset,
	dshPresets,
	dshPresetDefault,
	dshBlank,
	conversationId,
}: {
	streaming: boolean;
	goalMode: boolean;
	goalToggle: ReactNode;
	connected: boolean;
	sessionReady: boolean;
	canSteer: boolean;
	isModEnter: boolean;
	text: string;
	attachments: ChatInputAttachment[];
	conversationRefSupported: boolean;
	taRef: RefObject<HTMLTextAreaElement | null>;
	fileInputRef: RefObject<HTMLInputElement | null>;
	onAbort?: () => void;
	submit: (queue?: boolean) => void;
	onSubmitPointerDown?: () => void;
	handleTextChange: (value: string, cursor: number | null) => void;
	groupDevices?: readonly GroupDevice[];
	groupPlanOnly: boolean;
	setGroupPlanOnly: (updater: (prev: boolean) => boolean) => void;
	composerActions?: UiSlotEntry[];
	composerLeading?: UiSlotEntry[];
	onUiAction?: (item: UiSlotEntry, value?: string) => void;
	openPicker: () => void;
	onNotice: (level: "info" | "warning" | "error", text: string) => void;
	modelState: {
		model: UiState["model"];
		thinkingLevel: UiState["thinkingLevel"];
		availableThinkingLevels: UiState["availableThinkingLevels"];
	} | null;
	models: ModelInfo[];
	modelsLoading: boolean;
	onManageModels: () => void;
	providerKeys: Record<string, ProviderKeyInfo[]>;
	providers?: ProviderStatus[];
	defaultModel?: string | null;
	claudePermCurrent?: string | null;
	claudePermModes?: string[];
	dshPermCurrent?: string | null;
	dshPermOptions?: DshPermissionOption[];
	dshPermDefault?: string;
	dshPreset?: DshPresetInfo | null;
	dshPresets?: UiAgentPreset[];
	dshPresetDefault?: string;
	dshBlank?: boolean;
	conversationId?: string;
}) {
	const t = useT();
	const pluginActions = useMemo(
		() => groupByAlign((composerActions ?? []).filter((it) => it.source !== "host" && !it.hidden)),
		[composerActions],
	);
	const leadingActions = useMemo(
		() => (composerLeading ?? []).filter((it) => it.source !== "host" && !it.hidden),
		[composerLeading],
	);
	const composerWired = composerActions !== undefined;
	const composerGroups = useMemo(
		() => groupByAlign((composerActions ?? []).filter((it) => !it.hidden)),
		[composerActions],
	);
	const renderPluginAction = (it: UiSlotEntry) => {
		if (it.kind === "select" && it.options?.length) {
			const cur = it.options.some((o) => o.value === it.value) ? (it.value as string) : it.options[0]!.value;
			return (
				<select
					key={it.id}
					className="composer-plugin-select"
					title={it.hint || it.label}
					aria-label={it.label}
					value={cur}
					onChange={(e) => onUiAction?.(it, e.target.value)}
				>
					{it.options.map((o) => (
						<option key={o.value} value={o.value}>
							{o.label}
						</option>
					))}
				</select>
			);
		}
		const icon = it.icon === "mic" ? <FiMic /> : it.icon === "camera" ? <FiCamera /> : it.icon || it.label;
		return (
			<button
				key={it.id}
				type="button"
				className="btn composer-plugin-action"
				data-action={it.action}
				data-plugin-slot-id={it.id}
				title={it.hint || it.label}
				aria-label={it.label}
				onClick={() => onUiAction?.(it)}
			>
				{icon}
			</button>
		);
	};

	const sendBlock = sendBlockedReason({ attachments, conversationRefSupported });
	const canSubmit =
		sessionReady &&
		!sendBlock &&
		hasSendableContent(text, attachments) &&
		// 目标是一个字符串：目标态下光有附件不算内容（与 submit 的第一道口径一致）。
		!(goalMode && !text.trim());
	// 发送/排队/插队按钮按下时保持输入框原有焦点状态：
	// 若键盘已打开（textarea 聚焦），阻止 mousedown 默认失焦使键盘不收起也不闪烁；
	// 若键盘已收起（textarea 未聚焦），不做干预，避免点击按钮后拉起键盘。
	const handleSendActionMouseDown = (e: MouseEvent<HTMLButtonElement>) => {
		if (taRef.current && document.activeElement === taRef.current) {
			e.preventDefault();
		}
	};
	const renderActions = () => (
		<div className="inputbox-actions">
			{streaming && !goalMode ? (
				canSubmit ? (
					<div className={`split-send${!canSteer ? " single" : ""}`}>
						<button
							type="button"
							className="split-queue"
							title={t("supplementTip")}
							aria-label={t("queueFollowTag")}
							onPointerDown={onSubmitPointerDown}
							onMouseDown={handleSendActionMouseDown}
							onClick={() => submit(true)}
						>
							<FiList />
						</button>
						{canSteer && (
							<button
								type="button"
								className="split-steer"
								title={isModEnter ? t("steerTipMod") : t("steerTip")}
								aria-label={t("queueSteerTag")}
								onPointerDown={onSubmitPointerDown}
								onMouseDown={handleSendActionMouseDown}
								onClick={() => submit()}
							>
								<FiArrowUp />
							</button>
						)}
					</div>
				) : (
					<button
						type="button"
						className="btn stop"
						title={t("stopAgent")}
						onClick={() => (onAbort ? onAbort() : appSend({ type: "abort" }))}
					>
						<FiSquare />
					</button>
				)
			) : (
				<button
					type="button"
					className={`btn send${goalMode ? " goal" : ""}`}
					title={
						sendBlock
							? t(sendBlock.key)
							: goalMode
								? t("goalSendTip")
								: !connected
									? t("netDisconnected")
									: !sessionReady
										? t("sessionInitializingNotice")
										: isModEnter
											? t("sendTipMod")
											: t("sendTip")
					}
					disabled={!canSubmit}
					onPointerDown={onSubmitPointerDown}
					onMouseDown={handleSendActionMouseDown}
					onClick={() => submit()}
				>
					{goalMode ? <FiTarget /> : <FiArrowUp />}
				</button>
			)}
		</div>
	);
	const composerHostNodes: Record<string, ReactNode> = {
		"host:composer-upload": (
			<button
				type="button"
				className="btn attach-img"
				title={t("uploadFile")}
				disabled={!connected}
				onClick={() => fileInputRef.current?.click()}
			>
				<FiPaperclip />
			</button>
		),
		"host:composer-screenshot": <SystemScreenshotButton onNotice={onNotice} />,
		"host:composer-templates": (
			<button type="button" className="btn tpl-open" title={t("tpl.openPicker")} onClick={openPicker}>
				<FiBookOpen />
			</button>
		),
		"host:composer-model": (
			<ModelThinking
				only="model"
				state={modelState}
				models={models}
				modelsLoading={modelsLoading}
				onManageModels={onManageModels}
				providerKeys={providerKeys}
				providers={providers}
				defaultModel={defaultModel}
				compact
			/>
		),
		"host:composer-thinking": (
			<ModelThinking
				only="thinking"
				state={modelState}
				models={models}
				modelsLoading={modelsLoading}
				onManageModels={onManageModels}
				providerKeys={providerKeys}
				compact
			/>
		),
		"host:composer-claude-perm":
			claudePermModes && claudePermModes.length > 0 && claudePermCurrent ? (
				<ClaudePermissionBar compact current={claudePermCurrent} modes={claudePermModes} />
			) : null,
		"host:composer-dsh-perm":
			dshPermOptions && dshPermOptions.length > 0 && dshPermDefault !== undefined ? (
				<DshPermissionBar
					compact
					current={dshPermCurrent ?? null}
					options={dshPermOptions}
					defaultPreset={dshPermDefault}
					conversationId={conversationId ?? ""}
				/>
			) : null,
		"host:composer-dsh-preset":
			dshPresets && dshPresets.length > 0 && dshPresetDefault !== undefined ? (
				<DshPresetBar
					compact
					preset={dshPreset ?? null}
					presets={dshPresets}
					defaultPreset={dshPresetDefault}
					blank={dshBlank ?? false}
					conversationId={conversationId ?? ""}
				/>
			) : null,
		"host:composer-send": renderActions(),
	};
	const renderComposerEntry = (it: UiSlotEntry) => {
		if (it.source === "host") return <Fragment key={it.id}>{composerHostNodes[it.id] ?? null}</Fragment>;
		return renderPluginAction(it);
	};

	return (
		<div className="composer-tools">
			{groupDevices ? (
				<>
					<div className="composer-tools-left">
						<button
							type="button"
							className="btn group-at-btn"
							title={t("chatInputGroupMentionTip")}
							onClick={() => {
								const ta = taRef.current;
								const cur = ta ? ta.selectionStart : text.length;
								const next = text.slice(0, cur) + "@" + text.slice(cur);
								handleTextChange(next, cur + 1);
								ta?.focus();
							}}
						>
							@
						</button>
						<button
							type="button"
							className={`btn group-plan-toggle ${groupPlanOnly ? "active" : ""}`}
							title={t("chatInputGroupTaskPlanModeTip")}
							onClick={() => setGroupPlanOnly((prev) => !prev)}
						>
							<span className="group-plan-icon">📋</span>
							<span className="group-plan-label">{t("chatInputGroupPlanOnly")}</span>
						</button>
					</div>
					<div className="composer-tools-right">{renderActions()}</div>
				</>
			) : composerWired ? (
				<>
					<div className="composer-tools-left">
						{goalToggle}
						{leadingActions.map(renderPluginAction)}
						{composerGroups.start.map(renderComposerEntry)}
					</div>
					{composerGroups.center.length > 0 && (
						<div className="composer-tools-center">{composerGroups.center.map(renderComposerEntry)}</div>
					)}
					<div className="composer-tools-right">{composerGroups.end.map(renderComposerEntry)}</div>
				</>
			) : (
				<>
					<div className="composer-tools-left">
						{goalToggle}
						{leadingActions.map(renderPluginAction)}
						<button
							type="button"
							className="btn attach-img"
							title={t("uploadFile")}
							disabled={!connected}
							onClick={() => fileInputRef.current?.click()}
						>
							<FiPaperclip />
						</button>
						{pluginActions.start.map(renderPluginAction)}
						<button type="button" className="btn tpl-open" title={t("tpl.openPicker")} onClick={openPicker}>
							<FiBookOpen />
						</button>
						<ModelThinking
							state={modelState}
							models={models}
							modelsLoading={modelsLoading}
							onManageModels={onManageModels}
							providerKeys={providerKeys}
							providers={providers}
							defaultModel={defaultModel}
							compact
						/>
						{dshPermOptions && dshPermOptions.length > 0 && dshPermDefault !== undefined && (
							<DshPermissionBar
								compact
								current={dshPermCurrent ?? null}
								options={dshPermOptions}
								defaultPreset={dshPermDefault}
								conversationId={conversationId ?? ""}
							/>
						)}
						{dshPresets && dshPresets.length > 0 && dshPresetDefault !== undefined && (
							<DshPresetBar
								compact
								preset={dshPreset ?? null}
								presets={dshPresets}
								defaultPreset={dshPresetDefault}
								blank={dshBlank ?? false}
								conversationId={conversationId ?? ""}
							/>
						)}
					</div>
					{pluginActions.center.length > 0 && (
						<div className="composer-tools-center">{pluginActions.center.map(renderPluginAction)}</div>
					)}
					<div className="composer-tools-right">
						{pluginActions.end.map(renderPluginAction)}
						{renderActions()}
					</div>
				</>
			)}
		</div>
	);
}
