// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QuickAskSettings, type QuickAskPatch } from "../../web/src/components/QuickAskSettings.js";
import { DEFAULT_TRANSLATE_PROMPT, MAX_QUICK_ASK_PROMPT_LENGTH } from "../../web/src/quick-ask.js";
import { useEscapeKey } from "../../web/src/shortcut-stack.js";
import type { UiSettingsState } from "../../web/src/types.js";

vi.mock("../../web/src/i18n", () => ({ useT: () => (key: string) => key }));

let root: Root | undefined;
const settings = {
	quickAskEnabled: true,
	quickAskModel: null,
	quickAskThinking: "off",
	quickAskSystemPrompt: "Original system prompt",
	quickAskExplainPrompt: "Original {{input}}",
	quickAskTranslateModel: null,
	quickAskTranslateEnabled: true,
	quickAskTranslateTarget: "auto",
	quickAskTranslateStyle: "natural",
	quickAskTranslatePrompt: "Translate {{input}} into {{targetLanguage}}",
	quickAskReferenceMenus: true,
	quickAskConversationScope: "recent",
	quickAskFolderScope: "listing",
	subagentModels: [],
} as any as UiSettingsState;

beforeEach(() => {
	vi.stubGlobal(
		"fetch",
		vi.fn().mockResolvedValue({
			ok: true,
			json: async () => ({ models: [{ provider: "vendor", id: "model", label: "Vendor model" }] }),
		}),
	);
});
afterEach(() => {
	if (root) act(() => root!.unmount());
	root = undefined;
	document.body.innerHTML = "";
	vi.unstubAllGlobals();
});

function SettingsHarness({
	onChange,
	value = settings,
}: {
	onChange: (patch: QuickAskPatch) => void;
	value?: UiSettingsState;
}) {
	const [open, setOpen] = useState(true);
	useEscapeKey(() => setOpen(false), open);
	return open ? createElement(QuickAskSettings, { settings: value, onChange }) : null;
}

async function mount(onChange: (patch: QuickAskPatch) => void) {
	const host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root!.render(createElement(SettingsHarness, { onChange })));
}
function click(selector: string) {
	const button = document.querySelector<HTMLButtonElement>(selector)!;
	expect(button).not.toBeNull();
	act(() => button.click());
}
function edit(field: string, value: string) {
	if (!document.querySelector(`textarea[id$="-${field}"]`)) click(`button[aria-controls$="-${field}-editor"]`);
	const input = document.querySelector<HTMLTextAreaElement>(`textarea[id$="-${field}"]`)!;
	act(() => input.focus());
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	return input;
}
function escape() {
	act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
}

