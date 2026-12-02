import { useState } from "react";
import { useT } from "../../i18n";
import { isWindowsPlatform } from "../../notify";
import {
	applyFlowState,
	buildFlowCategories,
	buildOnDemandOptions,
	getFlowState,
	NEVER_LAZY_NAMES,
	nextFlowState,
} from "../../tool-inventory";
import type { UiPluginInfo, UiSettingsState } from "../../types";
import { HintTip, TipButton } from "../HintTip";
import type { SettingsPatch } from "./SettingsShared";

interface ToolFlowGridProps {
	settings: UiSettingsState;
	plugins: UiPluginInfo[];
	isDsh: boolean;
	piPresetName: string;
	isBlockedByPreset: (name: string) => boolean;
	disabledTools: Set<string>;
	disabledPlugins: Set<string>;
	setPartial: (patch: SettingsPatch) => void;
	onEditToolPrompt: (name: string) => void;
}

export function ToolFlowGrid({
	settings,
	plugins,
	isDsh,
	piPresetName,
	isBlockedByPreset,
	disabledTools,
	disabledPlugins,
	setPartial,
	onEditToolPrompt,
}: ToolFlowGridProps) {
	const t = useT();
	const [toolFlowQuery, setToolFlowQuery] = useState("");
	const toolPromptEdits = settings?.toolPromptOverrides ?? {};
	const editedToolNames = new Set(Object.keys(toolPromptEdits));

	const onDemandTools = settings.toolOnDemandTools ?? [];
	const onDemandToolNames = new Set(onDemandTools);
	const onDemandEffectiveCount = onDemandTools.filter((n) => !NEVER_LAZY_NAMES.has(n)).length;
	const toolFlowMasterOn = settings.toolLazyLoading === true;
	const toolFlowInventory = buildOnDemandOptions({
		plugins,
		selections: [...onDemandTools, ...disabledTools, ...Array.from(new Set(settings.disabledPluginTools ?? []))],
	});
	const toolFlowCats = buildFlowCategories(toolFlowInventory, { isWindows: isWindowsPlatform() });

	const getFlowStateFor = (name: string) =>
		getFlowState(name, {
			disabled: disabledTools,
			disabledPlugin: new Set(settings.disabledPluginTools ?? []),
			onDemand: onDemandToolNames,
			masterOn: toolFlowMasterOn,
		});

	const cycleFlowTool = (name: string, isPlugin: boolean, neverLazy: boolean) => {
		if (neverLazy || isBlockedByPreset(name)) return;
		const cur = getFlowStateFor(name);
		const next = nextFlowState(cur, { masterOn: toolFlowMasterOn, neverLazy });
		const r = applyFlowState(name, next, {
			disabled: disabledTools,
			disabledPlugin: new Set(settings.disabledPluginTools ?? []),
			onDemand: onDemandToolNames,
			isPlugin,
		});
		const patch: Partial<typeof settings> = {
			disabledAgentTools: r.disabled,
			disabledPluginTools: r.disabledPlugin,
			toolOnDemandTools: r.onDemand,
		};
		if (r.needMasterOn && !toolFlowMasterOn) (patch as Record<string, unknown>).toolLazyLoading = true;
		setPartial(patch as SettingsPatch);
	};

	const bulkFlowCat = (names: string[], isPluginOf: (n: string) => boolean, target: "resident" | "lazy" | "off") => {
		const d = new Set(disabledTools);
		const dp = new Set(settings.disabledPluginTools ?? []);
		const od = new Set(onDemandToolNames);
		let needMaster = false;
		for (const n of names) {
			if (NEVER_LAZY_NAMES.has(n) || isBlockedByPreset(n)) continue;
			const r = applyFlowState(n, target, { disabled: d, disabledPlugin: dp, onDemand: od, isPlugin: isPluginOf(n) });
			d.clear();
			r.disabled.forEach((x) => d.add(x));
			dp.clear();
			r.disabledPlugin.forEach((x) => dp.add(x));
			od.clear();
			r.onDemand.forEach((x) => od.add(x));
			if (r.needMasterOn) needMaster = true;
		}
		const patch: Partial<typeof settings> = {
			disabledAgentTools: [...d],
			disabledPluginTools: [...dp],
			toolOnDemandTools: [...od],
		};
		if (needMaster && !toolFlowMasterOn) (patch as Record<string, unknown>).toolLazyLoading = true;
		setPartial(patch as SettingsPatch);
	};

	const disabledMarkers = new Set(settings.disabledMarkers ?? []);
	const markersOn = (settings.markers ?? []).filter((m) => m.enabled).length;
	const markersTotal = settings.markers?.length ?? 0;
	const toggleMarker = (name: string) => {
		const next = new Set(disabledMarkers);
		const currentlyEnabled = !next.has(name);
		if (currentlyEnabled) next.add(name);
		else next.delete(name);
		setPartial({ disabledMarkers: [...next] });
	};

	return (
		<>
			{!isDsh && (
				<div className="toolflow-top">
					<div className="toolflow-counts">
						{(() => {
							let rs = 0,
								lz = 0,
								of = 0;
							for (const c of toolFlowCats)
								for (const it of c.items) {
									const st = getFlowStateFor(it.name);
									if (st === "resident") rs++;
									else if (st === "lazy") lz++;
									else of++;
								}
							return (
								<>
									<span className="toolflow-count">
										{t("toolOnDemandTools")} · {onDemandEffectiveCount}
									</span>
									<span className="toolflow-count">
										{t("toolFlowResident")}
										<b>{rs}</b>
									</span>
									<span className="toolflow-count">
										{t("toolFlowLazy")}
										<b>{lz}</b>
									</span>
									<span className="toolflow-count">
										{t("toolFlowOff")}
										<b>{of}</b>
									</span>
								</>
							);
						})()}
						<HintTip text={t("toolOnDemandToolsDesc")} />
					</div>
					<div className="toolflow-search">
						<span>🔍</span>
						<input
							value={toolFlowQuery}
							onChange={(e) => setToolFlowQuery(e.target.value)}
							placeholder={t("settingsToolFlowSearch")}
						/>
						{toolFlowQuery && (
							<button type="button" className="tpl-chip" onClick={() => setToolFlowQuery("")}>
								×
							</button>
						)}
					</div>
				</div>
			)}
			{!isDsh &&
				toolFlowCats.map((cat) => {
					const title = cat.titleKeys.map((key) => t(key)).join(" · ");
					const kw = toolFlowQuery.trim().toLowerCase();
					const items = cat.items.filter((it) => {
						if (!kw) return true;
						const desc =
							it.kind === "plugin"
								? (it.description ?? it.pluginName ?? "")
								: it.descKey
									? String(t(it.descKey as never) ?? "")
									: "";
						return (
							it.name.toLowerCase().includes(kw) ||
							desc.toLowerCase().includes(kw) ||
							(it.pluginName ?? "").toLowerCase().includes(kw)
						);
					});
					if (items.length === 0) return null;
					const isPluginCat = cat.id === "plugin" || cat.id === "orphan";
					const bulk = (target: "resident" | "lazy" | "off") =>
						bulkFlowCat(
							items.filter((it) => !NEVER_LAZY_NAMES.has(it.name)).map((it) => it.name),
							(n) => isPluginCat || toolFlowInventory.some((x) => x.name === n && x.kind === "plugin"),
							target,
						);
					const groups =
						cat.id === "plugin"
							? (() => {
									const order: string[] = [];
									const map = new Map<string, typeof items>();
									for (const it of items) {
										const pid = it.pluginId ?? "";
										if (!map.has(pid)) {
											map.set(pid, []);
											order.push(pid);
										}
										map.get(pid)!.push(it);
									}
									return order.map((pid) => {
										const list = map.get(pid)!;
										const first = list[0];
										return {
											key: pid || "__unknown__",
											label: first.pluginName ?? pid ?? t("settingsToolFlowUnknownPlugin"),
											sub: pid,
											list,
										};
									});
								})()
							: [{ key: "__all__", label: "", sub: "", list: items }];
					return (
						<div className="toolflow-cat" key={cat.id}>
							<div className="toolflow-chead">
								<b>{title}</b>
								<span className="sub">{t(cat.subKey)}</span>
								<span className="nums">
									{(() => {
										let rs = 0,
											lz = 0,
											of = 0;
										for (const it of items) {
											const st = getFlowStateFor(it.name);
											if (st === "resident") rs++;
											else if (st === "lazy") lz++;
											else of++;
										}
										return (
											<>
												<span>
													{t("settingsToolFlowStateResident")} {rs}
												</span>
												<span>
													{t("settingsToolFlowStateLazy")} {lz}
												</span>
												<span>
													{t("settingsToolFlowStateOff")} {of}
												</span>
											</>
										);
									})()}
								</span>
								<button type="button" className="tpl-chip" onClick={() => bulk("resident")}>
									{t("settingsBulkAllResident")}
								</button>
								<button type="button" className="tpl-chip" onClick={() => bulk("lazy")}>
									{t("settingsBulkAllLazy")}
								</button>
								<button type="button" className="tpl-chip" onClick={() => bulk("off")}>
									{t("settingsBulkAllOff")}
								</button>
							</div>
							{groups.map((g) => {
								const gBulk = (target: "resident" | "lazy" | "off") =>
									bulkFlowCat(
										g.list.filter((it) => !NEVER_LAZY_NAMES.has(it.name)).map((it) => it.name),
										() => true,
										target,
									);
								return (
									<div key={g.key}>
										{g.label ? (
											<div className="toolflow-subhead">
												<b>{g.label}</b>
												<span className="sub">{g.sub}</span>
												<span className="ops">
													<button type="button" className="tpl-chip" onClick={() => gBulk("resident")}>
														{t("settingsBulkAllResident")}
													</button>
													<button type="button" className="tpl-chip" onClick={() => gBulk("lazy")}>
														{t("settingsBulkAllLazy")}
													</button>
													<button type="button" className="tpl-chip" onClick={() => gBulk("off")}>
														{t("settingsBulkAllOff")}
													</button>
												</span>
											</div>
										) : null}
										<div className={cat.id === "plugin" ? "toolflow-flow toolflow-flow--wide" : "toolflow-flow"}>
											{g.list.map((item) => {
												const n = item.name;
												const neverLazy = item.neverLazy || NEVER_LAZY_NAMES.has(n);
												const blocked = isBlockedByPreset(n);
												const pluginOff = !!item.pluginId && disabledPlugins.has(item.pluginId);
												const st = getFlowStateFor(n);
												const desc =
													item.kind === "plugin"
														? (item.description ?? item.pluginName ?? "")
														: item.descKey
															? String(t(item.descKey as never) ?? "")
															: item.group;
												const stateLabel =
													st === "resident"
														? t("settingsToolFlowStateResident")
														: st === "lazy"
															? t("settingsToolFlowStateLazy")
															: t("settingsToolFlowStateOff");
												const reason = neverLazy
													? t("settingsToolFlowStateCoreResident")
													: blocked
														? t("toolsBlockedByPreset", { name: piPresetName })
														: pluginOff
															? t("pluginToolsDisabledByPlugin")
															: "";
												const fullDesc = desc || item.group;
												const capped = fullDesc.length > 42 ? fullDesc.slice(0, 42) + "…" : fullDesc;
												const disabled = neverLazy || blocked || pluginOff;
												const isPlugin = item.kind === "plugin" || item.kind === "orphan";
												return (
													<div
														key={n}
														role="button"
														tabIndex={disabled ? -1 : 0}
														className="toolflow-chip"
														data-s={st}
														aria-disabled={disabled}
														onClick={() => cycleFlowTool(n, isPlugin, neverLazy)}
														onKeyDown={(e) => {
															if (e.key === "Enter" || e.key === " ") {
																e.preventDefault();
																cycleFlowTool(n, isPlugin, neverLazy);
															}
														}}
													>
														<div className="nm" data-tip={n}>
															<span className="dot" />
															<span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{n}</span>
														</div>
														<div className="st">
															<span className="st-text">
																{stateLabel} · {desc || item.group}
															</span>
															<TipButton
																className="qbtn"
																tip={n + " · " + stateLabel + (reason ? " · " + reason : "") + " — " + capped}
																onClick={(e) => e.stopPropagation()}
																onKeyDown={(e) => e.stopPropagation()}
															>
																?
															</TipButton>
														</div>
														{!isDsh && !blocked && !pluginOff ? (
															<button
																type="button"
																className={"editbtn" + (editedToolNames.has(n) ? " has-edit" : "")}
																title={
																	editedToolNames.has(n)
																		? t("settingsToolPromptCustomizedAction")
																		: t("settingsToolPromptEditAction")
																}
																onClick={(e) => {
																	e.stopPropagation();
																	onEditToolPrompt(n);
																}}
															>
																{editedToolNames.has(n) ? "●✎" : "✎"}
															</button>
														) : null}
													</div>
												);
											})}
										</div>
									</div>
								);
							})}
						</div>
					);
				})}
			{markersTotal === 0 && <p className="set-empty">{t("loading")}...</p>}
			{markersTotal > 0 && settings.markers && (
				<div className="toolflow-cat">
					<div className="toolflow-chead">
						<b>{t("settingsMarkers")}</b>
						<HintTip text={`${t("settingsMarkersDesc")}\n${t("markerRenameTip")}`} />
						<span className="sub">
							{markersOn === 0
								? t("settingsMarkersAllOff")
								: t("settingsMarkersEnabledCount", { on: markersOn, total: markersTotal })}
						</span>
						<span className="ops">
							<button
								type="button"
								className="tpl-chip"
								onClick={() => {
									const keep = new Set(disabledMarkers);
									for (const m of settings.markers ?? []) keep.delete(m.name);
									setPartial({ disabledMarkers: [...keep] });
								}}
							>
								{t("toolFlowAllOn")}
							</button>
							<button
								type="button"
								className="tpl-chip"
								onClick={() => {
									const keep = new Set(disabledMarkers);
									for (const m of settings.markers ?? []) keep.add(m.name);
									setPartial({ disabledMarkers: [...keep] });
								}}
							>
								{t("settingsBulkAllOff")}
							</button>
						</span>
					</div>
					<div className="toolflow-flow toolflow-flow--wide">
						{settings.markers.map((m) => {
							const displayName = m.label
								? m.label
								: m.name === "notify"
									? t("markerGroupNotify")
									: m.name === "conv"
										? t("markerGroupRename")
										: m.name === "action"
											? t("markerGroupAction")
											: m.name;
							const detail =
								displayName + " · " + (m.enabled ? t("settingsMarkerStateOn") : t("settingsMarkerStateOff"));
							const guide = (m.guidance ?? []).join(" ");
							const capped = guide.length > 60 ? guide.slice(0, 60) + "…" : guide;
							return (
								<div
									key={m.name}
									role="button"
									tabIndex={0}
									className="toolflow-chip"
									data-s={m.enabled ? "resident" : "off"}
									onClick={() => toggleMarker(m.name)}
									onKeyDown={(e) => {
										if (e.key === "Enter" || e.key === " ") {
											e.preventDefault();
											toggleMarker(m.name);
										}
									}}
								>
									<div className="nm" data-tip={displayName}>
										<span className="dot" />
										<span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{displayName}</span>
										{m.pluginId ? <span className="plug">{m.pluginId}</span> : null}
									</div>
									<div className="st">
										<span className="st-text">
											{m.enabled ? t("settingsMarkerStateOn") : t("settingsMarkerStateOff")} ·{" "}
											{m.pluginId ?? m.name}
										</span>
										<TipButton
											className="qbtn"
											tip={detail + (capped ? " — " + capped : "")}
											onClick={(e) => e.stopPropagation()}
											onKeyDown={(e) => e.stopPropagation()}
										>
											?
										</TipButton>
									</div>
								</div>
							);
						})}
					</div>
				</div>
			)}
		</>
	);
}
