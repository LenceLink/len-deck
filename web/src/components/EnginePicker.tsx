import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FiCheck, FiChevronDown, FiDownload } from "react-icons/fi";
import { ENGINE_CATALOG } from "../../../server/engine-catalog";
import { DEFAULT_HIDDEN_ENGINES } from "../../../shared/hidden-engines";
import { appSend, useAppGlobals, useEngineStatuses } from "../app-globals";
import { useI18n } from "../i18n";
import type { EngineId } from "../types";
import { useFloatingPanel } from "../use-floating-panel";
import { EngineGlyph } from "./EngineGlyph";

export interface EngineMeta {
	id: string;
	titleKey:
		| "settingsEnginePiTitle"
		| "settingsEngineDshTitle"
		| "settingsEngineClaudeTitle"
		| "settingsEngineCodexTitle"
		| "settingsEngineAgyTitle"
		| "settingsEngineAgyAcpTitle"
		| "settingsEngineAgyQuickTitle"
		| "settingsEngineAgyQTitle"
		| "settingsEngineCodebuddyAcpTitle"
		| "settingsEngineQoderAcpTitle"
		| "settingsEngineCursorAcpTitle"
		| "settingsEngineDurableTitle";
	badge: string;
	tagKey: "engineTagFull" | "engineTagFast" | "engineTagUniversal" | "engineTagDurable";
	descKey:
		| "settingsEnginePiDesc"
		| "settingsEngineDshDesc"
		| "settingsEngineClaudeDesc"
		| "settingsEngineCodexDesc"
		| "settingsEngineAgyDesc"
		| "settingsEngineAgyAcpDesc"
		| "settingsEngineAgyQuickDesc"
		| "settingsEngineAgyQDesc"
		| "settingsEngineCodebuddyAcpDesc"
		| "settingsEngineQoderAcpDesc"
		| "settingsEngineCursorAcpDesc"
		| "settingsEngineDurableDesc";
	colorClass: string;
	packageName?: string;
	installCommand?: string;
}

/** 展示用元数据；安装包名与安装命令从共享的引擎目录读取。 */
const ENGINE_UI_META: Array<Omit<EngineMeta, "id" | "packageName" | "installCommand"> & { id: EngineId }> = [
	{
		id: "pi",
		titleKey: "settingsEnginePiTitle",
		badge: "PI",
		tagKey: "engineTagFull",
		descKey: "settingsEnginePiDesc",
		colorClass: "engine-pi",
	},
	{
		id: "dsh",
		titleKey: "settingsEngineDshTitle",
		badge: "DSH",
		tagKey: "engineTagFast",
		descKey: "settingsEngineDshDesc",
		colorClass: "engine-dsh",
	},
	{
		id: "claude",
		titleKey: "settingsEngineClaudeTitle",
		badge: "CLAUDE",
		tagKey: "engineTagUniversal",
		descKey: "settingsEngineClaudeDesc",
		colorClass: "engine-claude",
	},
	{
		id: "codex",
		titleKey: "settingsEngineCodexTitle",
		badge: "CODEX",
		tagKey: "engineTagUniversal",
		descKey: "settingsEngineCodexDesc",
		colorClass: "engine-codex",
	},
	{
		id: "agy",
		titleKey: "settingsEngineAgyTitle",
		badge: "AGY",
		tagKey: "engineTagUniversal",
		descKey: "settingsEngineAgyDesc",
		colorClass: "engine-agy",
	},
	{
		id: "agy-acp",
		titleKey: "settingsEngineAgyAcpTitle",
		badge: "AGY ACP",
		tagKey: "engineTagUniversal",
		descKey: "settingsEngineAgyAcpDesc",
		colorClass: "engine-agy",
	},
	{
		id: "agy-quick",
		titleKey: "settingsEngineAgyQuickTitle",
		badge: "AGY QUICK",
		tagKey: "engineTagUniversal",
		descKey: "settingsEngineAgyQuickDesc",
		colorClass: "engine-agy",
	},
	{
		id: "agy-q",
		titleKey: "settingsEngineAgyQTitle",
		badge: "AGY Q",
		tagKey: "engineTagUniversal",
		descKey: "settingsEngineAgyQDesc",
		colorClass: "engine-agy",
	},
	{
		id: "codebuddy-acp",
		titleKey: "settingsEngineCodebuddyAcpTitle",
		badge: "CB ACP",
		tagKey: "engineTagUniversal",
		descKey: "settingsEngineCodebuddyAcpDesc",
		colorClass: "engine-codebuddy",
	},
	{
		id: "qoder-acp",
		titleKey: "settingsEngineQoderAcpTitle",
		badge: "QODER ACP",
		tagKey: "engineTagUniversal",
		descKey: "settingsEngineQoderAcpDesc",
		colorClass: "engine-qoder",
	},
	{
		id: "cursor-acp",
		titleKey: "settingsEngineCursorAcpTitle",
		badge: "CURSOR ACP",
		tagKey: "engineTagUniversal",
		descKey: "settingsEngineCursorAcpDesc",
		colorClass: "engine-cursor",
	},
	{
		id: "durable",
		titleKey: "settingsEngineDurableTitle",
		badge: "DURABLE",
		tagKey: "engineTagDurable",
		descKey: "settingsEngineDurableDesc",
		colorClass: "engine-durable",
	},
];

