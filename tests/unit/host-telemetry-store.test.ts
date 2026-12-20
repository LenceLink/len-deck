// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import {
	getHostTelemetrySnapshot,
	resetHostTelemetry,
	updateHostTelemetry,
	useHostMetrics,
	useWsLatencyMs,
} from "../../web/src/host-telemetry-store.js";

let root: Root | null = null;

function mount(node: ReturnType<typeof createElement>) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	act(() => {
		root!.render(node);
	});
	return container;
}

beforeEach(() => {
	resetHostTelemetry();
});

afterEach(() => {
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
	resetHostTelemetry();
});

describe("host-telemetry-store 高频心跳状态隔离", () => {
	it("updateHostTelemetry 对相同数值去重，不触发订阅者重渲染", () => {
		let metricsRenders = 0;
		let latencyRenders = 0;
		function MetricsProbe() {
			useHostMetrics();
			metricsRenders += 1;
			return null;
		}
		function LatencyProbe() {
			useWsLatencyMs();
			latencyRenders += 1;
			return null;
		}
		mount(createElement("div", null, createElement(MetricsProbe), createElement(LatencyProbe)));
		expect(metricsRenders).toBe(1);
		expect(latencyRenders).toBe(1);

		act(() => {
			updateHostTelemetry({ hostMetrics: { cpuPercent: 12, memoryPercent: 34 }, latencyMs: 25 });
		});
		expect(metricsRenders).toBe(2);
		expect(latencyRenders).toBe(2);

		// 相同数值的新对象（心跳重复推送）不应触发任何订阅者
		act(() => {
			updateHostTelemetry({ hostMetrics: { cpuPercent: 12, memoryPercent: 34 }, latencyMs: 25 });
		});
		expect(metricsRenders).toBe(2);
		expect(latencyRenders).toBe(2);
		expect(getHostTelemetrySnapshot()).toEqual({
			hostMetrics: { cpuPercent: 12, memoryPercent: 34 },
			latencyMs: 25,
		});
	});

	it("字段更新只通知对应订阅者，实现指标与延迟订阅隔离", () => {
		let metricsRenders = 0;
		let latencyRenders = 0;
		function MetricsProbe() {
			useHostMetrics();
			metricsRenders += 1;
			return null;
		}
		function LatencyProbe() {
			useWsLatencyMs();
			latencyRenders += 1;
			return null;
		}
		mount(createElement("div", null, createElement(MetricsProbe), createElement(LatencyProbe)));
		expect(metricsRenders).toBe(1);
		expect(latencyRenders).toBe(1);

		act(() => {
			updateHostTelemetry({ hostMetrics: { cpuPercent: 50, memoryPercent: 60 } });
		});
		expect(metricsRenders).toBe(2);
		expect(latencyRenders).toBe(1);

		act(() => {
			updateHostTelemetry({ latencyMs: 88 });
		});
		expect(metricsRenders).toBe(2);
		expect(latencyRenders).toBe(2);

		// 只改延迟不应覆盖已写入的指标
		expect(getHostTelemetrySnapshot().hostMetrics).toEqual({ cpuPercent: 50, memoryPercent: 60 });
		expect(getHostTelemetrySnapshot().latencyMs).toBe(88);
	});

	it("resetHostTelemetry 支持局部与全量清空，并通知受影响的订阅者", () => {
		let metricsRenders = 0;
		let latencyRenders = 0;
		function MetricsProbe() {
			useHostMetrics();
			metricsRenders += 1;
			return null;
		}
		function LatencyProbe() {
			useWsLatencyMs();
			latencyRenders += 1;
			return null;
		}
		mount(createElement("div", null, createElement(MetricsProbe), createElement(LatencyProbe)));

		act(() => {
			updateHostTelemetry({ hostMetrics: { cpuPercent: 70, memoryPercent: 80 }, latencyMs: 40 });
		});
		const baseMetrics = metricsRenders;
		const baseLatency = latencyRenders;

		// 只清指标：延迟保留，且只通知指标订阅者
		act(() => {
			resetHostTelemetry({ clearMetrics: true });
		});
		expect(getHostTelemetrySnapshot()).toEqual({ hostMetrics: null, latencyMs: 40 });
		expect(metricsRenders).toBe(baseMetrics + 1);
		expect(latencyRenders).toBe(baseLatency);

		// 只清延迟：指标保留，且只通知延迟订阅者
		act(() => {
			updateHostTelemetry({ hostMetrics: { cpuPercent: 15, memoryPercent: 20 } });
		});
		const metricsAfterSet = metricsRenders;
		act(() => {
			resetHostTelemetry({ clearLatency: true });
		});
		expect(getHostTelemetrySnapshot()).toEqual({
			hostMetrics: { cpuPercent: 15, memoryPercent: 20 },
			latencyMs: null,
		});
		expect(metricsRenders).toBe(metricsAfterSet);
		expect(latencyRenders).toBe(baseLatency + 1);

		// 不传参数全量清空
		act(() => {
			updateHostTelemetry({ hostMetrics: { cpuPercent: 1, memoryPercent: 2 }, latencyMs: 9 });
		});
		act(() => {
			resetHostTelemetry();
		});
		expect(getHostTelemetrySnapshot()).toEqual({ hostMetrics: null, latencyMs: null });
	});

	it("getHostTelemetrySnapshot 在值未变化时保持同一快照引用", () => {
		updateHostTelemetry({ hostMetrics: { cpuPercent: 3, memoryPercent: 4 }, latencyMs: 5 });
		const snap1 = getHostTelemetrySnapshot();
		updateHostTelemetry({ hostMetrics: { cpuPercent: 3, memoryPercent: 4 }, latencyMs: 5 });
		expect(getHostTelemetrySnapshot()).toBe(snap1);
		updateHostTelemetry({ latencyMs: 6 });
		expect(getHostTelemetrySnapshot()).not.toBe(snap1);
	});
});
