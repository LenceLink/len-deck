import { useEffect, useId, useRef, useState } from "react";
import { FiChevronDown, FiMessageSquare, FiRotateCcw } from "react-icons/fi";
import { useT } from "../i18n";
import { THINKING_VALUES } from "../thinking-levels";
import type { UiSettingsState } from "../types";
import { apiFetch } from "../api-client";
import { DEFAULT_TRANSLATE_PROMPT, MAX_QUICK_ASK_PROMPT_LENGTH, isValidQuickAskTranslatePrompt } from "../quick-ask";
import { FREE_TRANSLATE_MODELS, parseFreeTranslateMode } from "../../../shared/quick-ask-translate";

export type QuickAskPatch = Partial<
	Pick<
		UiSettingsState,
		| "quickAskModel"
		| "quickAskThinking"
		| "quickAskSystemPrompt"
		| "quickAskExplainPrompt"
		| "quickAskTranslateModel"
		| "quickAskTranslateThinking"
		| "quickAskEnabled"
		| "quickAskTranslateEnabled"
		| "quickAskTranslateTarget"
		| "quickAskTranslateStyle"
		| "quickAskTranslatePrompt"
		| "quickAskReferenceMenus"
		| "quickAskConversationScope"
		| "quickAskFolderScope"
	>
>;

// Default prompt bodies are model content (never rewritten by the UI language) and language names
// stay in their own script, so both remain verbatim (data).
const DEFAULT_EXPLAIN_PROMPT = "解释下: {{input}}";
const TARGET_LANGUAGES = [
	["zh-CN", "简体中文"],
	["zh-TW", "繁體中文"],
	["en", "English"],
	["ja", "日本語"],
	["ko", "한국어"],
	["de", "Deutsch"],
	["fr", "Français"],
	["es", "Español"],
	["ru", "Русский"],
	["pt", "Português"],
	["it", "Italiano"],
	["tr", "Türkçe"],
] as const;
const PROMPTS = [
	{
		field: "quickAskSystemPrompt",
		id: "system",
		label: "quickAskSystemPrompt",
		hint: "quickAskSystemPromptHint",
		reset: "quickAskResetSystemPrompt",
		fallback: "",
	},
	{
		field: "quickAskExplainPrompt",
		id: "explain",
		label: "quickAskExplainPrompt",
		hint: "quickAskExplainPromptHint",
		reset: "quickAskResetExplainPrompt",
		fallback: DEFAULT_EXPLAIN_PROMPT,
	},
	{
		field: "quickAskTranslatePrompt",
		id: "translate",
		label: "quickAskTranslatePrompt",
		hint: "quickAskTranslatePromptHint",
		reset: "quickAskResetTranslatePrompt",
		fallback: DEFAULT_TRANSLATE_PROMPT,
	},
] as const;
type PromptField = (typeof PROMPTS)[number]["field"];

function promptErrorKey(
	field: PromptField,
	value: string,
): "quickAskPromptTooLong" | "quickAskTranslatePromptInvalid" | null {
	if (value.length > MAX_QUICK_ASK_PROMPT_LENGTH) return "quickAskPromptTooLong";
	if (field === "quickAskTranslatePrompt" && !isValidQuickAskTranslatePrompt(value)) {
		return "quickAskTranslatePromptInvalid";
	}
	return null;
}

