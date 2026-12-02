import { useMemo, useState, type MutableRefObject } from "react";
import {
	collectTemplateTokens,
	DEFAULT_PROMPT_DISABLED,
	DEFAULT_PROMPT_TEMPLATE,
	estimatePromptTokens,
	isLegacyPromptToken,
	isReadonlyPromptSource,
	PROMPT_TOKENS,
} from "../../../../server/prompt-composer.js";
import { useT } from "../../i18n";
import type { UiSettingsState } from "../../types";
import { HintTip } from "../HintTip";
import type { SettingsPatch } from "./SettingsShared";

export interface PromptAssemblySectionProps {
	settings: UiSettingsState;
	serverSettings: UiSettingsState | null;
	promptTemplateDraft: string;
	setPromptTemplateDraft: (v: string) => void;
	promptTemplateDraftRef: MutableRefObject<string>;
	promptOverridesDraft: Record<string, string>;
	setPromptOverridesDraft: (
		updater: Record<string, string> | ((prev: Record<string, string>) => Record<string, string>),
	) => void;
	promptOverridesDraftRef: MutableRefObject<Record<string, string>>;
	overrideFocus: MutableRefObject<string | null>;
	overridesDirtyRef: MutableRefObject<Set<string>>;
	templateFocus: MutableRefObject<boolean>;
	templateDirtyRef: MutableRefObject<boolean>;
	templateDebounceTimer: MutableRefObject<ReturnType<typeof setTimeout> | null>;
	templateSentRef: MutableRefObject<string | null>;
	overrideCommitTimers: MutableRefObject<Map<string, ReturnType<typeof setTimeout>>>;
	setPartial: (patch: SettingsPatch) => void;
}

