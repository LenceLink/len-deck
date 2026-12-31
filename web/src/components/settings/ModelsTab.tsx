import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FiAperture, FiCpu, FiDownload, FiEye, FiEyeOff, FiRefreshCw, FiTerminal, FiTrash2 } from "react-icons/fi";
import { ENGINE_CATALOG } from "../../../../shared/engine-catalog-meta";
import { DEFAULT_HIDDEN_ENGINES } from "../../../../shared/hidden-engines";
import { SUPPORTED_ENGINES } from "../EnginePicker";
import { useT } from "../../i18n";
import type { EngineId, EngineStatus, UiSettingsState } from "../../types";
import { hoverCapable } from "../../tip-position";
import { HoverDetail } from "../HoverDetail";
import { HintTip } from "../HintTip";
import { FieldRow, type SettingsPatch, ToggleRow } from "./SettingsShared";

/** 引擎描述：仅桌面端且文案被 3 行截断时，悬停弹出完整内容。 */
function EngineDesc({ text }: { text: string }) {
	const ref = useRef<HTMLDivElement>(null);
	const [clamped, setClamped] = useState(false);
	const canHover = hoverCapable();
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const measure = () => setClamped(el.scrollHeight > el.clientHeight + 1);
		measure();
		if (typeof ResizeObserver === "undefined") {
			window.addEventListener("resize", measure);
			return () => window.removeEventListener("resize", measure);
		}
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, [text]);
	return (
		<>
			<div ref={ref} className="set-mode-desc">
				{text}
			</div>
			<HoverDetail anchorRef={ref} enabled={canHover && clamped} className="engine-desc-tip">
				{text}
			</HoverDetail>
		</>
	);
}

export interface ModelsTabProps {
	settings: UiSettingsState;
	engine: EngineId | string;
	engines: EngineStatus[];
	isCodex: boolean;
	isClaude: boolean;
	isDsh: boolean;
	setPartial: (patch: SettingsPatch) => void;
	appSend: (msg: any) => void;
	runTerminalCommand: (title: string, command: string) => void;
	onOpenManageModels?: () => void;
}

