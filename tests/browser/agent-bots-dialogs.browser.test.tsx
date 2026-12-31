import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "../../web/src/styles.css";
// @ts-expect-error Vite ?raw 文本导入在 tsconfig.tests.json 无类型声明
import whiteThemeCss from "../../themes/white.css?raw";
// 刻意不导入 DeviceCenter：确保独立懒加载的弹窗入口自带 device-center.css，不依赖用户先访问过设备中心
import { AgentBotsSection } from "../../web/src/components/AgentBotsSection";
import { DeviceGroupCreateDialog } from "../../web/src/components/DeviceGroups";

async function flushLayout(): Promise<void> {
	await new Promise<void>((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});
	await new Promise<void>((resolve) => setTimeout(resolve, 60));
}

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;
let activeTheme: HTMLStyleElement | null = null;
const origFetch = window.fetch;

function mount(node: React.ReactNode): void {
	if (!activeTheme) {
		activeTheme = document.createElement("style");
		activeTheme.textContent = whiteThemeCss;
		document.head.appendChild(activeTheme);
	}
	if (!activeHost) {
		activeHost = document.createElement("div");
		document.body.appendChild(activeHost);
		activeRoot = createRoot(activeHost);
	}
	activeRoot!.render(node);
}

afterEach(async () => {
	activeRoot?.unmount();
	activeRoot = null;
	activeHost?.remove();
	activeHost = null;
	activeTheme?.remove();
	activeTheme = null;
	window.fetch = origFetch;
	await flushLayout();
});

describe("左栏智能体顶部按钮与懒加载弹窗真浏览器回归", () => {
	it("独立打开建群弹窗（未加载 DeviceCenter）：具备白底卡片样式且不溢出 390px 手机视口", async () => {
		await page.viewport(390, 844);
		window.fetch = vi.fn(async () => {
			return new Response(
				JSON.stringify({
					rooms: [],
					bots: [{ id: "b1", name: "代码审查助手", enabled: true, online: true }],
					devices: [{ id: "b1", name: "代码审查助手", enabled: true, online: true }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		mount(<DeviceGroupCreateDialog onClose={() => {}} />);
		await flushLayout();

		const dialog = document.querySelector<HTMLElement>(".device-group-create-dialog");
		const createCard = document.querySelector<HTMLElement>(".device-group-create-dialog .dc-card");
		expect(dialog).not.toBeNull();
		expect(createCard).not.toBeNull();

		const cardCs = getComputedStyle(createCard!);
		// 未加载 DeviceCenter 时也必须带有实体卡片背景色，不能退化为透明裸 HTML
		expect(cardCs.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
		expect(cardCs.backgroundColor).not.toBe("transparent");
		expect(parseFloat(cardCs.borderRadius)).toBeGreaterThan(0);

		const rect = dialog!.getBoundingClientRect();
		expect(rect.width).toBeGreaterThan(200);
		expect(rect.right).toBeLessThanOrEqual(390);
		expect(dialog!.scrollWidth).toBeLessThanOrEqual(dialog!.clientWidth + 1);
	});

	it("左栏智能体三按钮齐高、＋ 展开有激活态，手动填写抽屉独立自带实底样式", async () => {
		await page.viewport(390, 844);
		window.fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("bot-panel")) {
				return new Response(
					JSON.stringify({
						bots: [{ id: "b1", name: "助手", enabled: true, online: true, deviceName: "本机" }],
						drafts: [],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ bots: [], tools: ["read"], presets: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}) as unknown as typeof fetch;

		mount(
			<aside className="lp-panel" style={{ width: 312, height: 844, background: "var(--bg)" }}>
				<AgentBotsSection active cwd="/projects/len-deck" />
			</aside>,
		);
		await flushLayout();

		const btnGroup = document.querySelector<HTMLButtonElement>(".lp-bots-group")!;
		const btnManage = document.querySelector<HTMLButtonElement>(".lp-bots-manage")!;
		const btnImport = document.querySelector<HTMLButtonElement>(".lp-bots-import")!;

		// 三个图标按钮高度一致
		const hGroup = Math.round(btnGroup.getBoundingClientRect().height);
		const hManage = Math.round(btnManage.getBoundingClientRect().height);
		const hImport = Math.round(btnImport.getBoundingClientRect().height);
		expect(hGroup).toBe(hManage);
		expect(hImport).toBe(hGroup);

		// 点击 ＋ 展开内联新建卡片：按钮切换为高亮激活态
		const bgBefore = getComputedStyle(btnImport).backgroundColor;
		const borderBefore = getComputedStyle(btnImport).borderColor;
		btnImport.click();
		await flushLayout();

		expect(btnImport.getAttribute("aria-expanded")).toBe("true");
		const csAfter = getComputedStyle(btnImport);
		expect(csAfter.backgroundColor).not.toBe(bgBefore);
		expect(csAfter.borderColor).not.toBe(borderBefore);

		// 点击「手动填写」弹出 LocalBots 抽屉：独立加载也应有实体白底背景与 fixed 定位
		const manualBtn = document.querySelector<HTMLButtonElement>(".lp-bots-create-secondary")!;
		manualBtn.click();
		await vi.waitFor(() => {
			expect(document.querySelector<HTMLDialogElement>("dialog.dc-bot-drawer[open]")).not.toBeNull();
		});
		await flushLayout();

		const drawer = document.querySelector<HTMLDialogElement>("dialog.dc-bot-drawer[open]");
		expect(drawer).not.toBeNull();
		const drawerCs = getComputedStyle(drawer!);
		expect(drawerCs.position).toBe("fixed");
		expect(drawerCs.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
	});

	it("窄屏 390px 下设备中心头部自动换行，状态胶囊不超出屏幕右边界", async () => {
		await page.viewport(390, 844);
		mount(
			<section className="dc-page" style={{ width: 390 }}>
				<header className="dc-header">
					<div className="dc-heading">
						<span className="dc-eyebrow">设备中心</span>
						<h1>设备中心</h1>
						<p>将这台电脑连接到协作中心，集中管理设备与群任务。</p>
					</div>
					<span className="dc-status">尚未绑定</span>
				</header>
			</section>,
		);
		await flushLayout();

		const pageEl = document.querySelector<HTMLElement>(".dc-page")!;
		const statusEl = document.querySelector<HTMLElement>(".dc-status")!;
		expect(pageEl.scrollWidth).toBeLessThanOrEqual(pageEl.clientWidth + 1);
		expect(statusEl.getBoundingClientRect().right).toBeLessThanOrEqual(390);
	});
});
