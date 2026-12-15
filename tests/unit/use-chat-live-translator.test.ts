// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "../../web/src/i18n/catalog.js";
import { LanguageProvider, useI18n } from "../../web/src/i18n.js";
import { useChat } from "../../web/src/use-chat.js";
import { resetAppGlobals } from "../../web/src/app-globals.js";

class FakeSocket {
	readyState = 1;
	onopen: (() => void) | null = null;
	onmessage: ((event: { data: string }) => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	send = vi.fn();
	static instances: FakeSocket[] = [];
	constructor() {
		FakeSocket.instances.push(this);
	}
	close() {
		this.readyState = 3;
		this.onclose?.();
	}
}

let root: Root | null = null;
let socket: FakeSocket;
let setLocale: (locale: string) => void = () => {};

beforeEach(() => {
	FakeSocket.instances = [];
	localStorage.clear();
	localStorage.setItem("pi-web-ui:lang", "zh");
	delete (globalThis as unknown as Record<string, unknown>).__piWebUiHost;
	vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
	if (root) act(() => root!.unmount());
	root = null;
	document.body.replaceChildren();
	resetAppGlobals();
	vi.unstubAllGlobals();
});

describe("useChat 语言切换不重连且使用最新 t", () => {
	it("tRef 包装让 dispatchServerMessage 读取最新翻译，同时 connect 保持 [] 依赖", async () => {
		const container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		function Harness() {
			useChat();
			setLocale = useI18n().setLocale;
			return null;
		}
		act(() => root!.render(createElement(LanguageProvider, null, createElement(Harness))));
		socket = FakeSocket.instances[0];
		act(() => socket.onopen?.());
		act(() => socket.onmessage?.({ data: JSON.stringify({ type: "ready", engine: "pi", managed: true }) }));
		expect(FakeSocket.instances).toHaveLength(1);

		act(() => setLocale("en"));
		expect(FakeSocket.instances).toHaveLength(1);

		socket.send.mockClear();
		await act(async () => {
			socket.onmessage?.({
				data: JSON.stringify({ type: "page_request", id: "req-1", op: "status" }),
			});
			await Promise.resolve();
			await Promise.resolve();
		});
		const responses = socket.send.mock.calls
			.map(([raw]) => JSON.parse(String(raw)) as { type?: string; error?: string })
			.filter((message) => message.type === "page_response");
		expect(responses).toHaveLength(1);
		expect(responses[0].error).toBe(en.pageBridgeUnavailable);
	});
});
