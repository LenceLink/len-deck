import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { resetAppGlobals, setAppGlobals } from "../../web/src/app-globals.js";
import { QueuedMessage } from "../../web/src/components/MessageListWidgets.js";
import type { PromptAttachment } from "../../web/src/types.js";

afterEach(() => {
	resetAppGlobals();
});

function renderQueued(text: string, attachments?: PromptAttachment[]): string {
	setAppGlobals({ engine: "agy" });
	return renderToStaticMarkup(
		createElement(QueuedMessage, {
			kind: "steer",
			text,
			index: 0,
			...(attachments ? { attachments } : {}),
		}),
	);
}

describe("QueuedMessage 附件去重", () => {
	it("文本内嵌附件标签与结构化附件同时存在时只渲染一个 chip", () => {
		const html = renderQueued('测试\n\n<file path="VID_20261216_151905.mp4" />', [
			{ path: "VID_20261216_151905.mp4", name: "VID_20261216_151905.mp4", mode: "reference" },
		]);
		expect((html.match(/queued-att-chip/g) || []).length).toBe(1);
	});

	it("仅文本内嵌附件标签时仍保留附件展示", () => {
		const html = renderQueued('测试\n\n<file path="VID_20261216_151905.mp4" />');
		expect((html.match(/queued-att-chip/g) || []).length).toBe(1);
	});

	it("仅结构化附件时保留附件展示", () => {
		const html = renderQueued("测试", [
			{ path: "VID_20261216_151905.mp4", name: "VID_20261216_151905.mp4", mode: "reference" },
		]);
		expect((html.match(/queued-att-chip/g) || []).length).toBe(1);
	});

	it("图片缩略图与文本内嵌图片标签同时存在时不重复渲染", () => {
		const html = renderQueued('测试\n\n<attached-image name="a.png" />', [
			{ path: "", name: "a.png", mimeType: "image/png", imageData: "AAAA" },
		]);
		expect((html.match(/queued-att-chip/g) || []).length).toBe(0);
		expect(html).toContain("msg-images");
	});
});