export function QuickAskSettings({
	settings,
	onChange,
}: {
	settings: UiSettingsState;
	onChange: (patch: QuickAskPatch) => void;
}) {
	const t = useT();
	const id = useId();
	const systemPrompt = settings.quickAskSystemPrompt ?? "";
	const explainPrompt = settings.quickAskExplainPrompt ?? DEFAULT_EXPLAIN_PROMPT;
	const translatePrompt = settings.quickAskTranslatePrompt ?? DEFAULT_TRANSLATE_PROMPT;
	const [drafts, setDrafts] = useState<Record<PromptField, string>>({
		quickAskSystemPrompt: systemPrompt,
		quickAskExplainPrompt: explainPrompt,
		quickAskTranslatePrompt: translatePrompt,
	});
	const [editing, setEditing] = useState<PromptField | null>(null);
	const [invalidPrompt, setInvalidPrompt] = useState<PromptField | null>(null);
	const [scopeExpanded, setScopeExpanded] = useState(false);
	const focused = useRef<PromptField | null>(null);
	const pendingDrafts = useRef<QuickAskPatch>({});
	// 点击“恢复默认”时 mousedown 先于 textarea blur：记录目标字段，避免失焦先把旧草稿保存一遍。
	const resettingPrompt = useRef<PromptField | null>(null);
	const draftsRef = useRef(drafts);
	function updateDraft(field: PromptField, value: string) {
		// 同步维护 ref，避免失焦保存后立即点击折叠/切换时读到旧闭包 drafts。
		draftsRef.current = { ...draftsRef.current, [field]: value };
		setDrafts(draftsRef.current);
	}
	const saveRef = useRef(onChange);
	useEffect(() => {
		saveRef.current = onChange;
	}, [onChange]);
	useEffect(
		() => () => {
			const patch = pendingDrafts.current;
			pendingDrafts.current = {};
			// 卸载时同样拦截无效翻译模板，避免失焦/关闭面板把坏模板写进设置。
			for (const field of Object.keys(patch) as PromptField[]) {
				const value = patch[field];
				if (typeof value === "string" && promptErrorKey(field, value)) delete patch[field];
			}
			if (Object.keys(patch).length) saveRef.current(patch);
		},
		[],
	);
	useEffect(() => {
		const saved = {
			quickAskSystemPrompt: systemPrompt,
			quickAskExplainPrompt: explainPrompt,
			quickAskTranslatePrompt: translatePrompt,
		};
		const synced: PromptField[] = [];
		for (const { field } of PROMPTS) {
			if (focused.current !== field && pendingDrafts.current[field] === undefined) synced.push(field);
		}
		if (!synced.length) return;
		const next = { ...draftsRef.current };
		for (const field of synced) next[field] = saved[field];
		draftsRef.current = next;
		setDrafts(next);
		// 外部设置刷新为有效值时，清掉此前残留的无效草稿报错，避免文本已恢复却无法收起编辑器。
		setInvalidPrompt((current) =>
			current && synced.includes(current) && !promptErrorKey(current, saved[current]) ? null : current,
		);
	}, [systemPrompt, explainPrompt, translatePrompt]);
	function savePrompt(field: PromptField): boolean {
		const pending = pendingDrafts.current[field];
		const value = pending !== undefined ? pending : draftsRef.current[field];
		if (pending !== undefined) {
			delete pendingDrafts.current[field];
			updateDraft(field, pending);
		}
		if (promptErrorKey(field, value)) {
			setInvalidPrompt(field);
			return false;
		}
		setInvalidPrompt((current) => (current === field ? null : current));
		if (
			pending !== undefined &&
			pending !== (settings[field] ?? PROMPTS.find((prompt) => prompt.field === field)!.fallback)
		) {
			onChange({ [field]: pending });
		}
		return true;
	}
	function toggleEditor(field: PromptField) {
		// savePrompt 已按最终生效草稿校验并维护错误态，这里不再复验闭包里的旧 drafts。
		if (editing && !savePrompt(editing)) return;
		focused.current = null;
		setEditing(editing === field ? null : field);
	}
	const model = settings.quickAskModel ?? "";
	const translateModel = settings.quickAskTranslateModel ?? "";
	const isFreeTranslate = parseFreeTranslateMode(translateModel) !== null;
	const [availableModels, setAvailableModels] = useState<UiSettingsState["subagentModels"] | null>(null);
	const [catalogError, setCatalogError] = useState("");
	const models = availableModels ?? settings.subagentModels;
	useEffect(() => {
		const controller = new AbortController();
		void (async () => {
			try {
				const response = await apiFetch("/api/quick-ask/models", { signal: controller.signal });
				const result = (await response.json()) as { models?: UiSettingsState["subagentModels"]; error?: string };
				if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
				if (!Array.isArray(result.models)) throw new Error("Invalid model catalog");
				if (!controller.signal.aborted) setAvailableModels(result.models);
			} catch (error) {
				if (!controller.signal.aborted) setCatalogError(error instanceof Error ? error.message : String(error));
			}
		})();
		return () => controller.abort();
	}, []);

	return (
		<div className="set-section quick-ask-settings-panel">
			<div className="set-section-title">
				<FiMessageSquare className="set-section-icon" />
				{t("quickAskSettingsTitle")}
			</div>
			<p className="quick-ask-settings-intro">{t("quickAskSettingsDesc")}</p>
			<section className="quick-ask-settings-group" aria-labelledby={id + "-basics"}>
				<h3 className="quick-ask-settings-heading" id={id + "-basics"}>
					{t("quickAskBasics")}
				</h3>
				<label className="quick-ask-settings-toggle" htmlFor={id + "-enabled"}>
					<span className="quick-ask-settings-copy">
						<span>{t("quickAskEnabled")}</span>
						<span className="quick-ask-settings-hint" id={id + "-enabled-hint"}>
							{t("quickAskEnabledHint")}
						</span>
					</span>
					<input
						id={id + "-enabled"}
						aria-label={t("quickAskEnabled")}
						type="checkbox"
						checked={settings.quickAskEnabled ?? true}
						aria-describedby={id + "-enabled-hint"}
						onChange={(e) => onChange({ quickAskEnabled: e.target.checked })}
					/>
				</label>
				<div className="quick-ask-settings-pair">
					<label className="quick-ask-settings-field" htmlFor={id + "-model"}>
						<span>{t("quickAskModel")}</span>
						<select
							id={id + "-model"}
							aria-label={t("quickAskModel")}
							className="quick-ask-settings-select"
							value={model}
							onChange={(e) => onChange({ quickAskModel: e.target.value || null })}
						>
							<option value="">{t("quickAskFollowModel")}</option>
							{model && !models.some((m) => m.provider + "/" + m.id === model) && (
								<option value={model}>{model}</option>
							)}
							{models.map((m) => (
								<option key={m.provider + "/" + m.id} value={m.provider + "/" + m.id}>
									{m.label}
								</option>
							))}
						</select>
					</label>
					<label className="quick-ask-settings-field" htmlFor={id + "-thinking"}>
						<span>{t("quickAskThinking")}</span>
						<select
							id={id + "-thinking"}
							aria-label={t("quickAskThinking")}
							className="quick-ask-settings-select"
							value={settings.quickAskThinking ?? "off"}
							onChange={(e) => onChange({ quickAskThinking: e.target.value as UiSettingsState["quickAskThinking"] })}
						>
							{THINKING_VALUES.map((value) => (
								<option key={value} value={value}>
									{t(`thinking.${value}`)}
								</option>
							))}
						</select>
					</label>
				</div>
				{catalogError && (
					<p className="quick-ask-settings-hint" role="alert">
						{t("quickAskError")}: {catalogError}
					</p>
				)}
			</section>
			<section className="quick-ask-settings-group" aria-labelledby={id + "-translation"}>
				<h3 className="quick-ask-settings-heading" id={id + "-translation"}>
					{t("quickAskSelectionTranslation")}
				</h3>
				<label className="quick-ask-settings-toggle" htmlFor={id + "-translate-enabled"}>
					<span className="quick-ask-settings-copy">
						<span>{t("quickAskTranslateEnabled")}</span>
						<span className="quick-ask-settings-hint" id={id + "-translate-enabled-hint"}>
							{t("quickAskTranslateEnabledHint")}
						</span>
					</span>
					<input
						id={id + "-translate-enabled"}
						aria-label={t("quickAskTranslateEnabled")}
						type="checkbox"
						checked={settings.quickAskTranslateEnabled ?? true}
						aria-describedby={id + "-translate-enabled-hint"}
						onChange={(e) => onChange({ quickAskTranslateEnabled: e.target.checked })}
					/>
				</label>
				<div className="quick-ask-settings-pair">
					<label className="quick-ask-settings-field" htmlFor={id + "-translate-model"}>
						<span>{t("quickAskTranslateModel")}</span>
						<select
							id={id + "-translate-model"}
							aria-label={t("quickAskTranslateModel")}
							className="quick-ask-settings-select"
							value={translateModel}
							onChange={(e) => onChange({ quickAskTranslateModel: e.target.value || null })}
						>
							{FREE_TRANSLATE_MODELS.map((item) => (
								<option key={item.value} value={item.value}>
									{item.label}
								</option>
							))}
							<option value="">{t("quickAskTranslateFollowModel")}</option>
							{translateModel &&
								!isFreeTranslate &&
								!models.some((m) => m.provider + "/" + m.id === translateModel) && (
									<option value={translateModel}>{translateModel}</option>
								)}
							{models.map((m) => (
								<option key={m.provider + "/" + m.id} value={m.provider + "/" + m.id}>
									{m.label}
								</option>
							))}
						</select>
					</label>
					<label className="quick-ask-settings-field" htmlFor={id + "-translate-thinking"}>
						<span>{t("quickAskTranslateThinking")}</span>
						<select
							id={id + "-translate-thinking"}
							aria-label={t("quickAskTranslateThinking")}
							className="quick-ask-settings-select"
							disabled={isFreeTranslate}
							value={settings.quickAskTranslateThinking ?? "off"}
							onChange={(e) =>
								onChange({ quickAskTranslateThinking: e.target.value as UiSettingsState["quickAskTranslateThinking"] })
							}
						>
							{THINKING_VALUES.map((value) => (
								<option key={value} value={value}>
									{t(`thinking.${value}`)}
								</option>
							))}
						</select>
					</label>
				</div>
				<div className="quick-ask-settings-pair">
					<label className="quick-ask-settings-field" htmlFor={id + "-target"}>
						<span>{t("quickAskTargetLanguage")}</span>
						<select
							id={id + "-target"}
							aria-label={t("quickAskTargetLanguage")}
							className="quick-ask-settings-select"
							value={settings.quickAskTranslateTarget ?? "auto"}
							onChange={(e) =>
								onChange({ quickAskTranslateTarget: e.target.value as UiSettingsState["quickAskTranslateTarget"] })
							}
						>
							<option value="auto">{t("quickAskTargetAuto")}</option>
							{TARGET_LANGUAGES.map(([value, label]) => (
								<option key={value} value={value}>
									{label}
								</option>
							))}
						</select>
					</label>
					<label className="quick-ask-settings-field" htmlFor={id + "-style"}>
						<span>{t("quickAskTranslateStyle")}</span>
						<select
							id={id + "-style"}
							aria-label={t("quickAskTranslateStyle")}
							className="quick-ask-settings-select"
							disabled={isFreeTranslate}
							value={settings.quickAskTranslateStyle ?? "natural"}
							onChange={(e) =>
								onChange({ quickAskTranslateStyle: e.target.value as UiSettingsState["quickAskTranslateStyle"] })
							}
						>
							<option value="natural">{t("quickAskStyleNatural")}</option>
							<option value="literal">{t("quickAskStyleLiteral")}</option>
							<option value="technical">{t("quickAskStyleTechnical")}</option>
						</select>
					</label>
				</div>
			</section>
			<section className="quick-ask-settings-group" aria-labelledby={id + "-references"}>
				<h3 className="quick-ask-settings-heading" id={id + "-references"}>
					{t("quickAskAttach")}
				</h3>
				<label className="quick-ask-settings-toggle" htmlFor={id + "-reference-menus"}>
					<span className="quick-ask-settings-copy">
						<span>{t("quickAskReferenceMenus")}</span>
						<span className="quick-ask-settings-hint" id={id + "-reference-menus-hint"}>
							{t("quickAskReferenceMenusHint")}
						</span>
					</span>
					<input
						id={id + "-reference-menus"}
						aria-label={t("quickAskReferenceMenus")}
						type="checkbox"
						checked={settings.quickAskReferenceMenus ?? true}
						aria-describedby={id + "-reference-menus-hint"}
						onChange={(e) => onChange({ quickAskReferenceMenus: e.target.checked })}
					/>
				</label>
				<button
					type="button"
					className="quick-ask-settings-disclosure"
					aria-expanded={scopeExpanded}
					aria-controls={id + "-scope"}
					onClick={() => setScopeExpanded(!scopeExpanded)}
				>
					<span>{t("quickAskReferenceScope")}</span>
					<span className="quick-ask-settings-disclosure-value">
						{t(
							settings.quickAskConversationScope === "full" ? "quickAskConversationFull" : "quickAskConversationRecent",
						)}{" "}
						· {t(settings.quickAskFolderScope === "content" ? "quickAskFolderContent" : "quickAskFolderListing")}
					</span>
					<FiChevronDown aria-hidden="true" />
				</button>
				{scopeExpanded && (
					<div className="quick-ask-settings-scope" id={id + "-scope"}>
						<div className="quick-ask-settings-pair">
							<label className="quick-ask-settings-field" htmlFor={id + "-conversation-scope"}>
								<span>{t("quickAskConversationScope")}</span>
								<select
									id={id + "-conversation-scope"}
									aria-label={t("quickAskConversationScope")}
									className="quick-ask-settings-select"
									value={settings.quickAskConversationScope ?? "recent"}
									onChange={(e) =>
										onChange({
											quickAskConversationScope: e.target.value as UiSettingsState["quickAskConversationScope"],
										})
									}
								>
									<option value="recent">{t("quickAskConversationRecent")}</option>
									<option value="full">{t("quickAskConversationFull")}</option>
								</select>
							</label>
							<label className="quick-ask-settings-field" htmlFor={id + "-folder-scope"}>
								<span>{t("quickAskFolderScope")}</span>
								<select
									id={id + "-folder-scope"}
									aria-label={t("quickAskFolderScope")}
									className="quick-ask-settings-select"
									value={settings.quickAskFolderScope ?? "listing"}
									onChange={(e) =>
										onChange({ quickAskFolderScope: e.target.value as UiSettingsState["quickAskFolderScope"] })
									}
								>
									<option value="listing">{t("quickAskFolderListing")}</option>
									<option value="content">{t("quickAskFolderContent")}</option>
								</select>
							</label>
						</div>
						<p className="quick-ask-settings-hint">{t("quickAskReferenceScopeHint")}</p>
					</div>
				)}
			</section>
			<section className="quick-ask-settings-group" aria-labelledby={id + "-prompts"}>
				<h3 className="quick-ask-settings-heading" id={id + "-prompts"}>
					{t("quickAskPrompts")}
				</h3>
				{PROMPTS.map(({ field, id: suffix, label, hint, reset, fallback }) => {
					const errorKey = invalidPrompt === field ? promptErrorKey(field, drafts[field]) : null;
					return (
						<div className="quick-ask-settings-prompt" key={field}>
							<button
								type="button"
								className="quick-ask-settings-disclosure"
								aria-expanded={editing === field}
								aria-controls={id + "-" + suffix + "-editor"}
								onClick={() => toggleEditor(field)}
							>
								<span>{t(label)}</span>
								<span className="quick-ask-settings-preview">{drafts[field].trim() || t("quickAskPromptEmpty")}</span>
								<FiChevronDown aria-hidden="true" />
							</button>
							{editing === field && (
								<div className="quick-ask-settings-editor" id={id + "-" + suffix + "-editor"}>
									<textarea
										id={id + "-" + suffix}
										className="quick-ask-settings-textarea"
										rows={4}
										value={drafts[field]}
										placeholder={fallback}
										aria-label={t(label)}
										aria-invalid={errorKey !== null}
										aria-describedby={
											id + "-" + suffix + "-hint" + (errorKey ? " " + id + "-" + suffix + "-error" : "")
										}
										onFocus={() => {
											focused.current = field;
										}}
										onChange={(e) => {
											const value = e.target.value;
											pendingDrafts.current[field] =
												field === "quickAskSystemPrompt" || value.trim() ? value : fallback;
											if (invalidPrompt === field) setInvalidPrompt(null);
											updateDraft(field, value);
										}}
										onBlur={() => {
											focused.current = null;
											if (resettingPrompt.current !== field) savePrompt(field);
										}}
									/>
									{errorKey && (
										<p className="quick-ask-settings-error" id={id + "-" + suffix + "-error"} role="alert">
											{t(errorKey, { max: MAX_QUICK_ASK_PROMPT_LENGTH })}
										</p>
									)}
									<div className="quick-ask-settings-editor-footer">
										<p className="quick-ask-settings-hint" id={id + "-" + suffix + "-hint"}>
											{t(hint, { defaultPrompt: fallback })}
										</p>
										<button
											type="button"
											className="quick-ask-settings-reset"
											disabled={drafts[field] === fallback && (settings[field] ?? fallback) === fallback}
											onMouseDown={(e) => {
												// 阻止按钮抢焦点导致 textarea 先失焦保存草稿，再触发 onClick 保存默认。
												e.preventDefault();
												resettingPrompt.current = field;
											}}
											onMouseUp={() => {
												if (resettingPrompt.current === field) resettingPrompt.current = null;
											}}
											onMouseLeave={() => {
												if (resettingPrompt.current === field) resettingPrompt.current = null;
											}}
											onClick={() => {
												resettingPrompt.current = null;
												delete pendingDrafts.current[field];
												setInvalidPrompt((current) => (current === field ? null : current));
												updateDraft(field, fallback);
												onChange({ [field]: fallback });
											}}
										>
											<FiRotateCcw aria-hidden="true" />
											{t(reset)}
										</button>
									</div>
								</div>
							)}
						</div>
					);
				})}
			</section>
		</div>
	);
}