export function ModelsTab({
	settings,
	engine,
	engines,
	isCodex,
	isClaude,
	isDsh,
	setPartial,
	appSend,
	runTerminalCommand,
	onOpenManageModels,
}: ModelsTabProps) {
	const t = useT();
	const [showHiddenEngines, setShowHiddenEngines] = useState(false);
	const [confirmEngineUninstallId, setConfirmEngineUninstallId] = useState<string | null>(null);
	useEffect(() => {
		// 打开模型/引擎分区期间自动刷新安装状态（含外部终端刚装完的引擎），页面重新可见/聚焦时立即刷新
		const refreshEngines = () => {
			if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
			appSend({ type: "check_engines", force: true });
		};
		refreshEngines();
		const timer = window.setInterval(refreshEngines, 4000);
		window.addEventListener("focus", refreshEngines);
		document.addEventListener("visibilitychange", refreshEngines);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("focus", refreshEngines);
			document.removeEventListener("visibilitychange", refreshEngines);
		};
	}, [appSend]);
	const [engineIdleTimeoutDraft, setEngineIdleTimeoutDraft] = useState<string>(
		String(settings?.engineIdleTimeoutMin ?? 120),
	);
	useEffect(() => {
		setEngineIdleTimeoutDraft(String(settings?.engineIdleTimeoutMin ?? 120));
	}, [settings?.engineIdleTimeoutMin]);
	const [engineKeepCountDraft, setEngineKeepCountDraft] = useState<string>(String(settings?.engineKeepCount ?? 0));
	useEffect(() => {
		setEngineKeepCountDraft(String(settings?.engineKeepCount ?? 0));
	}, [settings?.engineKeepCount]);
	const [agyMagpieUrlDraft, setAgyMagpieUrlDraft] = useState<string>(
		settings?.agyMagpieGatewayUrl || "http://127.0.0.1:3425",
	);
	useEffect(() => {
		setAgyMagpieUrlDraft(settings?.agyMagpieGatewayUrl || "http://127.0.0.1:3425");
	}, [settings?.agyMagpieGatewayUrl]);
	const refreshModelsSoon = () => {
		window.setTimeout(() => {
			appSend({ type: "list_models" });
		}, 150);
	};

	const hiddenEngineList = settings.hiddenEngines ?? DEFAULT_HIDDEN_ENGINES;
	const hiddenEngineSet = new Set(hiddenEngineList);
	const hiddenCount = SUPPORTED_ENGINES.filter((item) => hiddenEngineSet.has(item.id)).length;
	const visibleEngines = showHiddenEngines
		? SUPPORTED_ENGINES
		: SUPPORTED_ENGINES.filter((item) => !hiddenEngineSet.has(item.id));

	return (
		<div className="set-section">
			<div className="set-section-title" style={{ flexWrap: "wrap", gap: 8 }}>
				<FiAperture className="set-section-icon" />
				{t("settingsEngineSection")}
				<HintTip text={t("settingsEngineHint")} />
				<label
					style={{
						marginLeft: "auto",
						display: "inline-flex",
						alignItems: "center",
						gap: 6,
						fontSize: 12,
						fontWeight: 500,
						color: "var(--muted)",
					}}
					title={t("settingsDefaultEngineHint")}
				>
					<span>{t("settingsDefaultEngineLabel")}</span>
					<select
						data-testid="settings-default-engine-select"
						className="set-select"
						style={{ width: "auto", minWidth: 130, height: 26, fontSize: 12, padding: "0 8px" }}
						value={settings.defaultEngine ?? ""}
						onChange={(e) => {
							const nextVal = e.target.value;
							setPartial({ defaultEngine: nextVal ? nextVal : null });
						}}
					>
						<option value="">{t("settingsDefaultEngineSystem")}</option>
						{SUPPORTED_ENGINES.map((item) => {
							const title = t(item.titleKey);
							// 标题已包含徽标（如 AGY (原生) 含 AGY）时不再重复追加 (AGY)
							const label = title === item.badge || title.includes(item.badge) ? title : `${title} (${item.badge})`;
							return (
								<option key={item.id} value={item.id}>
									{label}
								</option>
							);
						})}
					</select>
				</label>
				{hiddenCount > 0 && (
					<button
						type="button"
						data-testid="settings-toggle-hidden-engines"
						className={`set-engine-hidden-toggle${showHiddenEngines ? " active" : ""}`}
						onClick={() => setShowHiddenEngines((v) => !v)}
					>
						{showHiddenEngines ? <FiEyeOff /> : <FiEye />}
						<span>{t("engineShowHidden", { count: hiddenCount })}</span>
					</button>
				)}
			</div>
			<div className="set-mode-row" role="radiogroup" aria-label={t("settingsEngineSection")}>
				{visibleEngines.map((item) => {
					const isSelected = item.id === engine;
					const isHidden = hiddenEngineSet.has(item.id);
					const status = engines.find((e) => e.id === item.id);
					const isInstalled = item.id === "pi" || (status ? status.installed : false);
					const isUpdating = Boolean(status?.updating);
					const isUninstalling = Boolean(status?.uninstalling);
					const hasUpdate = Boolean(isInstalled && status?.hasUpdate && status?.latestVersion);
					const pendingRestart = Boolean(isInstalled && status?.pendingRestart && !hasUpdate && !isUpdating);
					const showUpdate = hasUpdate || isUpdating;
					// 仅 npm 包托管的引擎支持一键卸载（agy 系列 / cursor-acp 无 packageName，需手动卸载）
					const canUninstall = item.id !== "pi" && isInstalled && Boolean(item.packageName);

					const handleToggleHide = (e: React.MouseEvent) => {
						e.stopPropagation();
						if (isHidden) {
							const next = hiddenEngineList.filter((id) => id !== item.id);
							setPartial({ hiddenEngines: next });
						} else if (!isSelected) {
							const next = [...new Set([...hiddenEngineList, item.id])];
							setPartial({ hiddenEngines: next });
						}
					};

					const handleInstall = (e: React.MouseEvent) => {
						e.stopPropagation();
						if (item.installCommand) {
							runTerminalCommand(t("installEngineTabTitle", { name: item.badge }), item.installCommand);
						}
					};

					const handleUpdate = (e: React.MouseEvent) => {
						e.stopPropagation();
						if (isUpdating || isUninstalling) return;
						appSend({ type: "update_engine", engineId: item.id });
					};

					const handleRestartForEngine = (e: React.MouseEvent) => {
						e.stopPropagation();
						appSend({ type: "restart_service" });
					};

					const handleUninstall = (e: React.MouseEvent) => {
						e.stopPropagation();
						if (isUninstalling || isUpdating) return;
						if (isSelected) return;
						if (confirmEngineUninstallId === item.id) {
							setConfirmEngineUninstallId(null);
							appSend({ type: "uninstall_engine", engineId: item.id });
						} else {
							setConfirmEngineUninstallId(item.id);
						}
					};

					return (
						<button
							key={item.id}
							type="button"
							role="radio"
							aria-checked={isSelected}
							data-testid={`engine-switch-${item.id}`}
							title={!isInstalled ? t("engineInstallTip") : undefined}
							className={`set-mode-btn${isSelected ? " active" : ""}${!isInstalled ? " uninstalled" : ""}${isHidden ? " hidden-engine" : ""}`}
							onClick={() => {
								if (!isInstalled) {
									if (item.installCommand) {
										runTerminalCommand(t("installEngineTabTitle", { name: item.badge }), item.installCommand);
									}
									return;
								}
								if (!isSelected) appSend({ type: "switch_engine", engine: item.id as EngineId });
							}}
						>
							<div
								className="set-mode-title"
								style={{
									display: "flex",
									alignItems: "center",
									justifyContent: "flex-start",
									flexWrap: "wrap",
									gap: 6,
								}}
							>
								<div style={{ display: "inline-flex", alignItems: "center", flexWrap: "wrap", gap: 6, minWidth: 0 }}>
									{t(item.titleKey) !== item.badge ? (
										<>
											<span>{t(item.titleKey)}</span>
											<span className={`engine-badge ${item.colorClass}`}>{item.badge}</span>
										</>
									) : (
										<span className={`engine-badge ${item.colorClass}`}>{item.badge}</span>
									)}
									{!isInstalled ? (
										<span className="engine-picker-item-tag uninstalled" style={{ marginLeft: 4 }}>
											{t("engineNotInstalled")}
										</span>
									) : isUninstalling ? (
										<span className="engine-picker-item-tag uninstalling" style={{ marginLeft: 4 }}>
											{t("engineUninstalling")}
										</span>
									) : isUpdating ? (
										<span className="engine-picker-item-tag update-available" style={{ marginLeft: 4 }}>
											{t("engineUpdating")}
										</span>
									) : null}
									{isHidden && (
										<span className="engine-picker-item-tag uninstalled" style={{ marginLeft: 4 }}>
											{t("engineHiddenTag")}
										</span>
									)}
								</div>
								<div className="set-engine-actions">
									{!isInstalled && item.installCommand && (
										<button
											type="button"
											className="engine-picker-install-btn"
											title={t("engineInstallTip")}
											onClick={handleInstall}
										>
											<FiDownload className="engine-install-icon" />
											<span>{t("engineInstall")}</span>
										</button>
									)}
									{showUpdate && (
										<button
											type="button"
											className="engine-picker-update-btn"
											disabled={isUpdating || isUninstalling}
											title={
												isUpdating
													? t("engineUpdating")
													: t("engineUpdateTip", {
															current: status?.version ?? "",
															latest: status?.latestVersion ?? "",
														})
											}
											onClick={handleUpdate}
										>
											<FiRefreshCw className={`engine-update-icon${isUpdating ? " spinning" : ""}`} />
											<span>{isUpdating ? t("engineUpdating") : t("engineUpdate")}</span>
										</button>
									)}
									{pendingRestart && (
										<button
											type="button"
											className="engine-picker-update-btn"
											disabled={isUninstalling}
											title={t("engineRestartTip", {
												installed: status?.installedVersion ?? "",
												current: status?.version ?? "",
											})}
											onClick={handleRestartForEngine}
										>
											<FiRefreshCw className="engine-update-icon" />
											<span>{t("engineRestartToApply")}</span>
										</button>
									)}
									{canUninstall && (
										<button
											type="button"
											data-testid={`settings-engine-uninstall-${item.id}`}
											className={`engine-picker-uninstall-btn${confirmEngineUninstallId === item.id ? " confirm" : ""}`}
											disabled={isUninstalling || isUpdating || isSelected}
											title={
												isSelected
													? t("engineActiveNoUninstall")
													: isUninstalling
														? t("engineUninstalling")
														: confirmEngineUninstallId === item.id
															? t("engineUninstallConfirm")
															: t("engineUninstallTip")
											}
											onClick={handleUninstall}
										>
											<FiTrash2 className="engine-uninstall-icon" />
											<span>
												{isUninstalling
													? t("engineUninstalling")
													: confirmEngineUninstallId === item.id
														? t("engineUninstallConfirm")
														: t("engineUninstall")}
											</span>
										</button>
									)}
									{(isHidden || !isSelected) && (
										<button
											type="button"
											data-testid={`settings-engine-hide-${item.id}`}
											className="engine-picker-hide-btn"
											title={isHidden ? t("engineShowTip") : t("engineHideTip")}
											aria-label={isHidden ? t("engineShowTip") : t("engineHideTip")}
											onClick={handleToggleHide}
										>
											{isHidden ? <FiEye /> : <FiEyeOff />}
											<span>{isHidden ? t("engineShow") : t("engineHide")}</span>
										</button>
									)}
								</div>
							</div>
							<EngineDesc text={t(item.descKey)} />
						</button>
					);
				})}
			</div>

			<div className="set-block" style={{ marginTop: 12 }}>
				<FieldRow
					label={t("engineIdleTimeoutLabel")}
					tip={t("engineIdleTimeoutDesc")}
					htmlFor="engine-idle-timeout-min"
				>
					<input
						id="engine-idle-timeout-min"
						data-testid="settings-engine-idle-timeout"
						className="set-input"
						type="number"
						min={0}
						max={10080}
						step={10}
						value={engineIdleTimeoutDraft}
						onChange={(e) => setEngineIdleTimeoutDraft(e.target.value)}
						onBlur={() => {
							const raw = engineIdleTimeoutDraft.trim();
							const n = raw === "" ? 120 : Number(raw);
							const min = Number.isFinite(n) ? (n <= 0 ? 0 : Math.max(1, Math.min(10080, Math.round(n)))) : 120;
							setEngineIdleTimeoutDraft(String(min));
							if (min !== (settings.engineIdleTimeoutMin ?? 120)) {
								setPartial({ engineIdleTimeoutMin: min });
							}
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") (e.target as HTMLInputElement).blur();
						}}
					/>
				</FieldRow>
				<FieldRow label={t("engineKeepCountLabel")} tip={t("engineKeepCountDesc")} htmlFor="engine-keep-count">
					<input
						id="engine-keep-count"
						data-testid="settings-engine-keep-count"
						className="set-input"
						type="number"
						min={0}
						max={64}
						step={1}
						value={engineKeepCountDraft}
						onChange={(e) => setEngineKeepCountDraft(e.target.value)}
						onBlur={() => {
							const raw = engineKeepCountDraft.trim();
							const n = raw === "" ? 0 : Number(raw);
							const count = Number.isFinite(n) ? (n <= 0 ? 0 : Math.max(1, Math.min(64, Math.round(n)))) : 0;
							setEngineKeepCountDraft(String(count));
							if (count !== (settings.engineKeepCount ?? 0)) {
								setPartial({ engineKeepCount: count });
							}
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") (e.target as HTMLInputElement).blur();
						}}
					/>
				</FieldRow>
				<ToggleRow
					title={t("agyMagpieDualRouteLabel")}
					tip={t("agyMagpieDualRouteDesc")}
					enabled={Boolean(settings.agyMagpieDualRoute)}
					onToggle={() => {
						setPartial({ agyMagpieDualRoute: !settings.agyMagpieDualRoute });
						refreshModelsSoon();
					}}
				/>
				<FieldRow
					label={t("agyMagpieGatewayUrlLabel")}
					tip={t("agyMagpieGatewayUrlDesc")}
					htmlFor="agy-magpie-gateway-url"
				>
					<input
						id="agy-magpie-gateway-url"
						data-testid="settings-agy-magpie-gateway-url"
						className="set-input"
						type="url"
						placeholder="http://127.0.0.1:3425"
						value={agyMagpieUrlDraft}
						onChange={(e) => setAgyMagpieUrlDraft(e.target.value)}
						onBlur={() => {
							const normalized = agyMagpieUrlDraft.trim().replace(/\/+$/, "") || "http://127.0.0.1:3425";
							setAgyMagpieUrlDraft(normalized);
							if (normalized !== (settings.agyMagpieGatewayUrl || "http://127.0.0.1:3425")) {
								setPartial({ agyMagpieGatewayUrl: normalized });
								if (settings.agyMagpieDualRoute) refreshModelsSoon();
							}
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") (e.target as HTMLInputElement).blur();
						}}
					/>
				</FieldRow>
			</div>

			<div className="set-section-title" style={{ marginTop: 20 }}>
				<FiCpu className="set-section-icon" />
				{t("settingsModelsAndProviders")}
				<HintTip text={t("settingsModelsDesc")} />
			</div>
			<p className="set-desc" style={{ marginTop: 4, marginBottom: 12 }}>
				{isCodex
					? t("engineCodexModelDesc")
					: isClaude
						? t("engineClaudeModelDesc")
						: isDsh
							? t("engineDshModelDesc")
							: t("enginePiModelDesc")}
			</p>

			{onOpenManageModels && (
				<div className="set-block" style={{ marginTop: 8 }}>
					<div className="set-row">
						<div>
							<div className="set-label">{t("manageModelsAndProviders")}</div>
							<div className="set-desc">{t("manageModelsAndProvidersHint")}</div>
						</div>
						<button
							type="button"
							className="set-btn accent"
							style={{
								display: "inline-flex",
								alignItems: "center",
								gap: 6,
								padding: "6px 14px",
								flexShrink: 0,
							}}
							onClick={onOpenManageModels}
						>
							<FiCpu />
							<span>{t("openModelManager")}</span>
						</button>
					</div>
				</div>
			)}
			<div className="set-section-title">
				<FiTerminal className="set-section-icon" />
				{t("nativeCliModelSettings")}
				<HintTip text={t("nativeCliModelSettingsDesc")} />
			</div>
			{Object.values(ENGINE_CATALOG)
				.filter((item) => item.cliCommand)
				.map((item) => (
					<ToggleRow
						key={item.id}
						title={t("nativeCliInheritModel", { name: item.name })}
						tip={item.cliModelArgs ? t("nativeCliModelSettingsDesc") : t("nativeCliModelUnsupported")}
						disabled={!item.cliModelArgs}
						enabled={Boolean(item.cliModelArgs && settings.nativeCliInheritModel?.[item.id])}
						onToggle={() =>
							setPartial({
								nativeCliInheritModel: {
									...settings.nativeCliInheritModel,
									[item.id]: !settings.nativeCliInheritModel?.[item.id],
								},
							})
						}
					/>
				))}
		</div>
	);
}
