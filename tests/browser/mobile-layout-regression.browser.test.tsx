import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import "../../web/src/styles.css";
import "../../web/src/styles/drawer.css";
import "../../web/src/components/settings-mobile/settings-mobile.css";
// 刻意在首屏 styles.css 与 settings-mobile.css 之后导入懒加载域样式，模拟运行时动态插入的最坏顺序
import "../../web/src/styles/settings.css";
import "../../web/src/styles/file-preview-panel.css";
import { isRenderableGlyphIcon, PluginIcon } from "../../web/src/plugin-icon";

/** 等待两帧，确保 React 提交与浏览器真实排版完成 */
async function flushLayout(): Promise<void> {
	await new Promise<void>((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});
}

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function mount(node: React.ReactNode): void {
	activeHost = document.createElement("div");
	document.body.appendChild(activeHost);
	activeRoot = createRoot(activeHost);
	activeRoot.render(node);
}

afterEach(async () => {
	activeRoot?.unmount();
	activeRoot = null;
	activeHost?.remove();
	activeHost = null;
	document.documentElement.style.removeProperty("--vv-height");
	await flushLayout();
});

describe("移动端 390px 布局与交互真浏览器回归", () => {
	it("移动端全屏设置弹窗跟随 --vv-height 收缩，软键盘弹起时不超出可视区", async () => {
		await page.viewport(390, 844);
		document.documentElement.style.setProperty("--vv-height", "460px");

		mount(
			<div className="modal-backdrop settings-mobile-backdrop">
				<div className="modal settings-modal is-mobile" data-testid="mobile-settings">
					<div className="modal-head settings-cmd-head">设置</div>
					<div className="set-body" style={{ flex: 1, overflowY: "auto" }}>
						<div style={{ height: 900 }}>长表单内容</div>
					</div>
				</div>
			</div>,
		);
		await flushLayout();

		const modal = document.querySelector<HTMLElement>("[data-testid='mobile-settings']");
		expect(modal).not.toBeNull();
		const rect = modal!.getBoundingClientRect();
		expect(rect.height).toBeGreaterThan(400);
		expect(rect.height).toBeLessThanOrEqual(461);
	});

	it("390px 下工具流头部自然换行，所有统计与批量按钮不溢出卡片边界", async () => {
		await page.viewport(390, 844);

		mount(
			<div className="settings-modal is-mobile" style={{ width: 390, padding: "0 12px", boxSizing: "border-box" }}>
				<div className="toolflow-cat" data-testid="toolflow-card">
					<div className="toolflow-chead">
						<b>内置工具</b>
						<span className="sub">共 18 项</span>
						<span className="nums">
							<span>常驻 6</span>
							<span>懒加载 10</span>
							<span>关闭 2</span>
						</span>
					</div>
					<div className="toolflow-subhead">
						<b>插件工具</b>
						<span className="sub">plugin:demo-toolbox</span>
						<span className="ops">
							<button type="button" className="tpl-chip">
								全部常驻
							</button>
							<button type="button" className="tpl-chip">
								全部懒加载
							</button>
							<button type="button" className="tpl-chip">
								全部关闭
							</button>
						</span>
					</div>
				</div>
			</div>,
		);
		await flushLayout();

		const card = document.querySelector<HTMLElement>("[data-testid='toolflow-card']");
		expect(card).not.toBeNull();
		const cardRect = card!.getBoundingClientRect();
		expect(card!.scrollWidth).toBeLessThanOrEqual(card!.clientWidth + 1);

		for (const el of card!.querySelectorAll<HTMLElement>(".toolflow-chead > *, .toolflow-subhead button")) {
			const r = el.getBoundingClientRect();
			expect(r.right).toBeLessThanOrEqual(cardRect.right + 1);
			expect(r.left).toBeGreaterThanOrEqual(cardRect.left - 1);
		}
	});

	it("390px 下已安装插件行改上下两行，插件名宽裕且操作区不挤占、不溢出", async () => {
		await page.viewport(390, 844);

		mount(
			<div className="settings-modal is-mobile" style={{ width: 390, padding: "0 12px", boxSizing: "border-box" }}>
				<div className="smart-plugin-row" data-testid="installed-plugin-row">
					<div className="smart-row-wrapper">
						<div className="smart-row-main" data-testid="plugin-main">
							<span className="smart-plugin-icon">🧩</span>
							<div className="smart-plugin-info">
								<div className="smart-plugin-title-row">
									<span className="smart-plugin-name">超长插件名称测试示例</span>
									<span className="smart-badge">v1.2.3</span>
								</div>
							</div>
						</div>
						<div className="smart-plugin-actions" data-testid="plugin-actions">
							<span className="smart-icon-slot" />
							<button type="button" className="smart-btn-action update">
								更新
							</button>
							<button type="button" className="smart-btn-action danger">
								卸载
							</button>
						</div>
					</div>
				</div>
			</div>,
		);
		await flushLayout();

		const row = document.querySelector<HTMLElement>("[data-testid='installed-plugin-row']");
		const main = document.querySelector<HTMLElement>("[data-testid='plugin-main']");
		const actions = document.querySelector<HTMLElement>("[data-testid='plugin-actions']");
		expect(row).not.toBeNull();
		expect(main).not.toBeNull();
		expect(actions).not.toBeNull();

		const rowRect = row!.getBoundingClientRect();
		const mainRect = main!.getBoundingClientRect();
		const actionsRect = actions!.getBoundingClientRect();

		// 主信息区应占满整行宽度，不再被右侧按钮挤到仅 ~116px
		expect(mainRect.width).toBeGreaterThan(260);
		// 操作区在主信息区下方换行展示，不横向出界
		expect(actionsRect.top).toBeGreaterThanOrEqual(mainRect.bottom - 1);
		expect(actionsRect.right).toBeLessThanOrEqual(rowRect.right + 1);
		expect(row!.scrollWidth).toBeLessThanOrEqual(row!.clientWidth + 1);
	});

	it("终端抽屉折叠态保留 .td-body 布局（不设 display:none），避免动画期间闪白壳", async () => {
		await page.viewport(390, 844);

		mount(
			<div className="bottom-dock-anchor">
				<div className="term-drawer bottom-dock collapsed">
					<div className="bd-head">终端</div>
					<div className="td-body" data-testid="td-body">
						终端内容
					</div>
				</div>
			</div>,
		);
		await flushLayout();

		const body = document.querySelector<HTMLElement>("[data-testid='td-body']");
		expect(body).not.toBeNull();
		expect(getComputedStyle(body!).display).not.toBe("none");
	});

	it("PluginIcon 过滤 ASCII 英文代号，仅展示 SVG 或 emoji 字形", async () => {
		expect(isRenderableGlyphIcon("plus")).toBe(false);
		expect(isRenderableGlyphIcon("terminal")).toBe(false);
		expect(isRenderableGlyphIcon("🚀")).toBe(true);

		mount(
			<div data-testid="icon-box">
				<PluginIcon icon="plus" />
				<PluginIcon icon="🚀" />
			</div>,
		);
		await flushLayout();

		const box = document.querySelector<HTMLElement>("[data-testid='icon-box']");
		expect(box!.textContent).toBe("🚀");
	});

	it("移动端全屏设置弹窗在正常 390×844 视口铺满整屏，不被晚插入的 settings.css 裁成 92dvh", async () => {
		await page.viewport(390, 844);

		mount(
			<div className="modal-backdrop settings-mobile-backdrop">
				<div className="modal settings-modal is-mobile" data-testid="mobile-settings-full">
					<div className="modal-head settings-cmd-head">设置</div>
					<div className="set-body" style={{ flex: 1, overflowY: "auto" }}>
						内容
					</div>
				</div>
			</div>,
		);
		await flushLayout();

		const modal = document.querySelector<HTMLElement>("[data-testid='mobile-settings-full']");
		expect(modal).not.toBeNull();
		const rect = modal!.getBoundingClientRect();
		// 必须铺满整屏高度（844px），底部不露缝
		expect(rect.height).toBeGreaterThanOrEqual(840);
	});

	it("390px 下 .topbar.no-labels 按钮文字彻底隐藏，不被 responsive.css 反压泄露", async () => {
		await page.viewport(390, 844);

		mount(
			<div className="topbar no-labels">
				<div className="topbar-flow">
					<button type="button" className="chip" data-testid="topbar-new-chat">
						<svg width="14" height="14" />
						<span data-testid="topbar-new-chat-label">新建对话</span>
					</button>
				</div>
			</div>,
		);
		await flushLayout();

		const label = document.querySelector<HTMLElement>("[data-testid='topbar-new-chat-label']");
		expect(label).not.toBeNull();
		expect(getComputedStyle(label!).display).toBe("none");
	});

	it("390px 下懒加载 file-preview-panel.css 后文件预览弹窗仍铺满移动端视口宽度与高度", async () => {
		await page.viewport(390, 844);

		mount(
			<div className="fp-overlay" data-testid="fp-overlay">
				<div className="fp" data-testid="fp-dialog">
					<div className="fp-head">
						<div className="fp-title-group">
							<span className="fp-name">demo.ts</span>
							<span className="fp-path">src/demo.ts</span>
						</div>
						<button type="button" className="fp-close">
							×
						</button>
					</div>
					<div className="fp-body">preview content</div>
				</div>
			</div>,
		);
		await flushLayout();

		const dialog = document.querySelector<HTMLElement>("[data-testid='fp-dialog']");
		expect(dialog).not.toBeNull();
		const rect = dialog!.getBoundingClientRect();
		// 390px 视口减去 6px*2 内边距应接近 378px（不会退化为桌面 82vw/319px），高度约 92dvh（>= 740px）
		expect(rect.width).toBeGreaterThanOrEqual(370);
		expect(rect.height).toBeGreaterThanOrEqual(740);
	});
});