describe("quick ask settings draft flush on close", () => {
	it.each([
		["system", "quickAskSystemPrompt", "Changed popup instructions", "Changed popup instructions"],
		["system", "quickAskSystemPrompt", "", ""],
		["system", "quickAskSystemPrompt", "  ", "  "],
		["explain", "quickAskExplainPrompt", "Explain {{input}} briefly", "Explain {{input}} briefly"],
		["explain", "quickAskExplainPrompt", "  ", "解释下: {{input}}"],
		[
			"translate",
			"quickAskTranslatePrompt",
			"Translate {{input}} into {{targetLanguage}} literally",
			"Translate {{input}} into {{targetLanguage}} literally",
		],
		["translate", "quickAskTranslatePrompt", "  ", DEFAULT_TRANSLATE_PROMPT],
	])("saves the focused %s draft when Escape unmounts settings without blur (%j)", async (field, key, draft, saved) => {
		const onChange = vi.fn();
		await mount(onChange);
		const input = edit(field, draft);
		expect(document.activeElement).toBe(input);
		expect(onChange).not.toHaveBeenCalled();
		escape();
		expect(document.querySelector("textarea")).toBeNull();
		expect(onChange).toHaveBeenCalledExactlyOnceWith({ [key]: saved });
	});

	it("does not submit an already saved blur draft again when closing", async () => {
		const onChange = vi.fn();
		await mount(onChange);
		const input = edit("system", "Saved on blur");
		act(() => input.blur());
		expect(onChange).toHaveBeenCalledExactlyOnceWith({ quickAskSystemPrompt: "Saved on blur" });
		escape();
		expect(onChange).toHaveBeenCalledTimes(1);
	});

	it("does not submit untouched settings when closing", async () => {
		const onChange = vi.fn();
		await mount(onChange);
		escape();
		expect(onChange).not.toHaveBeenCalled();
	});

	it("shows four compact groups with collapsed scopes and prompt editors", async () => {
		await mount(vi.fn());
		expect([...document.querySelectorAll("h3")].map((heading) => heading.textContent)).toEqual([
			"quickAskBasics",
			"quickAskSelectionTranslation",
			"quickAskAttach",
			"quickAskPrompts",
		]);
		expect(document.querySelectorAll("textarea")).toHaveLength(0);
		expect(document.querySelector('select[id$="-conversation-scope"]')).toBeNull();
		expect(document.querySelector('select[id$="-model"]')!.parentElement!.parentElement).toBe(
			document.querySelector('select[id$="-thinking"]')!.parentElement!.parentElement,
		);
		expect(document.querySelector('select[id$="-target"]')!.parentElement!.parentElement).toBe(
			document.querySelector('select[id$="-style"]')!.parentElement!.parentElement,
		);
		expect(document.querySelector('select[id$="-translate-thinking"]')!.getAttribute("aria-label")).toBe(
			"quickAskTranslateThinking",
		);
	});

	it("saves drafts when switching and collapsing editors, keeping only one open", async () => {
		const onChange = vi.fn();
		await mount(onChange);
		edit("system", "New system rules");
		edit("explain", "New explanation {{input}}");
		expect(document.querySelectorAll("textarea")).toHaveLength(1);
		expect(onChange).toHaveBeenNthCalledWith(1, { quickAskSystemPrompt: "New system rules" });
		edit("translate", "New translation {{input}} {{targetLanguage}}");
		expect(onChange).toHaveBeenNthCalledWith(2, { quickAskExplainPrompt: "New explanation {{input}}" });
		click('button[aria-controls$="-translate-editor"]');
		expect(document.querySelectorAll("textarea")).toHaveLength(0);
		expect(onChange).toHaveBeenNthCalledWith(3, {
			quickAskTranslatePrompt: "New translation {{input}} {{targetLanguage}}",
		});
		click('button[aria-controls$="-system-editor"]');
		expect(document.querySelector<HTMLTextAreaElement>('textarea[id$="-system"]')!.value).toBe("New system rules");
		escape();
		expect(onChange).toHaveBeenCalledTimes(3);
	});

	it("keeps a focused draft when another saved setting refreshes", async () => {
		const onChange = vi.fn();
		await mount(onChange);
		edit("translate", "Unsaved translation {{input}} → {{targetLanguage}}");
		await act(async () =>
			root!.render(
				createElement(SettingsHarness, {
					onChange,
					value: {
						...settings,
						quickAskSystemPrompt: "External change",
						quickAskTranslatePrompt: "External translation",
					},
				}),
			),
		);
		expect(document.querySelector<HTMLTextAreaElement>('textarea[id$="-translate"]')!.value).toBe(
			"Unsaved translation {{input}} → {{targetLanguage}}",
		);
		escape();
		expect(onChange).toHaveBeenCalledExactlyOnceWith({
			quickAskTranslatePrompt: "Unsaved translation {{input}} → {{targetLanguage}}",
		});
	});

	it("blocks saving an invalid translation template and shows an error until fixed", async () => {
		const onChange = vi.fn();
		await mount(onChange);
		const input = edit("translate", "Translate {{input}} literally");
		act(() => input.blur());
		expect(onChange).not.toHaveBeenCalled();
		const alert = document.querySelector('[role="alert"]');
		expect(alert?.textContent).toBe("quickAskTranslatePromptInvalid");
		expect(input.getAttribute("aria-invalid")).toBe("true");
		// 无效草稿下关闭编辑器会被拦截，保留错误提示。
		click('button[aria-controls$="-translate-editor"]');
		expect(document.querySelector('textarea[id$="-translate"]')).not.toBeNull();
		const fixed = edit("translate", "Translate {{input}} into {{targetLanguage}} literally");
		expect(document.querySelector('[role="alert"]')).toBeNull();
		act(() => fixed.blur());
		expect(onChange).toHaveBeenCalledExactlyOnceWith({
			quickAskTranslatePrompt: "Translate {{input}} into {{targetLanguage}} literally",
		});
	});

	it("does not flush an invalid translation draft when settings unmount", async () => {
		const onChange = vi.fn();
		await mount(onChange);
		edit("translate", "Translate into {{targetLanguage}} literally");
		escape();
		expect(document.querySelector("textarea")).toBeNull();
		expect(onChange).not.toHaveBeenCalled();
	});

	it("saves a cleared translation template as default and closes without stale-draft blocking", async () => {
		const onChange = vi.fn();
		await mount(onChange);
		edit("translate", "");
		click('button[aria-controls$="-translate-editor"]');
		expect(onChange).toHaveBeenCalledExactlyOnceWith({ quickAskTranslatePrompt: DEFAULT_TRANSLATE_PROMPT });
		expect(document.querySelector('textarea[id$="-translate"]')).toBeNull();
	});

	it("saves a cleared translation template as default when switching editors", async () => {
		const onChange = vi.fn();
		await mount(onChange);
		edit("translate", "");
		click('button[aria-controls$="-system-editor"]');
		expect(onChange).toHaveBeenCalledExactlyOnceWith({ quickAskTranslatePrompt: DEFAULT_TRANSLATE_PROMPT });
		expect(document.querySelector<HTMLTextAreaElement>('textarea[id$="-system"]')!.value).toBe(
			"Original system prompt",
		);
	});

	it("clears an invalid prompt error when external settings refresh with a valid value", async () => {
		const onChange = vi.fn();
		await mount(onChange);
		const input = edit("translate", "Translate {{input}} literally");
		act(() => input.blur());
		expect(document.querySelector('[role="alert"]')?.textContent).toBe("quickAskTranslatePromptInvalid");
		await act(async () =>
			root!.render(
				createElement(SettingsHarness, {
					onChange,
					value: { ...settings, quickAskTranslatePrompt: "External {{input}} -> {{targetLanguage}}" },
				}),
			),
		);
		expect(document.querySelector('[role="alert"]')).toBeNull();
		expect(document.querySelector<HTMLTextAreaElement>('textarea[id$="-translate"]')!.value).toBe(
			"External {{input}} -> {{targetLanguage}}",
		);
	});

	it("blocks an overly long prompt with a localized length error", async () => {
		const onChange = vi.fn();
		await mount(onChange);
		const input = edit("translate", `{{input}} {{targetLanguage}} ${"x".repeat(MAX_QUICK_ASK_PROMPT_LENGTH)}`);
		act(() => input.blur());
		expect(onChange).not.toHaveBeenCalled();
		expect(document.querySelector('[role="alert"]')?.textContent).toBe("quickAskPromptTooLong");
		expect(input.getAttribute("aria-invalid")).toBe("true");
	});

	it.each([
		["system", "quickAskSystemPrompt", ""],
		["explain", "quickAskExplainPrompt", "解释下: {{input}}"],
		["translate", "quickAskTranslatePrompt", DEFAULT_TRANSLATE_PROMPT],
	])("resets only the %s prompt", async (field, key, fallback) => {
		const onChange = vi.fn();
		await mount(onChange);
		edit(field, "A pending custom prompt");
		click(".quick-ask-settings-reset");
		expect(onChange).toHaveBeenCalledExactlyOnceWith({ [key]: fallback });
		expect(document.querySelector<HTMLTextAreaElement>(`textarea[id$="-${field}"]`)!.value).toBe(fallback);
		escape();
		expect(onChange).toHaveBeenCalledTimes(1);
	});

	it("点击恢复默认不会因 textarea 失焦先保存草稿再保存默认", async () => {
		const onChange = vi.fn();
		await mount(onChange);
		const input = edit("translate", "Custom {{input}} into {{targetLanguage}}");
		const reset = document.querySelector<HTMLButtonElement>(".quick-ask-settings-reset")!;
		const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
		act(() => {
			reset.dispatchEvent(down);
		});
		expect(down.defaultPrevented).toBe(true);
		// 浏览器中 preventDefault 会阻止 textarea 失焦；这里额外模拟失焦，验证守卫也不会保存旧草稿。
		act(() => input.blur());
		act(() => reset.click());
		expect(onChange).toHaveBeenCalledExactlyOnceWith({ quickAskTranslatePrompt: DEFAULT_TRANSLATE_PROMPT });
	});

	it("persists checkbox values independently", async () => {
		const onChange = vi.fn();
		await mount(onChange);
		for (const [suffix, patch] of [
			["enabled", { quickAskEnabled: false }],
			["translate-enabled", { quickAskTranslateEnabled: false }],
			["reference-menus", { quickAskReferenceMenus: false }],
		] as const) {
			click(`input[id$="-${suffix}"]`);
			expect(onChange).toHaveBeenLastCalledWith(patch);
		}
	});

	it("persists select values instead of translated labels, including optional scopes", async () => {
		const onChange = vi.fn();
		await mount(onChange);
		click('button[aria-controls$="-scope"]');
		const quickAskModels = document.querySelector<HTMLSelectElement>('select[id$="-model"]')!;
		const translateModels = document.querySelector<HTMLSelectElement>('select[id$="-translate-model"]')!;
		expect([...translateModels.options].map((option) => option.value)).toEqual([
			"free/auto",
			"free/google",
			"free/edge",
			...[...quickAskModels.options].map((option) => option.value),
		]);
		expect(translateModels.options[3].textContent).toBe("quickAskTranslateFollowModel");
		for (const [suffix, value, key] of [
			["translate-model", "vendor/model", "quickAskTranslateModel"],
			["target", "zh-TW", "quickAskTranslateTarget"],
			["style", "technical", "quickAskTranslateStyle"],
			["thinking", "high", "quickAskThinking"],
			["conversation-scope", "full", "quickAskConversationScope"],
			["folder-scope", "content", "quickAskFolderScope"],
		] as const) {
			const select = document.querySelector<HTMLSelectElement>(`select[id$="-${suffix}"]`)!;
			act(() => {
				select.value = value;
				select.dispatchEvent(new Event("change", { bubbles: true }));
			});
			expect(onChange).toHaveBeenLastCalledWith({ [key]: value });
		}
		const target = document.querySelector<HTMLSelectElement>('select[id$="-target"]')!;
		expect([...target.options].map((option) => option.value)).toEqual([
			"auto",
			"zh-CN",
			"zh-TW",
			"en",
			"ja",
			"ko",
			"de",
			"fr",
			"es",
			"ru",
			"pt",
			"it",
			"tr",
		]);
	});
});
