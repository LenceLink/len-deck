// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { ChatInput } from "../../web/src/components/ChatInput.js";
import { TemplateProvider } from "../../web/src/components/PromptTemplates.js";
import { resetAppGlobals, setAppGlobals, setAppSend } from "../../web/src/app-globals.js";
import { LanguageProvider } from "../../web/src/i18n.js";
import {
	composeToComposer,
	insertTextAtCursor,
	removeMentionFromComposer,
	resetComposerSinks,
} from "../../web/src/composer-bridge.js";
import { referenceBotInComposer } from "../../web/src/bot-reference.js";

let root: Root | null = null;
const SID = "mirror-session";
const DRAFT_KEY = `pi-web-ui:composer-draft:${SID}`;

function mount(props: Record<string, unknown> = {}) {
	setAppGlobals({ ready: true, cwd: "/tmp/project", engine: "pi" });
	setAppSend(() => true);
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	const render = (nextProps: Record<string, unknown> = {}) => {
		act(() => {
			root!.render(
				createElement(
					LanguageProvider,
					null,
					createElement(TemplateProvider, {
						currentModelId: null,
						children: createElement(ChatInput, {
							streaming: false,
							hasMessages: false,
							slashCommands: [],
							modelState: null,
							models: [],
							modelsLoading: false,
							attachments: [],
							onRemoveAttachment: () => {},
							onAddImageFiles: () => {},
							onAddLocalFiles: () => {},
							onNotice: () => {},
							onSent: () => {},
							onManageModels: () => {},
							providerKeys: {},
							quickPhrases: [],
							quickPhrasesEnabled: false,
							sessionId: SID,
							conversationId: "c1",
							...props,
							...nextProps,
						}),
					}),
				),
			);
		});
	};
	render();
	return { container, rerender: render };
}

const textarea = (container: HTMLElement) => container.querySelector("textarea") as HTMLTextAreaElement;
const draftText = () => {
	const raw = localStorage.getItem(DRAFT_KEY);
	return raw ? (JSON.parse(raw) as { text: string }).text : null;
};

