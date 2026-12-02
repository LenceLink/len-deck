import { useEffect, useRef, useState } from "react";
import { FiMessageSquare, FiMonitor, FiPlus, FiUpload, FiX } from "react-icons/fi";
import { isZhLocale, useLocale, useT } from "../../i18n";
import type { UiSettingsState } from "../../types";
import {
	useWideChat,
	saveChatWidthSettings,
	useHideModelRow,
	saveHideModelRowSettings,
	useHideQuestionNav,
	saveHideQuestionNavSettings,
} from "../../chat-width-settings";
import { usePresentAutoOpen, savePresentAutoOpen } from "../../present-settings";
import { useSingleTildeStrikethrough, saveSingleTildeStrikethrough } from "../../markdown-settings";
import { useQuietMode, saveQuietModeSettings } from "../../quiet-mode";
import { useProjectClickSwitch, saveProjectClickSwitch } from "../../project-click-settings";
import { useProjectOrderManual, saveProjectOrderManual } from "../../project-order-settings";
import { type SendKey, saveSendKeyPref, useEffectiveSendKey } from "../../composer-keys";
import { useProjectTitle, saveTitleSettings } from "../../title-settings";
import {
	useFaviconSettings,
	saveFaviconSettings,
	PRESET_FAVICON_COLORS,
	DEFAULT_FAVICON_COLOR,
	sanitizeHexColor,
} from "../../favicon-settings";
import { formatTokenDraft, parseTokenInput } from "../../token-input";
import { fileToWallpaperUrl, sanitizeWallpaperUrl, saveWallpaperSettings, useWallpaperSettings } from "../../wallpaper";
import { HintTip } from "../HintTip";
import { FieldRow, type SettingsPatch, ToggleRow } from "./SettingsShared";

export interface DisplayTabProps {
	settings: UiSettingsState;
	isDsh: boolean;
	isPi: boolean;
	qaModels: Array<{ provider: string; id: string; label: string }> | null;
	setPartial: (patch: SettingsPatch) => void;
}

