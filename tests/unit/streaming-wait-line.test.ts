// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MessageList } from "../../web/src/components/MessageList";
import { LanguageProvider } from "../../web/src/i18n";
import type { UiMessage, UiState } from "../../web/src/types";

let root: Root;
let container: HTMLDivElement;
const empty = new Map();

describe("StreamingWaitLine visibility", () => {
	beforeEach(() => {
		if (typeof globalThis.ResizeObserver === "undefined") {
			globalThis.ResizeObserver = class {
				observe() {}
				unobserve() {}
				disconnect() {}
			} as unknown as typeof ResizeObserver;
		}
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("renders Working status when last message is a custom image attachment", () => {
		const messages = [
			{
				id: "u-1",
				role: "user",
				content: [{ type: "text", text: "这个二维码里面是啥" }],
				timestamp: 1000,
			},
			{
				id: "u-att-1",
				role: "custom",
				content: [{ type: "image", data: "", mimeType: "image/jpeg" }],
				timestamp: 1000,
			},
		] as unknown as UiMessage[];

		const state = {
			conversationId: "conv-att",
			sessionId: "sess-att",
			messages,
			streamingMessage: null,
			isStreaming: true,
			turnTiming: { startedAt: 1000 },
			queue: { steering: [], followUp: [] },
		} as unknown as UiState;

		act(() =>
			root.render(
				createElement(
					LanguageProvider,
					null,
					createElement(MessageList, {
						state,
						liveOutputs: empty,
						toolStatuses: empty,
						toolsWrap: true,
						minimalNewChat: true,
					}),
				),
			),
		);

		const workingEl = container.querySelector(".work-cluster.is-working");
		expect(workingEl).not.toBeNull();
		expect(workingEl?.textContent).toContain("Working ");
	});

	it("externalWorking 驱动原生外部会话的 TurnWorkCluster 自动展开", () => {
		const messages = [
			{
				id: "u-ext-1",
				role: "user",
				content: [{ type: "text", text: "继续" }],
				timestamp: 1000,
			},
			{
				id: "a-ext-2",
				role: "assistant",
				content: [{ type: "toolCall", id: "tc-ext-1", name: "run_command", arguments: { command: "ls" } }],
				timestamp: 2000,
			},
		] as unknown as UiMessage[];

		const state = {
			conversationId: "conv-ext",
			sessionId: "sess-ext",
			messages,
			streamingMessage: null,
			isStreaming: false,
			externalWorking: true,
			turnTiming: { startedAt: 1000 },
			queue: { steering: [], followUp: [] },
		} as unknown as UiState;

		act(() =>
			root.render(
				createElement(
					LanguageProvider,
					null,
					createElement(MessageList, {
						state,
						liveOutputs: empty,
						toolStatuses: empty,
						toolsWrap: true,
						minimalNewChat: true,
					}),
				),
			),
		);

		expect(container.querySelector(".work-cluster.is-working")).not.toBeNull();
		const scrollEl = container.querySelector(".work-cluster-scroll");
		expect(scrollEl).not.toBeNull();
		expect(scrollEl?.classList.contains("is-collapsed")).toBe(false);
	});
});