export const SUPPORTED_ENGINES: EngineMeta[] = ENGINE_UI_META.map((item) => {
	const engine = (ENGINE_CATALOG as Record<string, { packageName?: string | null; installCommand?: string | null }>)[
		item.id
	];
	return {
		...item,
		...(engine?.packageName ? { packageName: engine.packageName } : {}),
		...(engine?.installCommand ? { installCommand: engine.installCommand } : {}),
	};
});

interface EnginePickerProps {
	direction?: "down" | "up" | "left" | "right";
	align?: "left" | "right";
	className?: string;
	label?: string;
	caret?: boolean;
	bar?: "top" | "bottom" | "left" | "right";
	portal?: boolean;
}

export function EnginePicker({ direction, align, className, label, caret = false, bar }: EnginePickerProps) {
	const { engine, hiddenEngines = DEFAULT_HIDDEN_ENGINES } = useAppGlobals();
	const engines = useEngineStatuses();
	const hiddenSet = new Set(hiddenEngines);
	const { t } = useI18n();
	const panelId = useId();
	const [open, setOpen] = useState(false);
	const wrapRef = useRef<HTMLDivElement>(null);
	const anchorRef = useRef<HTMLButtonElement>(null);

	const effectiveSide: "top" | "bottom" = direction === "up" || bar === "bottom" ? "top" : "bottom";
	const effectiveAlign: "left" | "right" = align ?? (bar === "right" ? "right" : "left");

	const handleClose = () => {
		setOpen(false);
	};

	const { panelRef, style, measure } = useFloatingPanel({
		open,
		anchor: anchorRef,
		side: effectiveSide,
		align: effectiveAlign,
		onClose: handleClose,
	});

	useLayoutEffect(() => {
		if (open) measure();
	});

	const handleToggle = () => {
		if (!open) {
			appSend({ type: "check_engines" });
			setOpen(true);
		} else {
			handleClose();
		}
	};

	const activeEngine = SUPPORTED_ENGINES.find((e) => e.id === engine) ?? {
		id: engine,
		titleKey: "settingsEnginePiTitle" as const,
		badge: engine.toUpperCase(),
		tagKey: "engineTagFull" as const,
		descKey: "settingsEnginePiDesc" as const,
		colorClass: `engine-${engine}`,
	};
	const activeName = t(activeEngine.titleKey);
	const tipText = `${t("engineBadge")}: ${label ?? activeName} — ${t("engineSwitchTip")}`;

	return (
		<div
			ref={wrapRef}
			className={`engine-picker-wrap ${activeEngine.colorClass} ${className ?? ""}`}
			data-bar-item="host:engine"
		>
			<button
				ref={anchorRef}
				type="button"
				className={`bar-item chip engine-picker-btn ${activeEngine.colorClass}`}
				title={open ? undefined : tipText}
				data-tip={open ? undefined : tipText}
				aria-label={tipText}
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-controls={open ? panelId : undefined}
				onClick={handleToggle}
			>
				<EngineGlyph engine={engine} className="bar-item-icon engine-picker-icon" />
				{label ? (
					<>
						<span className="chip-sub bar-item-text engine-picker-name">{label}</span>
						<span className={`engine-badge bar-item-text ${activeEngine.colorClass}`}>{activeEngine.badge}</span>
					</>
				) : (
					<span className={`engine-badge bar-item-text ${activeEngine.colorClass}`}>{activeEngine.badge}</span>
				)}
				{caret && <FiChevronDown className="dd-caret" />}
			</button>
			{open &&
				createPortal(
					<div
						ref={panelRef}
						id={panelId}
						style={style}
						className="context-usage-panel engine-picker-panel"
						role="dialog"
						aria-labelledby={`${panelId}-title`}
					>
						<header className="context-usage-header engine-picker-panel-header">
							<h3 id={`${panelId}-title`}>
								<EngineGlyph engine={engine} className="engine-picker-icon" />
								<span>{t("settingsEngineSection")}</span>
							</h3>
							<span className={`engine-badge ${activeEngine.colorClass}`}>{activeEngine.badge}</span>
						</header>
						<div className="engine-picker-subtitle">{t("enginePickerDesc")}</div>

						<div className="engine-picker-list" role="menu">
							{SUPPORTED_ENGINES.filter((item) => !hiddenSet.has(item.id)).map((item) => {
								const isSelected = item.id === engine;
								const status = engines.find((e) => e.id === item.id);
								const isInstalled = item.id === "pi" || (status ? status.installed : false);
								const isUpdating = Boolean(status?.updating);
								const isUninstalling = Boolean(status?.uninstalling);
								const hasUpdate = Boolean(isInstalled && status?.hasUpdate && status?.latestVersion);
								const pendingRestart = Boolean(isInstalled && status?.pendingRestart && !hasUpdate && !isUpdating);

								const handleInstall = (e: React.MouseEvent) => {
									e.stopPropagation();
									setOpen(false);
									if (item.installCommand) {
										window.dispatchEvent(
											new CustomEvent("pi-web-ui:plugin-run-command", {
												detail: {
													title: t("installEngineTabTitle", { name: item.badge }),
													command: item.installCommand,
												},
											}),
										);
									}
								};

								const handleSelect = () => {
									if (!isInstalled) {
										setOpen(false);
										if (item.installCommand) {
											window.dispatchEvent(
												new CustomEvent("pi-web-ui:plugin-run-command", {
													detail: {
														title: t("installEngineTabTitle", { name: item.badge }),
														command: item.installCommand,
													},
												}),
											);
										}
										return;
									}
									setOpen(false);
									if (!isSelected) {
										appSend({ type: "switch_engine", engine: item.id as EngineId });
									}
								};

								return (
									<div
										key={item.id}
										role="menuitem"
										tabIndex={0}
										title={!isInstalled ? t("engineInstallTip") : t(item.descKey)}
										className={`engine-picker-item ${item.colorClass}${isSelected ? " active" : ""}${!isInstalled ? " uninstalled" : ""}`}
										onKeyDown={(e) => {
											if (e.key === "Enter" || e.key === " ") {
												e.preventDefault();
												handleSelect();
											}
										}}
										onClick={handleSelect}
									>
										<div className="engine-picker-item-head">
											<EngineGlyph engine={item.id} className="engine-picker-item-icon" />
											<span className={`engine-badge ${item.colorClass}`}>{item.badge}</span>
											{t(item.titleKey) !== item.badge && (
												<span className="engine-picker-item-name">{t(item.titleKey)}</span>
											)}
											{!isInstalled ? (
												<>
													<span className="engine-picker-item-tag uninstalled">{t("engineNotInstalled")}</span>
													{item.installCommand && (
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
												</>
											) : (
												(isUninstalling || isUpdating || hasUpdate || pendingRestart) && (
													<span
														className={`engine-picker-item-tag${
															isUninstalling ? " uninstalling" : " update-available"
														}`}
													>
														{isUninstalling
															? t("engineUninstalling")
															: isUpdating
																? t("engineUpdating")
																: hasUpdate
																	? t("engineUpdateAvailable")
																	: t("enginePendingRestart")}
													</span>
												)
											)}
											{isSelected && <FiCheck className="engine-picker-check" />}
										</div>
									</div>
								);
							})}
						</div>
					</div>,
					document.body,
				)}
		</div>
	);
}
