// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { reducer, writeLocalUiLayout } from "../../web/src/chat/chat-reducer.js";

function baseState(): any {
	return {
		status: "closed",
		ready: false,
		terminals: [{ id: "t1" }],
		hostMetrics: { cpu: 1 },
		latencyMs: 12,
		files: [],
		fileChanged: null,
		fileContent: null,
	};
}

afterEach(() => localStorage.clear());

describe("chat-reducer", () => {
	it("status open 保留 ready，closed 清空 terminals/hostMetrics/latency", () => {
		const open = reducer(baseState(), { type: "status", status: "open" } as any);
		expect(open.status).toBe("open");
		expect(open.ready).toBe(false);
		expect(open.terminals).toEqual([{ id: "t1" }]);

		const closed = reducer({ ...baseState(), ready: true, status: "open" }, {
			type: "status",
			status: "closed",
		} as any);
		expect(closed.ready).toBe(false);
		expect(closed.terminals).toEqual([]);
		expect(closed.hostMetrics).toBeNull();
		expect(closed.latencyMs).toBeNull();
	});

	it("domain action 更新对应字段", () => {
		const next = reducer(baseState(), { type: "files", files: [{ path: "a" }] } as any);
		expect(next.files).toEqual([{ path: "a" }]);
		const changed = reducer(next, { type: "file_changed", path: "a" } as any);
		expect(changed.fileChanged).toEqual({ path: "a" });
	});

	it("未知 action 原样返回", () => {
		const state = baseState();
		expect(reducer(state, { type: "unknown-action" } as any)).toBe(state);
	});

	it("writeLocalUiLayout 写入本地布局偏好", () => {
		writeLocalUiLayout({ topbar: { order: ["a"] } } as any);
		expect(JSON.parse(localStorage.getItem("pi-web-ui:ui-layout")!)).toEqual({ topbar: { order: ["a"] } });
	});
});
