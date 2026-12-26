// @vitest-environment jsdom
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react-dom/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../../web/src/i18n.js";
import { LayoutTab } from "../../web/src/components/settings/LayoutTab.js";
import type { UiSlotId } from "../../web/src/types.js";

let root: Root | null = null;

function mount(props: Partial<Parameters<typeof LayoutTab>[0]> = {}) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	const uiSlots = new Proxy({} as Record<UiSlotId, any[]>, {
		get: () => [],
	});
	act(() => {
		root!.render(
			createElement(
				LanguageProvider,
				null,
				createElement(LayoutTab, {
					layout: undefined,
					uiSlots,
					uiDiagnostics: [],
					isDsh: false,
					setPartial: vi.fn(),
					...props,
				}),
			),
		);
	});
	return container;
}

afterEach(() => {
	if (root) act(() => root!.unmount());
	root = null;
	document.body.innerHTML = "";
});

describe("LayoutTab", () => {
	it("提供 onOpenIconEdit 时渲染编辑图标按钮并触发回调", () => {
		const onOpenIconEdit = vi.fn();
		const container = mount({ onOpenIconEdit });
		const button = Array.from(container.querySelectorAll("button")).find((el) =>
			["编辑图标", "Edit icons"].some((text) => el.textContent?.includes(text)),
		);
		expect(button).toBeTruthy();
		act(() => button!.click());
		expect(onOpenIconEdit).toHaveBeenCalledTimes(1);
	});

	it("未提供 onOpenIconEdit 时不渲染编辑图标入口", () => {
		const container = mount();
		const button = Array.from(container.querySelectorAll("button")).find((el) =>
			["编辑图标", "Edit icons"].some((text) => el.textContent?.includes(text)),
		);
		expect(button).toBeUndefined();
	});

	it("恢复全部按钮会提交空布局偏好", () => {
		const setPartial = vi.fn();
		const container = mount({ setPartial });
		const button = Array.from(container.querySelectorAll("button")).find((el) =>
			["全部恢复", "Restore all"].some((text) => el.textContent?.includes(text)),
		);
		expect(button).toBeTruthy();
		act(() => button!.click());
		expect(setPartial).toHaveBeenCalledWith({ uiLayout: {} });
	});

	it("过滤宿主英文图标代号，仅保留 emoji/符号字形", () => {
		const uiSlots = new Proxy(
			{
				"topbar.primary": [
					{
						id: "host:new",
						slot: "topbar.primary",
						source: "host",
						label: "新对话",
						icon: "plus",
						align: "start",
						hidden: false,
						arrangedBy: [],
						userOverrides: [],
					},
					{
						id: "plugin:pin",
						slot: "topbar.primary",
						source: "plugin:pin",
						label: "置顶",
						icon: "📌",
						align: "start",
						hidden: false,
						arrangedBy: [],
						userOverrides: [],
					},
				],
			} as Record<UiSlotId, any[]>,
			{
				get: (target, key: string) => target[key as UiSlotId] ?? [],
			},
		);
		const container = mount({ uiSlots });
		const labels = Array.from(container.querySelectorAll(".set-ui-slot .set-row .set-toggle span")).map(
			(el) => el.textContent,
		);
		expect(labels).toContain("新对话");
		expect(labels).not.toContain("plus 新对话");
		expect(labels).toContain("📌 置顶");
	});
});