function typeText(container: HTMLElement, value: string) {
	const ta = textarea(container);
	const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
	act(() => {
		setter.call(ta, value);
		ta.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

function placeCaretAtEnd(container: HTMLElement) {
	const ta = textarea(container);
	act(() => {
		ta.selectionStart = ta.selectionEnd = ta.value.length;
	});
}

function pressKey(container: HTMLElement, key: string) {
	act(() => {
		textarea(container).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
	});
}

afterEach(() => {
	resetComposerSinks();
	resetAppGlobals();
	setAppSend(null);
	if (root) {
		act(() => root!.unmount());
		root = null;
	}
	document.body.innerHTML = "";
	try {
		localStorage.clear();
	} catch {}
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
});

describe("ChatInput 外部/非键盘写入走统一镜像与草稿落盘", () => {
	it("pi-web:fill 同步 textarea、镜像 ref 与本地草稿", () => {
		const { container } = mount();
		act(() => {
			window.dispatchEvent(new CustomEvent("pi-web:fill", { detail: "filled text" }));
		});
		expect(textarea(container).value).toBe("filled text");
		expect(draftText()).toBe("filled text");

		placeCaretAtEnd(container);
		act(() => {
			insertTextAtCursor("!");
		});
		expect(textarea(container).value).toBe("filled text !");
		expect(draftText()).toBe("filled text !");
	});

	it("registerDraftSink（composeToComposer）同步镜像 ref 与本地草稿", () => {
		const { container } = mount();
		act(() => {
			composeToComposer({ text: "from bridge" });
		});
		expect(textarea(container).value).toBe("from bridge");
		expect(draftText()).toBe("from bridge");

		placeCaretAtEnd(container);
		act(() => {
			insertTextAtCursor("?");
		});
		expect(textarea(container).value).toBe("from bridge ?");
	});

	it("recallDrafts 回填同步镜像 ref 与本地草稿", () => {
		const { container, rerender } = mount();
		rerender({ recallDrafts: [{ text: "recalled draft", seq: 1 }] });
		expect(textarea(container).value).toBe("recalled draft");
		expect(draftText()).toBe("recalled draft");

		placeCaretAtEnd(container);
		act(() => {
			insertTextAtCursor("!");
		});
		expect(textarea(container).value).toBe("recalled draft !");
	});

	it("recallDrafts 消费后回调父级移除，卸载重挂载不会重复回填已删内容", () => {
		const globalDraftText = () => {
			const raw = localStorage.getItem("pi-web-ui:composer-draft:__global__");
			return raw ? (JSON.parse(raw) as { text: string }).text : null;
		};
		let queue: { text: string; seq: number }[] = [{ text: "recalled once", seq: 7 }];
		const onRecallDraftsConsumed = vi.fn((maxSeq: number) => {
			queue = queue.filter((d) => d.seq > maxSeq);
		});
		const first = mount({ recallDrafts: queue, onRecallDraftsConsumed });
		expect(textarea(first.container).value).toBe("recalled once");
		expect(globalDraftText()).toBe("recalled once");
		expect(onRecallDraftsConsumed).toHaveBeenCalledWith(7);
		expect(queue).toEqual([]);

		// 模拟用户手动清空输入框并切入只读观战模式卸载 ChatInput
		typeText(first.container, "");
		expect(globalDraftText()).toBeNull();
		act(() => {
			root?.unmount();
		});
		root = null;

		// 模拟切回可写会话重新挂载 ChatInput
		const second = mount({ recallDrafts: queue, onRecallDraftsConsumed });
		expect(textarea(second.container).value).toBe("");
		expect(globalDraftText()).toBeNull();
		expect(onRecallDraftsConsumed).toHaveBeenCalledTimes(1);
	});

	it("registerRemoveMentionSink 同步镜像 ref 与本地草稿", () => {
		const { container } = mount();
		typeText(container, "hello @foo world");
		act(() => {
			removeMentionFromComposer("@foo");
		});
		expect(textarea(container).value).toBe("hello world");
		expect(draftText()).toBe("hello world");

		placeCaretAtEnd(container);
		act(() => {
			insertTextAtCursor("!");
		});
		expect(textarea(container).value).toBe("hello world !");
	});

	it("Bot 引用订阅同步镜像 ref 与本地草稿", () => {
		const { container } = mount();
		act(() => {
			referenceBotInComposer({ botId: "bot-1", name: "助手" });
		});
		expect(textarea(container).value).toBe("@助手 ");
		expect(draftText()).toBe("@助手 ");

		placeCaretAtEnd(container);
		act(() => {
			insertTextAtCursor("你好");
		});
		expect(textarea(container).value).toBe("@助手 你好");
	});

	it("退格删除 mention 同步镜像 ref 并清掉旧草稿", () => {
		const onRemoveAttachment = vi.fn();
		const { container } = mount({
			attachments: [{ path: "/tmp/foo.txt", name: "foo.txt", mode: "reference", key: "att-1" }],
			onRemoveAttachment,
		});
		typeText(container, "@foo.txt ");
		expect(draftText()).toBe("@foo.txt ");
		placeCaretAtEnd(container);
		pressKey(container, "Backspace");

		expect(textarea(container).value).toBe("");
		expect(draftText()).toBeNull();
		expect(onRemoveAttachment).toHaveBeenCalledWith("att-1");

		act(() => {
			insertTextAtCursor("x");
		});
		expect(textarea(container).value).toBe("x");
	});

	it("历史指令 ↑/↓/Esc 同步镜像 ref 与草稿落盘", () => {
		localStorage.setItem("pi-web-ui:prompt-history", JSON.stringify(["old prompt"]));
		const { container } = mount();
		typeText(container, "draft");
		placeCaretAtEnd(container);

		pressKey(container, "ArrowUp");
		expect(textarea(container).value).toBe("old prompt");
		expect(draftText()).toBe("old prompt");

		pressKey(container, "ArrowDown");
		expect(textarea(container).value).toBe("draft");
		expect(draftText()).toBe("draft");

		pressKey(container, "ArrowUp");
		expect(textarea(container).value).toBe("old prompt");
		expect(draftText()).toBe("old prompt");

		pressKey(container, "Escape");
		expect(textarea(container).value).toBe("draft");
		expect(draftText()).toBe("draft");

		placeCaretAtEnd(container);
		act(() => {
			insertTextAtCursor("!");
		});
		expect(textarea(container).value).toBe("draft !");
	});
});
