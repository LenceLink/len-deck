// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ChatInput } from "../../web/src/components/ChatInput.js";
import { TemplateProvider } from "../../web/src/components/PromptTemplates.js";
import { setGoalCompose } from "../../web/src/goal-compose.js";
import { LanguageProvider } from "../../web/src/i18n.js";

let root: Root;
let container: HTMLDivElement;

function renderChatInput(goalModeEnabled: boolean) {
	act(() =>
		root.render(
			createElement(
				LanguageProvider,
				null,
				createElement(
					TemplateProvider,
					null,
					createElement(ChatInput, {
						streaming: false,
						hasMessages: false,
						slashCommands: [],
						modelState: null,
						models: [],
						modelsLoading: false,
						attachments: [],
						onRemoveAttachment: vi.fn(),
						onAddImageFiles: vi.fn(),
						onAddLocalFiles: vi.fn(),
						onNotice: vi.fn(),
						onSent: vi.fn(),
						onManageModels: vi.fn(),
						providerKeys: {},
						quickPhrases: [],
						quickPhrasesEnabled: false,
						goalModeEnabled,
					}),
				),
			),
		),
	);
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	vi.stubGlobal(
		"matchMedia",
		vi.fn().mockImplementation((query: string) => ({
			matches: false,
			media: query,
			onchange: null,
			addListener: vi.fn(),
			removeListener: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			dispatchEvent: vi.fn(),
		})),
	);
	setGoalCompose(false);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(() => {
	setGoalCompose(false);
	act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("goalModeEnabled=false（如 agy 等通用引擎）时不渲染目标靶心按钮并退出 goalMode", () => {
	setGoalCompose(true);
	renderChatInput(false);
	expect(container.querySelector(".goal-toggle")).toBeNull();

	renderChatInput(true);
	expect(container.querySelector(".goal-toggle")).not.toBeNull();
});
