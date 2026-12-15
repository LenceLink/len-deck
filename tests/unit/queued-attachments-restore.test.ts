// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { useAppAttachments } from "../../web/src/hooks/useAppAttachments.js";
import type { PendingAttachment } from "../../web/src/hooks/useAppHostBridges.js";
import type { ChatState } from "../../web/src/chat/chat-types.js";
import type { Translate } from "../../web/src/i18n.js";
import type { PromptAttachment } from "../../web/src/types.js";

let root: Root | null = null;
let restore: ((queuedAtts?: PromptAttachment[]) => PendingAttachment[]) | null = null;

function mount() {
	function Probe() {
		const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
		const api = useAppAttachments({
			chat: {
				ready: true,
				state: { sessionId: "sess-1", conversationId: "conv-1" },
				settings: {},
			} as unknown as ChatState,
			pushNotice: () => {},
			t: ((key: string) => key) as Translate,
			nativeCliActive: false,
			attachments,
			setAttachments,
			previewFiles: null,
			setPreviewFiles: () => {},
			previewIndex: 0,
			setPreviewIndex: () => {},
			previewFile: null,
			openFile: () => {},
			appDragOver: false,
			setAppDragOver: () => {},
		});
		restore = api.restoreQueuedAttachments;
		return null;
	}
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(createElement(Probe));
	});
}

afterEach(() => {
	if (root) {
		act(() => root!.unmount());
		root = null;
	}
	restore = null;
	document.body.innerHTML = "";
});

describe("restoreQueuedAttachments 保留终端/会话引用", () => {
	it("终端引用即使没有 path 也保留 terminalId 与 name", () => {
		mount();
		const out = restore!([{ path: "", name: "构建终端", mode: "terminal", terminalId: "term-1" }]);
		expect(out).toHaveLength(1);
		expect(out[0]).toMatchObject({
			path: "",
			name: "构建终端",
			mode: "terminal",
			terminalId: "term-1",
		});
		expect(typeof out[0].key).toBe("string");
		expect(out[0].key!.length).toBeGreaterThan(0);
	});

	it("会话引用保留 conversationId / sessionPath 与 name", () => {
		mount();
		const out = restore!([
			{ path: "", name: "协作会话", mode: "conversation", conversationId: "conv-9" },
			{ path: "", name: "历史会话", mode: "conversation", sessionPath: "/tmp/session.jsonl" },
		]);
		expect(out).toHaveLength(2);
		expect(out[0]).toMatchObject({
			path: "",
			name: "协作会话",
			mode: "conversation",
			conversationId: "conv-9",
		});
		expect(out[1]).toMatchObject({
			path: "",
			name: "历史会话",
			mode: "conversation",
			sessionPath: "/tmp/session.jsonl",
		});
		expect(out.every((item) => typeof item.key === "string" && item.key.length > 0)).toBe(true);
	});

	it("普通文件路径附件行为保持不变", () => {
		mount();
		const out = restore!([{ path: "src/app.ts", name: "app.ts", mode: "reference" }]);
		expect(out).toHaveLength(1);
		expect(out[0]).toMatchObject({
			path: "src/app.ts",
			name: "app.ts",
			mode: "reference",
		});
	});
});