export function PromptAssemblySection({
	settings,
	serverSettings,
	promptTemplateDraft,
	setPromptTemplateDraft,
	promptTemplateDraftRef,
	promptOverridesDraft,
	setPromptOverridesDraft,
	promptOverridesDraftRef,
	overrideFocus,
	overridesDirtyRef,
	templateFocus,
	templateDirtyRef,
	templateDebounceTimer,
	templateSentRef,
	overrideCommitTimers,
	setPartial,
}: PromptAssemblySectionProps) {
	const t = useT();
	const tt = t as unknown as (key: string) => string;
	const [openSource, setOpenSource] = useState<string | null>(null);
	const [editingSource, setEditingSource] = useState<string | null>(null);
	const [defaultOpen, setDefaultOpen] = useState<Record<string, boolean>>({});

	const clearOverrideTimer = (token: string) => {
		const timer = overrideCommitTimers.current.get(token);
		if (timer) {
			clearTimeout(timer);
			overrideCommitTimers.current.delete(token);
		}
	};

	const commitOverride = (token: string) => {
		clearOverrideTimer(token);
		const val = promptOverridesDraftRef.current[token] ?? "";
		if (val === ((serverSettings?.promptOverrides ?? {})[token] ?? "")) return;
		overridesDirtyRef.current.add(token);
		setPartial({ promptOverrides: { [token]: val } });
	};

	const scheduleOverrideCommit = (token: string) => {
		clearOverrideTimer(token);
		overrideCommitTimers.current.set(
			token,
			setTimeout(() => {
				overrideCommitTimers.current.delete(token);
				commitOverride(token);
			}, 800),
		);
	};

	const resetOverride = (token: string) => {
		if (overrideFocus.current === token) overrideFocus.current = null;
		clearOverrideTimer(token);
		overridesDirtyRef.current.delete(token);
		setEditingSource(null);
		setPromptOverridesDraft((p) => {
			const n = { ...p };
			delete n[token];
			promptOverridesDraftRef.current = n;
			return n;
		});
		if ((settings?.promptOverrides ?? {})[token] !== undefined) {
			setPartial({ promptOverrides: { [token]: "" } });
		}
	};

	const toggleDefault = (tk: string) => setDefaultOpen((p) => ({ ...p, [tk]: !p[tk] }));

	const seedFromDefault = (tk: string, def: string) => {
		overridesDirtyRef.current.add(tk);
		setPromptOverridesDraft((p) => {
			const next = { ...p, [tk]: def };
			promptOverridesDraftRef.current = next;
			return next;
		});
		setEditingSource(tk);
	};

	const resetAllPrompt = () => {
		if (templateDebounceTimer.current) {
			clearTimeout(templateDebounceTimer.current);
			templateDebounceTimer.current = null;
		}
		for (const token of overrideCommitTimers.current.keys()) clearOverrideTimer(token);
		templateFocus.current = false;
		overrideFocus.current = null;
		overridesDirtyRef.current.clear();
		templateDirtyRef.current = false;
		setPromptTemplateDraft(DEFAULT_PROMPT_TEMPLATE);
		promptTemplateDraftRef.current = DEFAULT_PROMPT_TEMPLATE;
		setPromptOverridesDraft({});
		promptOverridesDraftRef.current = {};
		const clearing: Record<string, string> = {};
		for (const tk of new Set([
			...Object.keys(serverSettings?.promptOverrides ?? {}),
			...Object.keys(settings?.promptOverrides ?? {}),
		])) {
			clearing[tk] = "";
		}
		setPartial({
			promptTemplate: DEFAULT_PROMPT_TEMPLATE,
			promptOverrides: clearing,
			promptDisabled: [...DEFAULT_PROMPT_DISABLED],
		});
	};

	const templateCustom = useMemo(() => {
		const raw = promptTemplateDraft.trim();
		if (!raw || raw === DEFAULT_PROMPT_TEMPLATE) return null;
		const all = collectTemplateTokens(raw);
		const toks = all.filter((tk) => (PROMPT_TOKENS as readonly string[]).includes(tk) && !isLegacyPromptToken(tk));
		const rest = raw.replace(/\{\{\s*[\w]+\s*\}\}/g, " ").trim();
		const unknown = all.some((tk) => !(PROMPT_TOKENS as readonly string[]).includes(tk) || isLegacyPromptToken(tk));
		return { toks, hasExtras: rest.length > 0 || unknown };
	}, [promptTemplateDraft]);

	const assemblyRows: readonly string[] = templateCustom ? templateCustom.toks : PROMPT_TOKENS;
	const sourceEnabled = (tk: string) =>
		templateCustom ? templateCustom.toks.includes(tk) : !(settings.promptDisabled ?? []).includes(tk);
	const offSourceChips = templateCustom ? PROMPT_TOKENS.filter((tk) => !templateCustom.toks.includes(tk)) : [];

	const setTemplateValue = (nextRaw: string) => {
		if (templateDebounceTimer.current) {
			clearTimeout(templateDebounceTimer.current);
			templateDebounceTimer.current = null;
		}
		const next = nextRaw === DEFAULT_PROMPT_TEMPLATE ? "" : nextRaw;
		setPromptTemplateDraft(next);
		promptTemplateDraftRef.current = next;
		if (next === (serverSettings?.promptTemplate ?? "")) {
			templateDirtyRef.current = false;
			return;
		}
		templateDirtyRef.current = true;
		templateSentRef.current = next;
		setPartial({ promptTemplate: next });
	};

	const toggleSource = (tk: string, on: boolean) => {
		if (templateCustom) {
			const toks = templateCustom.toks.filter((x) => x !== tk);
			if (on) toks.push(tk);
			setTemplateValue(toks.map((k) => `{{${k}}}`).join("\n\n"));
			return;
		}
		const cur = new Set(settings.promptDisabled ?? []);
		if (on) cur.delete(tk);
		else cur.add(tk);
		setPartial({ promptDisabled: [...cur] });
	};

	const moveSource = (idx: number, dir: 1 | -1) => {
		const j = idx + dir;
		if (j < 0 || j >= assemblyRows.length) return;
		const list = [...assemblyRows];
		[list[idx], list[j]] = [list[j], list[idx]];
		if (templateCustom) {
			setTemplateValue(list.map((k) => `{{${k}}}`).join("\n\n"));
			return;
		}
		const dis = new Set(settings.promptDisabled ?? []);
		setTemplateValue(
			list
				.filter((k) => !dis.has(k))
				.map((k) => `{{${k}}}`)
				.join("\n\n"),
		);
	};

	const hasPromptCustom =
		(promptTemplateDraft.trim() && promptTemplateDraft.trim() !== DEFAULT_PROMPT_TEMPLATE) ||
		Object.values(promptOverridesDraft).some((v) => v.trim());

	return (
		<div className="set-field prompt-sources">
			<div className="prompt-sources-head">
				<label className="set-field-label">{t("promptAssemblyLabel")}</label>
				<HintTip text={t("promptAssemblyHint")} />
				<span className="set-muted prompt-assembly-count">
					{assemblyRows.filter((tk) => sourceEnabled(tk)).length}/{PROMPT_TOKENS.length}
				</span>
			</div>
			{templateCustom?.hasExtras && <p className="prompt-assembly-warn">{t("promptAssemblyLegacyWarn")}</p>}
			<div className="prompt-src-list" role="group" aria-label={t("promptSourcesLabel")}>
				{assemblyRows.map((tk, idx) => {
					const v = promptOverridesDraft[tk] ?? "";
					const def = settings.promptSourceDefaults?.[tk] ?? "";
					const on = sourceEnabled(tk);
					const open = openSource === tk;
					const edited = Boolean(v.trim());
					const readonly = isReadonlyPromptSource(tk);
					const isLong = def.split("\n").length > 6 || def.length > 480;
					const effTokens = on ? estimatePromptTokens(v.trim() ? v : def) : 0;
					const shownDef = readonly && edited ? v : def;
					return (
						<div className={`prompt-src${on ? "" : " off"}${open ? " open" : ""}`} data-token={tk} key={tk}>
							<div className="prompt-src-row">
								<button
									type="button"
									role="switch"
									aria-checked={on}
									className={`set-switch${on ? " on" : ""}`}
									title={t("promptToggleEnabled")}
									onClick={() => toggleSource(tk, !on)}
								>
									<span className="set-switch-knob" />
								</button>
								<button
									type="button"
									className="prompt-src-main"
									aria-expanded={open}
									onClick={() => {
										const next = open ? null : tk;
										setOpenSource(next);
										if (next) setEditingSource(next);
									}}
								>
									<span className="prompt-src-name">{tt(`promptTok_${tk}`)}</span>
									<span className="prompt-src-desc">{tt(`promptTok_${tk}_desc`)}</span>
								</button>
								{edited ? (
									<span className="prompt-src-flag edited">{t("promptSecEdited")}</span>
								) : (
									<span className="prompt-src-flag" title={readonly ? t("promptReadonlyBadge") : undefined}>
										{t("promptAutoBadge")}
									</span>
								)}
								<span className="prompt-src-meta">≈{effTokens.toLocaleString()}</span>
								<span className="prompt-src-move">
									<button
										type="button"
										className="set-btn-mini"
										disabled={idx === 0}
										title={t("promptMoveUp")}
										onClick={() => moveSource(idx, -1)}
									>
										↑
									</button>
									<button
										type="button"
										className="set-btn-mini"
										disabled={idx === assemblyRows.length - 1}
										title={t("promptMoveDown")}
										onClick={() => moveSource(idx, 1)}
									>
										↓
									</button>
								</span>
								<span className={`prompt-src-chev${open ? " open" : ""}`} aria-hidden="true">
									▾
								</span>
							</div>
							{open && (
								<div className="prompt-src-body">
									<div className="prompt-src-label">
										<span>{tt(`promptSec_${tk}_edit`)}</span>
										<em>{tt(`promptSec_${tk}_hint`)}</em>
									</div>
									{readonly ? (
										<>
											<div
												className={`source-default readonly${shownDef.trim() ? "" : " empty"}`}
												title={t("promptReadonlyTitle")}
											>
												{shownDef.trim() ? (
													<>
														<pre
															className={`source-default-text${
																isLong ? (defaultOpen[tk] ? " expanded" : " clamped") : ""
															}`}
														>
															{shownDef}
														</pre>
														{isLong && (
															<button
																type="button"
																className="source-default-toggle"
																onClick={() => toggleDefault(tk)}
															>
																{defaultOpen[tk] ? t("promptSourceCollapse") : t("promptSourceExpand")}
															</button>
														)}
													</>
												) : (
													<span className="source-default-empty">{t("promptSourceDefaultEmpty")}</span>
												)}
											</div>
											{edited && (
												<div className="prompt-src-foot">
													<button
														type="button"
														className="set-btn-mini"
														title={t("promptReadonlyLockedHint")}
														onClick={() => resetOverride(tk)}
													>
														{t("promptResetSource")}
													</button>
												</div>
											)}
										</>
									) : (
										<>
											<textarea
												className="set-prompt-input override-input"
												rows={Math.min(10, Math.max(1, v.split("\n").length))}
												autoFocus={editingSource === tk}
												placeholder={t("promptOverridePlaceholder")}
												value={v}
												onFocus={(e) => {
													overrideFocus.current = tk;
													setEditingSource(tk);
													const el = e.currentTarget as HTMLTextAreaElement;
													if (el.value && el.value === def) el.setSelectionRange(el.value.length, el.value.length);
												}}
												onBlur={() => {
													if (overrideFocus.current === tk) overrideFocus.current = null;
													const val = promptOverridesDraftRef.current[tk] ?? "";
													if (val.trim() && val === def) {
														resetOverride(tk);
														return;
													}
													commitOverride(tk);
												}}
												onChange={(e) => {
													const val = e.target.value;
													overridesDirtyRef.current.add(tk);
													setPromptOverridesDraft((p) => {
														const next = { ...p, [tk]: val };
														promptOverridesDraftRef.current = next;
														return next;
													});
													scheduleOverrideCommit(tk);
												}}
											/>
											<div className="prompt-src-foot">
												{def.trim() ? (
													<button
														type="button"
														className="source-default-toggle"
														onClick={() => toggleDefault(tk)}
													>
														{defaultOpen[tk] ? t("promptSourceCollapse") : t("promptSecShowDefault")}
													</button>
												) : (
													<span className="set-muted">{t("promptSourceDefaultEmpty")}</span>
												)}
												<span className="prompt-src-foot-spacer" />
												{edited && (
													<button
														type="button"
														className="set-btn-mini"
														onClick={() => resetOverride(tk)}
													>
														{t("promptResetSource")}
													</button>
												)}
											</div>
											{defaultOpen[tk] && def.trim() && (
												<div className="prompt-src-ref" title={t("promptSourceDefaultEditHint")}>
													<div className="prompt-src-ref-head">
														<span className="set-muted">{t("promptSourceRefLabel")}</span>
													</div>
													<pre className="source-default-text expanded">{def}</pre>
													{!edited && (
														<button
															type="button"
															className="override-seed-btn"
															title={t("promptSourceSeedTip")}
															onClick={() => seedFromDefault(tk, def)}
														>
															{t("promptSourceSeedButton")}
														</button>
													)}
												</div>
											)}
										</>
									)}
								</div>
							)}
						</div>
					);
				})}
			</div>
			{offSourceChips.length > 0 && (
				<div className="compose-toolbar">
					<span className="set-field-label set-muted">{t("promptAssemblyOff")}</span>
					{offSourceChips.map((tk) => (
						<button
							key={tk}
							type="button"
							className="token-chip"
							title={t("promptAssemblyAddHint")}
							onClick={() => toggleSource(tk, true)}
						>
							{tt(`promptTok_${tk}`)}
						</button>
					))}
				</div>
			)}
			<div className="compose-toolbar">
				<button type="button" className="set-btn" onClick={resetAllPrompt} disabled={!hasPromptCustom}>
					{t("promptResetAll")}
				</button>
			</div>
		</div>
	);
}
