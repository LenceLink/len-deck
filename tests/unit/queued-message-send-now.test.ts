import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { resetAppGlobals, setAppGlobals } from "../../web/src/app-globals.js";
import { QueuedMessage } from "../../web/src/components/MessageListWidgets.js";

function renderQueued(kind: "steer" | "followUp", engine: string): string {
	setAppGlobals({ engine });
	return renderToStaticMarkup(
		createElement(QueuedMessage, {
			kind,
			text: "测试消息",
			index: 0,
			onSendQueuedNow: () => {},
			onRecallQueued: () => {},
			onRemoveQueued: () => {},
		}),
	);
}

afterEach(() => {
	resetAppGlobals();
});

describe("QueuedMessage 立即发送按钮的引擎条件", () => {
	it("pi 引擎的插队消息不显示立即发送按钮", () => {
		expect(renderQueued("steer", "pi")).not.toContain("msg-queued-send-now");
	});

	it("pi 引擎的排队消息仍显示立即发送按钮", () => {
		expect(renderQueued("followUp", "pi")).toContain("msg-queued-send-now");
	});

	it("universal/agy 引擎的插队消息保留立即发送按钮（用于跳过 1.5s 缓冲）", () => {
		expect(renderQueued("steer", "agy")).toContain("msg-queued-send-now");
	});
});
