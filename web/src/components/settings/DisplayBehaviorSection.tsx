import { useEffect, useState } from "react";
import { FiPlus, FiX } from "react-icons/fi";
import { isZhLocale, useLocale, useT } from "../../i18n";
import type { UiSettingsState } from "../../types";
import { usePresentAutoOpen, savePresentAutoOpen } from "../../present-settings";
import { useSingleTildeStrikethrough, saveSingleTildeStrikethrough } from "../../markdown-settings";
import { useProjectClickSwitch, saveProjectClickSwitch } from "../../project-click-settings";
import { useProjectOrderManual, saveProjectOrderManual } from "../../project-order-settings";
import { type SendKey, saveSendKeyPref, useEffectiveSendKey } from "../../composer-keys";
import { formatTokenDraft, parseTokenInput } from "../../token-input";
import { HintTip } from "../HintTip";
import { FieldRow, type SettingsPatch, ToggleRow } from "./SettingsShared";

interface DisplayBehaviorSectionProps {
	settings: UiSettingsState;
	qaModels: Array<{ provider: string; id: string; label: string }> | null;
	setPartial: (patch: SettingsPatch) => void;
}

export function DisplayBehaviorSection({ settings, qaModels, setPartial }: DisplayBehaviorSectionProps) {
	const t = useT();
	const locale = useLocale();
	const presentAutoOpen = usePresentAutoOpen();
	const singleTildeStrikethrough = useSingleTildeStrikethrough();
	const projectClickSwitch = useProjectClickSwitch();
	const projectOrderManual = useProjectOrderManual();
	const effectiveSendKey = useEffectiveSendKey();

	const [chatFontSize, setChatFontSize] = useState<number>(() => {
		try {
			return Number(localStorage.getItem("pi-web-ui:chat-font-size")) || 14;
		} catch {
			return 14;
		}
	});
	const [uiFontScalePct, setUiFontScalePct] = useState<number>(() => {
		try {
			return Math.round((Number(localStorage.getItem("pi-web-ui:ui-font-scale")) || 1) * 100);
		} catch {
			return 100;
		}
	});
	const [retryDraft, setRetryDraft] = useState<string>(String(settings?.retryMaxAttempts ?? 6));
	useEffect(() => {
		setRetryDraft(String(settings?.retryMaxAttempts ?? 6));
	}, [settings?.retryMaxAttempts]);
	const [keepRecentDraft, setKeepRecentDraft] = useState<string>(String(settings?.keepRecentMessages ?? 15));
	useEffect(() => {
		setKeepRecentDraft(String(settings?.keepRecentMessages ?? 15));
	}, [settings?.keepRecentMessages]);
	const [agySteerDelayDraft, setAgySteerDelayDraft] = useState<string>(String(settings?.agySteerDelaySec ?? 1.5));
	useEffect(() => {
		setAgySteerDelayDraft(String(settings?.agySteerDelaySec ?? 1.5));
	}, [settings?.agySteerDelaySec]);
	const [softCapDraft, setSoftCapDraft] = useState<string>(
		settings?.softCapTokens && settings.softCapTokens > 0 ? formatTokenDraft(settings.softCapTokens) : "",
	);
	useEffect(() => {
		setSoftCapDraft(
			settings?.softCapTokens && settings.softCapTokens > 0 ? formatTokenDraft(settings.softCapTokens) : "",
		);
	}, [settings?.softCapTokens]);
	const [newCapModel, setNewCapModel] = useState<string>("");
	const [newCapTokens, setNewCapTokens] = useState<string>("");

	const zh = isZhLocale(locale);
	const tm = settings.thinkingTranslateModel ?? "";
	const translateOpts = qaModels ?? settings.subagentModels ?? [];

	return (
		<>
			{(
				[
					["chatUploadMaxMb", 20],
					["workspaceUploadMaxMb", 100],
					["folderUploadMaxMb", 32],
				] as const
			).map(([key, fallback]) => (
				<FieldRow key={key} label={t(key)} tip={t("uploadMaxMbHint")} htmlFor={key}>
					<input
						id={key}
						className="set-input"
						type="number"
						min={1}
						max={100}
						step={1}
						value={settings[key] ?? fallback}
						onChange={(e) => {
							const n = e.target.valueAsNumber;
							if (Number.isInteger(n) && n >= 1 && n <= 100) setPartial({ [key]: n });
						}}
					/>
				</FieldRow>
			))}
			<FieldRow label={t("softCapTokens")} tip={t("softCapHint")} htmlFor="soft-cap-max">
				<input
					id="soft-cap-max"
					className="set-input"
					type="text"
					placeholder={t("softCapOff")}
					value={softCapDraft}
					onChange={(e) => setSoftCapDraft(e.target.value)}
					onBlur={() => {
						const n = parseTokenInput(softCapDraft);
						setSoftCapDraft(formatTokenDraft(n));
						if (n !== (settings.softCapTokens ?? 0)) {
							setPartial({ softCapTokens: n });
						}
					}}
					onKeyDown={(e) => {
						if (e.key === "Enter") (e.target as HTMLInputElement).blur();
					}}
				/>
			</FieldRow>
			<div className="set-section-title">
				{t("softCapByModel")}
				<HintTip text={t("softCapByModelHint")} />
			</div>
			<div className="set-preset-save">
				<input
					className="set-input"
					placeholder={t("softCapModelId")}
					value={newCapModel}
					maxLength={200}
					onChange={(e) => setNewCapModel(e.target.value)}
				/>
				<input
					className="set-input"
					type="text"
					placeholder={t("softCapTokens")}
					value={newCapTokens}
					onChange={(e) => setNewCapTokens(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && newCapModel.trim() && parseTokenInput(newCapTokens) > 0) {
							const n = parseTokenInput(newCapTokens);
							setPartial({
								softCapByModel: {
									...settings.softCapByModel,
									[newCapModel.trim()]: n,
								},
							});
							setNewCapModel("");
							setNewCapTokens("");
						}
					}}
				/>
				<button
					type="button"
					className="set-save-btn"
					disabled={!newCapModel.trim() || parseTokenInput(newCapTokens) <= 0}
					onClick={() => {
						const id = newCapModel.trim();
						const n = parseTokenInput(newCapTokens);
						if (!id || n <= 0) return;
						setPartial({ softCapByModel: { ...settings.softCapByModel, [id]: n } });
						setNewCapModel("");
						setNewCapTokens("");
					}}
				>
					<FiPlus /> {t("softCapAdd")}
				</button>
			</div>
			<div className="set-list">
				{Object.entries(settings.softCapByModel).map(([model, cap]) => (
					<div className="set-row" key={model}>
						<span className="set-row-name">{model}</span>
						<input
							className="set-input"
							type="text"
							defaultValue={formatTokenDraft(cap)}
							key={`${model}:${cap}`}
							onBlur={(e) => {
								const n = parseTokenInput(e.target.value);
								e.target.value = formatTokenDraft(n);
								const next = { ...settings.softCapByModel };
								if (n > 0) next[model] = n;
								else delete next[model];
								setPartial({ softCapByModel: next });
							}}
							onKeyDown={(e) => {
								if (e.key === "Enter") (e.target as HTMLInputElement).blur();
							}}
						/>
						<button
							type="button"
							className="chip"
							title={t("softCapRemove")}
							onClick={() => {
								const next = { ...settings.softCapByModel };
								delete next[model];
								setPartial({ softCapByModel: next });
							}}
						>
							<FiX /> {t("softCapRemove")}
						</button>
					</div>
				))}
			</div>
			<FieldRow label={t("modelRetryAttempts")} tip={t("modelRetryHint")} htmlFor="model-retry-max">
				<input
					id="model-retry-max"
					className="set-input"
					type="number"
					min={0}
					max={100}
					step={1}
					value={retryDraft}
					onChange={(e) => setRetryDraft(e.target.value)}
					onBlur={() => {
						const n = Math.min(100, Math.max(0, Math.floor(Number(retryDraft) || 0)));
						setRetryDraft(String(n));
						if (n !== settings.retryMaxAttempts) {
							setPartial({ retryMaxAttempts: n });
						}
					}}
					onKeyDown={(e) => {
						if (e.key === "Enter") (e.target as HTMLInputElement).blur();
					}}
				/>
			</FieldRow>
			<ToggleRow
				title={t("steeringDeliverAll")}
				tip={t("steeringDeliverAllDesc")}
				enabled={settings.steeringMode !== "one-at-a-time"}
				onToggle={() =>
					setPartial({
						steeringMode: settings.steeringMode === "one-at-a-time" ? "all" : "one-at-a-time",
					})
				}
			/>
			<ToggleRow
				title={t("followUpDeliverAll")}
				tip={t("followUpDeliverAllDesc")}
				enabled={settings.followUpMode !== "one-at-a-time"}
				onToggle={() =>
					setPartial({
						followUpMode: settings.followUpMode === "one-at-a-time" ? "all" : "one-at-a-time",
					})
				}
			/>
			<ToggleRow
				title={t("thinkingWrap")}
				tip={t("thinkingWrapDesc")}
				enabled={settings.thinkingWrap ?? true}
				onToggle={() => setPartial({ thinkingWrap: !(settings.thinkingWrap ?? true) })}
			/>
			{/* 流式折叠工具：开启时工具执行中展开、结束后自动收起，同时接管 toolsWrap */}
			<ToggleRow
				title={zh ? "流式折叠工具" : "Streaming Tool Collapse"}
				tip={
					zh
						? "开启：执行工具时默认展开，结束后自动收起；关闭：按「完整显示工具」设置决定"
						: "On: auto-expand running tool calls and collapse when finished; Off: follow Show full tools"
				}
				enabled={settings.toolAutoCollapse ?? true}
				onToggle={() => setPartial({ toolAutoCollapse: !(settings.toolAutoCollapse ?? true) })}
			/>
			<ToggleRow
				title={t("toolsWrap")}
				subtitle={
					(settings.toolAutoCollapse ?? true)
						? zh
							? "已开启流式折叠工具，此项暂被覆盖"
							: "Overridden while Streaming Tool Collapse is enabled"
						: undefined
				}
				tip={t("toolsWrapDesc")}
				enabled={settings.toolsWrap ?? true}
				disabled={settings.toolAutoCollapse ?? true}
				onToggle={() => setPartial({ toolsWrap: !(settings.toolsWrap ?? true) })}
			/>
			{/* 合并折叠工作过程：单轮思考链与工具调用收拢为 Working / Worked 状态栏 */}
			<ToggleRow
				title={zh ? "合并折叠工作过程" : "Work Process Folding"}
				tip={
					zh
						? "开启：将单轮思考链与工具调用收拢为 Working / Worked 状态栏（展开后限高滚动）；关闭：按传统卡片平铺展开"
						: "On: collapse thinking & tool calls into a Working / Worked drawer with scrollable max height; Off: show expanded turn messages inline"
				}
				enabled={settings.mergeWorkCluster ?? true}
				onToggle={() => setPartial({ mergeWorkCluster: !(settings.mergeWorkCluster ?? true) })}
			/>
			<FieldRow
				label={zh ? "翻译模型" : "Translation Model"}
				tip={
					zh
						? "指定思考过程翻译与划词翻译使用的模型；未指定时跟随随手问模型，其次当前会话模型"
						: "Model for thinking and selection translation; empty follows Quick Ask or active model"
				}
				htmlFor="thinking-translate-model"
			>
				<select
					id="thinking-translate-model"
					className="set-select"
					value={tm}
					onChange={(e) => setPartial({ thinkingTranslateModel: e.target.value || null })}
				>
					<option value="">{zh ? "跟随随手问模型" : "Follow Quick Ask Model"}</option>
					{tm && !translateOpts.some((m) => `${m.provider}/${m.id}` === tm) && <option value={tm}>{tm}</option>}
					{translateOpts.map((m) => (
						<option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
							{m.label}
						</option>
					))}
				</select>
			</FieldRow>
			<ToggleRow
				title={zh ? "上下文压缩代理 (billion-context)" : "Context Compression Proxy (billion-context)"}
				tip={
					zh
						? "开启：将 agy 与 pi 引擎的模型请求转发至本地 billion-context 代理进行上下文压缩与缓存优化；关闭：直连上游（默认关闭）"
						: "On: route agy and pi model requests through local billion-context proxy for context compression and cache optimization; Off: connect directly (default off)"
				}
				enabled={settings.billionContextEnabled ?? false}
				onToggle={() => setPartial({ billionContextEnabled: !(settings.billionContextEnabled ?? false) })}
			/>
			<ToggleRow
				title={zh ? "生成中发送自动插队（agy Steer）" : "Steer on Send While Streaming (agy)"}
				tip={
					zh
						? "开启后在 agy 生成中发送消息默认走插队注入（延迟期内可撤回，不中断当前生成）；关闭则走普通排队（默认关闭）"
						: "Inject messages mid-turn via agy steer by default while streaming (undoable during delay, no abort); queue for next turn when off (off by default)"
				}
				enabled={settings.agySteerOnSend ?? true}
				onToggle={() => setPartial({ agySteerOnSend: !(settings.agySteerOnSend ?? true) })}
			/>
			<ToggleRow
				title={zh ? "启用 Pi 多端「另一处」同步" : "Enable Pi Multi-Window 'Elsewhere' Sync"}
				tip={
					zh
						? "开启后在不同窗口/设备间显示「另一处/离线」状态并独占会话文件；关闭后可像 agy 一样在多端同时显示并直接打开（默认关闭）"
						: "When on, show 'Elsewhere/Offline' status across windows/devices and lock session files; when off, show and open Pi sessions simultaneously like agy (off by default)"
				}
				enabled={settings.piElsewhereEnabled ?? false}
				onToggle={() => setPartial({ piElsewhereEnabled: !(settings.piElsewhereEnabled ?? false) })}
			/>
			{(settings.agySteerOnSend ?? true) && (
				<FieldRow
					label={zh ? "Steer 延迟发送时间（秒）" : "Steer Send Delay (seconds)"}
					tip={
						zh
							? "开启后，发送的 Steer 消息将在等待该秒数后再注入底层引擎（0–60 秒，默认 1.5 秒；0 为立即发送）"
							: "Wait time in seconds before injecting a steer message into the engine (0–60s, default 1.5s; 0 sends immediately)"
					}
					htmlFor="agy-steer-delay-sec"
				>
					<input
						id="agy-steer-delay-sec"
						className="set-input"
						type="number"
						min={0}
						max={60}
						step={0.1}
						value={agySteerDelayDraft}
						onChange={(e) => {
							const raw = e.target.value;
							setAgySteerDelayDraft(raw);
							if (raw.trim() === "") return;
							const n = Number(raw);
							if (Number.isFinite(n) && n >= 0 && n <= 60) {
								const rounded = Math.round(n * 100) / 100;
								setPartial({ agySteerDelaySec: rounded });
							}
						}}
						onBlur={() => {
							const raw = agySteerDelayDraft.trim();
							const parsed = raw === "" ? 1.5 : Number(raw);
							const clamped = Number.isFinite(parsed) ? Math.round(Math.min(60, Math.max(0, parsed)) * 100) / 100 : 1.5;
							setAgySteerDelayDraft(String(clamped));
							if (clamped !== (settings.agySteerDelaySec ?? 1.5)) {
								setPartial({ agySteerDelaySec: clamped });
							}
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") (e.target as HTMLInputElement).blur();
						}}
					/>
				</FieldRow>
			)}
			<ToggleRow
				title={t("singleTildeStrikethrough")}
				tip={t("singleTildeStrikethroughDesc")}
				enabled={singleTildeStrikethrough}
				onToggle={() => saveSingleTildeStrikethrough(!singleTildeStrikethrough)}
			/>
			<div className="set-field" style={{ marginTop: 8, marginBottom: 8 }}>
				<label className="set-field-label" htmlFor="chat-font-size-range">
					聊天正文字号 / Chat Font Size
				</label>
				<div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 6 }}>
					<input
						id="chat-font-size-range"
						type="range"
						min={10}
						max={28}
						step={0.5}
						value={chatFontSize}
						style={{ flex: 1, accentColor: "var(--accent)" }}
						onChange={(e) => {
							const sz = Number(e.target.value);
							try {
								localStorage.setItem("pi-web-ui:chat-font-size", String(sz));
								document.documentElement.style.setProperty("--chat-font-size", `${sz}px`);
								setChatFontSize(sz);
								window.dispatchEvent(new Event("pi-chat-font-change"));
							} catch {}
						}}
					/>
					<output
						style={{
							width: 56,
							flexShrink: 0,
							textAlign: "right",
							fontSize: 13,
							fontVariantNumeric: "tabular-nums",
							whiteSpace: "nowrap",
						}}
					>
						{chatFontSize}px
					</output>
					<button
						type="button"
						className="token-chip"
						style={{ flexShrink: 0, fontSize: 12 }}
						onClick={() => {
							try {
								localStorage.removeItem("pi-web-ui:chat-font-size");
								document.documentElement.style.removeProperty("--chat-font-size");
								setChatFontSize(14);
								window.dispatchEvent(new Event("pi-chat-font-change"));
							} catch {}
						}}
					>
						重置
					</button>
				</div>
			</div>
			<div className="set-field" style={{ marginTop: 8, marginBottom: 8 }}>
				<label className="set-field-label" htmlFor="ui-font-scale-range">
					全局界面缩放 / UI Scale
				</label>
				<div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 6 }}>
					<input
						id="ui-font-scale-range"
						type="range"
						min={75}
						max={200}
						step={5}
						value={uiFontScalePct}
						style={{ flex: 1, minWidth: 0, accentColor: "var(--accent)" }}
						onChange={(e) => {
							const pct = Number(e.target.value);
							try {
								localStorage.setItem("pi-web-ui:ui-font-scale", String(pct / 100));
								document.documentElement.style.setProperty("--ui-font-scale", String(pct / 100));
								setUiFontScalePct(pct);
								window.dispatchEvent(new Event("pi-chat-font-change"));
							} catch {}
						}}
					/>
					<output
						style={{
							width: 56,
							flexShrink: 0,
							textAlign: "right",
							fontSize: 13,
							fontVariantNumeric: "tabular-nums",
							whiteSpace: "nowrap",
						}}
					>
						{uiFontScalePct}%
					</output>
					<button
						type="button"
						className="token-chip"
						style={{ flexShrink: 0, fontSize: 12 }}
						onClick={() => {
							try {
								localStorage.removeItem("pi-web-ui:ui-font-scale");
								document.documentElement.style.removeProperty("--ui-font-scale");
								setUiFontScalePct(100);
								window.dispatchEvent(new Event("pi-chat-font-change"));
							} catch {}
						}}
					>
						重置
					</button>
				</div>
			</div>
			<ToggleRow
				title={t("toolImages")}
				tip={t("toolImagesDesc")}
				enabled={settings.toolImagesEnabled ?? true}
				onToggle={() => setPartial({ toolImagesEnabled: !(settings.toolImagesEnabled ?? true) })}
			/>
			<FieldRow label={t("keepRecent")} tip={t("keepRecentDesc")} htmlFor="keep-recent">
				<input
					id="keep-recent"
					className="set-input"
					type="number"
					min={5}
					max={100}
					step={1}
					value={keepRecentDraft}
					onChange={(e) => setKeepRecentDraft(e.target.value)}
					onBlur={() => {
						const n = Math.min(100, Math.max(5, Math.floor(Number(keepRecentDraft) || 15)));
						setKeepRecentDraft(String(n));
						if (n !== settings.keepRecentMessages) {
							setPartial({ keepRecentMessages: n });
						}
					}}
					onKeyDown={(e) => {
						if (e.key === "Enter") (e.target as HTMLInputElement).blur();
					}}
				/>
			</FieldRow>
			<ToggleRow
				title={t("reversePagination")}
				tip={t("reversePaginationDesc")}
				enabled={settings.reversePagination ?? false}
				onToggle={() => setPartial({ reversePagination: !(settings.reversePagination ?? false) })}
			/>
			<ToggleRow
				title={t("showForkedParents")}
				tip={t("showForkedParentsDesc")}
				enabled={settings.showForkedParentSessions ?? false}
				onToggle={() => setPartial({ showForkedParentSessions: !(settings.showForkedParentSessions ?? false) })}
			/>
			<ToggleRow
				title={t("retainFinishedConversations")}
				tip={t("retainFinishedConversationsDesc")}
				enabled={settings.retainFinishedConversations ?? false}
				onToggle={() =>
					setPartial({
						retainFinishedConversations: !(settings.retainFinishedConversations ?? false),
					})
				}
			/>
			<ToggleRow
				title={t("openRecentSessionOnProjectSwitch")}
				tip={t("openRecentSessionOnProjectSwitchDesc")}
				enabled={settings.openRecentSessionOnProjectSwitch ?? true}
				onToggle={() =>
					setPartial({
						openRecentSessionOnProjectSwitch: !(settings.openRecentSessionOnProjectSwitch ?? true),
					})
				}
			/>
			<ToggleRow
				title={t("projectClickSwitch")}
				tip={t("projectClickSwitchDesc")}
				enabled={projectClickSwitch}
				onToggle={() => saveProjectClickSwitch(!projectClickSwitch)}
			/>
			<ToggleRow
				title={t("projectOrderManual")}
				tip={t("projectOrderManualDesc")}
				enabled={projectOrderManual}
				onToggle={() => saveProjectOrderManual(!projectOrderManual)}
			/>
			<ToggleRow
				title={t("minimalNewChat")}
				tip={t("minimalNewChatDesc")}
				enabled={settings.minimalNewChat ?? false}
				onToggle={() => setPartial({ minimalNewChat: !(settings.minimalNewChat ?? false) })}
			/>
			<ToggleRow
				title={t("preserveDraftAcrossConversations")}
				tip={t("preserveDraftAcrossConversationsDesc")}
				enabled={settings.preserveDraftAcrossConversations ?? false}
				onToggle={() =>
					setPartial({
						preserveDraftAcrossConversations: !(settings.preserveDraftAcrossConversations ?? false),
					})
				}
			/>
			<FieldRow label={t("sendKeyMode")} tip={t("sendKeyModeDesc")} htmlFor="send-key-mode">
				<select
					id="send-key-mode"
					className="set-select"
					value={effectiveSendKey}
					onChange={(e) => saveSendKeyPref(e.target.value as SendKey)}
				>
					<option value="enter">{t("sendKeyEnter")}</option>
					<option value="mod-enter">{t("sendKeyModEnter")}</option>
				</select>
			</FieldRow>
			<ToggleRow
				title={t("presentAutoOpen")}
				tip={t("presentAutoOpenDesc")}
				enabled={presentAutoOpen}
				onToggle={() => savePresentAutoOpen(!presentAutoOpen)}
			/>
			<ToggleRow
				title={t("parallelReminderEnabled")}
				tip={`${t("parallelReminderEnabledDesc")}\n${t("parallelReminderOffHint")}`}
				enabled={settings.parallelReminderEnabled ?? true}
				onToggle={() => setPartial({ parallelReminderEnabled: !(settings.parallelReminderEnabled ?? true) })}
			/>
			<ToggleRow
				title={t("autoResumeOnRestart")}
				tip={t("autoResumeOnRestartDesc")}
				enabled={settings.autoResumeOnRestart ?? true}
				onToggle={() => setPartial({ autoResumeOnRestart: !(settings.autoResumeOnRestart ?? true) })}
			/>
			<ToggleRow
				title={t("devNoCache")}
				tip={t("devNoCacheDesc")}
				enabled={settings.devNoCache ?? true}
				onToggle={() => setPartial({ devNoCache: !(settings.devNoCache ?? true) })}
			/>
			<ToggleRow
				title={t("autoReload")}
				tip={t("autoReloadDesc")}
				enabled={settings.autoReload ?? true}
				onToggle={() => setPartial({ autoReload: !(settings.autoReload ?? true) })}
			/>
		</>
	);
}