export function DisplayTab({ settings, isDsh, isPi, qaModels, setPartial }: DisplayTabProps) {
	const t = useT();
	const locale = useLocale();
	const wideChat = useWideChat();
	const quietMode = useQuietMode();
	const hideModelRow = useHideModelRow();
	const hideQuestionNav = useHideQuestionNav();
	const presentAutoOpen = usePresentAutoOpen();
	const singleTildeStrikethrough = useSingleTildeStrikethrough();
	const projectClickSwitch = useProjectClickSwitch();
	const projectOrderManual = useProjectOrderManual();
	const projectTitle = useProjectTitle();
	const faviconSettings = useFaviconSettings();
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
	const wallpaper = useWallpaperSettings();
	const [wallpaperDraft, setWallpaperDraft] = useState(wallpaper.url);
	const wallpaperFocus = useRef(false);
	const wallpaperFileRef = useRef<HTMLInputElement>(null);
	const [wallpaperUploading, setWallpaperUploading] = useState(false);
	const [wallpaperUploadError, setWallpaperUploadError] = useState(false);
	useEffect(() => {
		if (!wallpaperFocus.current) setWallpaperDraft(wallpaper.url.startsWith("data:") ? "" : wallpaper.url);
	}, [wallpaper.url]);
	const onPickWallpaperFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
		const file = e.target.files?.[0];
		e.target.value = "";
		if (!file) return;
		setWallpaperUploading(true);
		setWallpaperUploadError(false);
		try {
			const url = await fileToWallpaperUrl(file);
			const clean = url ? sanitizeWallpaperUrl(url) : "";
			if (!clean) {
				setWallpaperUploadError(true);
				return;
			}
			setWallpaperDraft("");
			saveWallpaperSettings({ ...wallpaper, url: clean });
		} finally {
			setWallpaperUploading(false);
		}
	};

	return (
		<>
	<div className="set-section">
		<div className="set-section-title">{t("questionQueueTitle")}</div>
		<FieldRow label={t("questionPresentation")} tip={t("questionPresentationDesc")}>
			<select
				className="set-input"
				value={settings.questionPresentation ?? "queue"}
				onChange={(e) => setPartial({ questionPresentation: e.target.value as "queue" | "all" | "manual" })}
			>
				<option value="queue">{t("questionPresentationQueue")}</option>
				<option value="all">{t("questionPresentationAll")}</option>
				<option value="manual">{t("questionPresentationManual")}</option>
			</select>
		</FieldRow>
		<FieldRow label={t("toolApprovalPresentation")} tip={t("toolApprovalPresentationDesc")}>
			<select
				className="set-input"
				value={settings.toolApprovalPresentation ?? "all"}
				onChange={(e) =>
					setPartial({ toolApprovalPresentation: e.target.value as "queue" | "all" | "manual" })
				}
			>
				<option value="queue">{t("questionPresentationQueue")}</option>
				<option value="all">{t("toolApprovalPresentationAll")}</option>
				<option value="manual">{t("questionPresentationManual")}</option>
			</select>
		</FieldRow>
		<FieldRow label={t("questionTimeoutSeconds")} tip={t("questionTimeoutSecondsDesc")}>
			<input
				className="set-input"
				type="number"
				min={0}
				max={86400}
				step={1}
				value={settings.questionTimeoutSeconds ?? 240}
				onChange={(e) => {
					const value = Number(e.target.value);
					if (Number.isSafeInteger(value) && value >= 0 && value <= 86400)
						setPartial({ questionTimeoutSeconds: value });
				}}
			/>
		</FieldRow>
	</div>
	<div className="set-section">
		<div className="set-section-title">
			<FiMessageSquare className="set-section-icon" />
			{t("settingsMessageDisplay")}
		</div>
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
			title={isZhLocale(locale) ? "流式折叠工具" : "Streaming Tool Collapse"}
			tip={
				isZhLocale(locale)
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
					? isZhLocale(locale)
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
			title={isZhLocale(locale) ? "合并折叠工作过程" : "Work Process Folding"}
			tip={
				isZhLocale(locale)
					? "开启：将单轮思考链与工具调用收拢为 Working / Worked 状态栏（展开后限高滚动）；关闭：按传统卡片平铺展开"
					: "On: collapse thinking & tool calls into a Working / Worked drawer with scrollable max height; Off: show expanded turn messages inline"
			}
			enabled={settings.mergeWorkCluster ?? true}
			onToggle={() => setPartial({ mergeWorkCluster: !(settings.mergeWorkCluster ?? true) })}
		/>
		{/* 翻译模型（思考过程翻译 + 划词翻译共用） */}
		{(() => {
			const zh = isZhLocale(locale);
			const tm = settings.thinkingTranslateModel ?? "";
			const opts = qaModels ?? settings.subagentModels ?? [];
			return (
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
						{tm && !opts.some((m) => `${m.provider}/${m.id}` === tm) && (
							<option value={tm}>{tm}</option>
						)}
						{opts.map((m) => (
							<option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
								{m.label}
							</option>
						))}
					</select>
				</FieldRow>
			);
		})()}
		{/* Antigravity 上下文压缩 (billion-context) */}
		<ToggleRow
			title={
				isZhLocale(locale)
					? "上下文压缩代理 (billion-context)"
					: "Context Compression Proxy (billion-context)"
			}
			tip={
				isZhLocale(locale)
					? "开启：将 agy 与 pi 引擎的模型请求转发至本地 billion-context 代理进行上下文压缩与缓存优化；关闭：直连上游（默认关闭）"
					: "On: route agy and pi model requests through local billion-context proxy for context compression and cache optimization; Off: connect directly (default off)"
			}
			enabled={settings.billionContextEnabled ?? false}
			onToggle={() => setPartial({ billionContextEnabled: !(settings.billionContextEnabled ?? false) })}
		/>
		{/* 审核模式自动通过（紧跟 billionContextEnabled 下方） */}
		<ToggleRow
			title={isZhLocale(locale) ? "审核模式自动通过" : "Auto-Approve in Review Mode"}
			tip={
				isZhLocale(locale)
					? "用于跳过内部的安全检查，加快工具调用速度"
					: "Skip internal safety checks to speed up tool calls"
			}
			enabled={settings.agyReviewAutoApprove ?? false}
			onToggle={() => setPartial({ agyReviewAutoApprove: !(settings.agyReviewAutoApprove ?? false) })}
		/>
		{/* 原生无损回滚（紧跟 agyReviewAutoApprove 下方） */}
		<ToggleRow
			title={isZhLocale(locale) ? "启用 agy 原生回滚（实验性）" : "Enable Native agy Rollback (Experimental)"}
			tip={
				isZhLocale(locale)
					? "开启后编辑/重问消息时调用 agy 原生回滚接口保留前缀缓存；不兼容或失败时将直接报错提示（默认关闭）"
					: "Use native agy rollback on message edit to preserve prefix cache; reports an error directly if incompatible or failed (off by default)"
			}
			enabled={settings.agyNativeRollback ?? false}
			onToggle={() => setPartial({ agyNativeRollback: !(settings.agyNativeRollback ?? false) })}
		/>
		{/* 生成中发送自动插队（紧跟 agyNativeRollback 下方） */}
		<ToggleRow
			title={isZhLocale(locale) ? "生成中发送自动插队（agy Steer）" : "Steer on Send While Streaming (agy)"}
			tip={
				isZhLocale(locale)
					? "开启后在 agy 生成中发送消息默认走插队注入（延迟期内可撤回，不中断当前生成）；关闭则走普通排队（默认关闭）"
					: "Inject messages mid-turn via agy steer by default while streaming (undoable during delay, no abort); queue for next turn when off (off by default)"
			}
			enabled={settings.agySteerOnSend ?? false}
			onToggle={() => setPartial({ agySteerOnSend: !(settings.agySteerOnSend ?? false) })}
		/>
		{/* Pi 多端「另一处」独占与同步（默认关闭） */}
		<ToggleRow
			title={isZhLocale(locale) ? "启用 Pi 多端「另一处」同步" : "Enable Pi Multi-Window 'Elsewhere' Sync"}
			tip={
				isZhLocale(locale)
					? "开启后在不同窗口/设备间显示「另一处/离线」状态并独占会话文件；关闭后可像 agy 一样在多端同时显示并直接打开（默认关闭）"
					: "When on, show 'Elsewhere/Offline' status across windows/devices and lock session files; when off, show and open Pi sessions simultaneously like agy (off by default)"
			}
			enabled={settings.piElsewhereEnabled ?? false}
			onToggle={() => setPartial({ piElsewhereEnabled: !(settings.piElsewhereEnabled ?? false) })}
		/>
		{Boolean(settings.agySteerOnSend) && (
			<FieldRow
				label={isZhLocale(locale) ? "Steer 延迟发送时间（秒）" : "Steer Send Delay (seconds)"}
				tip={
					isZhLocale(locale)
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
						const clamped = Number.isFinite(parsed)
							? Math.round(Math.min(60, Math.max(0, parsed)) * 100) / 100
							: 1.5;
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
		{/* 聊天字号设置 */}
		<div className="set-field" style={{ marginTop: 8, marginBottom: 8 }}>
			<label className="set-field-label">聊天字号 / Font Size</label>
			<div className="compose-toolbar" style={{ gap: 6, marginTop: 6, flexWrap: "wrap" }}>
				{[12, 13, 14, 15, 16, 18].map((sz) => {
					const act = chatFontSize === sz;
					return (
						<button
							key={sz}
							type="button"
							className="token-chip"
							style={act ? { borderColor: "var(--accent)", color: "var(--accent)", fontWeight: 600 } : undefined}
							onClick={() => {
								try {
									localStorage.setItem("pi-web-ui:chat-font-size", String(sz));
									document.documentElement.style.setProperty("--chat-font-size", `${sz}px`);
									setChatFontSize(sz);
									window.dispatchEvent(new Event("pi-chat-font-change"));
								} catch {}
							}}
						>
							{sz}px
						</button>
					);
				})}
			</div>
		</div>
		{/* 界面字号缩放设置 */}
		<div className="set-field" style={{ marginTop: 8, marginBottom: 8 }}>
			<label className="set-field-label">界面字号 / UI Font Size</label>
			<div className="compose-toolbar" style={{ gap: 6, marginTop: 6, flexWrap: "wrap" }}>
				{[85, 95, 100, 110, 120, 130].map((pct) => {
					const act = uiFontScalePct === pct;
					return (
						<button
							key={pct}
							type="button"
							className="token-chip"
							style={act ? { borderColor: "var(--accent)", color: "var(--accent)", fontWeight: 600 } : undefined}
							onClick={() => {
								try {
									const sc = pct / 100;
									localStorage.setItem("pi-web-ui:ui-font-scale", String(sc));
									document.documentElement.style.setProperty("--ui-font-scale", String(sc));
									setUiFontScalePct(pct);
									window.dispatchEvent(new Event("pi-chat-font-change"));
								} catch {}
							}}
						>
							{pct}%
						</button>
					);
				})}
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
			onToggle={() =>
				setPartial({ showForkedParentSessions: !(settings.showForkedParentSessions ?? false) })
			}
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
		/>{" "}
		<ToggleRow
			title={t("projectOrderManual")}
			tip={t("projectOrderManualDesc")}
			enabled={projectOrderManual}
			onToggle={() => saveProjectOrderManual(!projectOrderManual)}
		/>{" "}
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
		<hr className="set-sep" />
		<ToggleRow
			title={t("wideChat")}
			tip={t("wideChatDesc")}
			enabled={wideChat}
			onToggle={() => saveChatWidthSettings({ wide: !wideChat })}
		/>
		<ToggleRow
			title={t("hideModelRow")}
			tip={t("hideModelRowDesc")}
			enabled={hideModelRow}
			onToggle={() => saveHideModelRowSettings({ hide: !hideModelRow })}
		/>
		<ToggleRow
			title={t("hideQuestionNav")}
			tip={t("hideQuestionNavDesc")}
			enabled={hideQuestionNav}
			onToggle={() => saveHideQuestionNavSettings({ hide: !hideQuestionNav })}
		/>
		<ToggleRow
			title={t("quietMode")}
			tip={t("quietModeDesc")}
			enabled={quietMode.enabled}
			onToggle={() => saveQuietModeSettings({ ...quietMode, enabled: !quietMode.enabled })}
		/>
		{quietMode.enabled && (
			<FieldRow label={t("quietModeStyle")} htmlFor="quiet-style">
				<select
					id="quiet-style"
					className="set-select"
					value={quietMode.style}
					onChange={(e) =>
						saveQuietModeSettings({ ...quietMode, style: e.target.value === "zero" ? "zero" : "fold" })
					}
				>
					<option value="fold">{t("quietStyleFold")}</option>
					<option value="zero">{t("quietStyleZero")}</option>
				</select>
			</FieldRow>
		)}
		<ToggleRow
			title={t("projectTitle")}
			tip={t("projectTitleDesc")}
			enabled={projectTitle}
			onToggle={() => saveTitleSettings({ projectName: !projectTitle })}
		/>
		<hr className="set-sep" />
		<div className="set-row">
			<div className="set-row-info">
				<div className="set-row-name">
					{t("instanceName")}
					<HintTip text={t("instanceNameDesc")} />
				</div>
				<div style={{ marginTop: "6px" }}>
					<input
						className="set-input"
						style={{ maxWidth: "260px" }}
						placeholder={t("instanceNamePh")}
						value={faviconSettings.instanceName ?? ""}
						maxLength={50}
						spellCheck={false}
						onChange={(e) => saveFaviconSettings({ ...faviconSettings, instanceName: e.target.value })}
					/>
				</div>
			</div>
		</div>
		<div className="set-row">
			<div className="set-row-info">
				<div className="set-row-name">
					{t("faviconColor")}
					<HintTip text={t("faviconColorDesc")} />
				</div>
				<div className="favicon-picker-row">
					<button
						type="button"
						className={`favicon-swatch ${faviconSettings.color === "default" ? "active" : ""}`}
						title={t("themeDefault")}
						onClick={() => saveFaviconSettings({ ...faviconSettings, color: "default" })}
					>
						<span className="favicon-dot" style={{ background: DEFAULT_FAVICON_COLOR }} />
						<span className="favicon-label">{t("themeDefault")}</span>
					</button>
					<button
						type="button"
						className={`favicon-swatch ${faviconSettings.color === "auto" ? "active" : ""}`}
						title={t("faviconColorAuto")}
						onClick={() => saveFaviconSettings({ ...faviconSettings, color: "auto" })}
					>
						<span className="favicon-dot favicon-dot-auto" />
						<span className="favicon-label">{t("faviconColorAuto")}</span>
					</button>
					{PRESET_FAVICON_COLORS.filter((p) => p.id !== "violet").map((preset) => (
						<button
							key={preset.id}
							type="button"
							className={`favicon-swatch ${faviconSettings.color === preset.id ? "active" : ""}`}
							title={preset.hex}
							onClick={() => saveFaviconSettings({ ...faviconSettings, color: preset.id })}
						>
							<span className="favicon-dot" style={{ background: preset.hex }} />
						</button>
					))}
					<div className="favicon-custom-wrap">
						<input
							type="color"
							className="favicon-color-input"
							value={sanitizeHexColor(faviconSettings.customHex) || "#3b82f6"}
							title={t("customColor")}
							onChange={(e) =>
								saveFaviconSettings({
									...faviconSettings,
									color: "custom",
									customHex: e.target.value,
								})
							}
						/>
					</div>
				</div>
			</div>
		</div>
		<hr className="set-sep" />
		<div className="set-row">
			<div className="set-row-info">
				<div className="set-row-name">
					{t("wallpaperTitle")}
					<HintTip text={t("wallpaperDesc")} />
				</div>
				<div className="wallpaper-url-row">
					<input
						className="set-input wallpaper-url"
						placeholder={t("wallpaperUrlPh")}
						value={wallpaperDraft}
						maxLength={2000}
						spellCheck={false}
						onFocus={() => {
							wallpaperFocus.current = true;
						}}
						onChange={(e) => setWallpaperDraft(e.target.value)}
						onBlur={() => {
							wallpaperFocus.current = false;
							if (!wallpaperDraft.trim() && wallpaper.url.startsWith("data:")) {
								setWallpaperDraft("");
								return;
							}
							const url = sanitizeWallpaperUrl(wallpaperDraft);
							setWallpaperDraft(url);
							if (url !== wallpaper.url) saveWallpaperSettings({ ...wallpaper, url });
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") (e.target as HTMLInputElement).blur();
							else if (e.key === "Escape") {
								setWallpaperDraft(wallpaper.url.startsWith("data:") ? "" : wallpaper.url);
								(e.target as HTMLInputElement).blur();
							}
						}}
					/>
					<button
						type="button"
						className="set-save-btn"
						disabled={wallpaperUploading}
						onClick={() => wallpaperFileRef.current?.click()}
					>
						<FiUpload /> {t("wallpaperUpload")}
					</button>
					<input
						ref={wallpaperFileRef}
						type="file"
						accept="image/*"
						hidden
						onChange={onPickWallpaperFile}
					/>
				</div>
				{wallpaperUploadError && <p className="set-hint">{t("wallpaperUploadFailed")}</p>}
				<div className="wallpaper-sliders">
					<label className="wallpaper-slider">
						<span>{t("wallpaperDim")}</span>
						<input
							type="range"
							min={0}
							max={95}
							step={1}
							value={wallpaper.dim}
							onChange={(e) => saveWallpaperSettings({ ...wallpaper, dim: Number(e.target.value) })}
						/>
						<output>{wallpaper.dim}%</output>
					</label>
					<label className="wallpaper-slider">
						<span>{t("wallpaperBlur")}</span>
						<input
							type="range"
							min={0}
							max={24}
							step={1}
							value={wallpaper.blur}
							onChange={(e) => saveWallpaperSettings({ ...wallpaper, blur: Number(e.target.value) })}
						/>
						<output>{wallpaper.blur}px</output>
					</label>
				</div>
			</div>
			{wallpaper.url && (
				<div className="wallpaper-current">
					<img className="wallpaper-preview" src={wallpaper.url} alt="" />
					<button
						type="button"
						className="wallpaper-clear"
						onClick={() => {
							setWallpaperDraft("");
							saveWallpaperSettings({ ...wallpaper, url: "" });
						}}
					>
						{t("wallpaperClear")}
					</button>
				</div>
			)}
		</div>
	</div>
		</>
	);
}
