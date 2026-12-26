import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { page, userEvent } from "vitest/browser";
import "../../web/src/styles.css";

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
	activeHost.style.paddingTop = "16px";
	document.body.appendChild(activeHost);
	activeRoot = createRoot(activeHost);
	activeRoot.render(node);
}

afterEach(async () => {
	activeRoot?.unmount();
	activeRoot = null;
	activeHost?.remove();
	activeHost = null;
	await flushLayout();
});

describe("左栏项目行操作按钮焦点回归", () => {
	it("鼠标点击项目行收起后，残留焦点不应让 .lp-project-actions 常驻显示；键盘聚焦仍显示", async () => {
		await page.viewport(1280, 800);
		mount(
			<div className="panel left" style={{ width: 320 }}>
				<div
					className="lp-row lp-project-head-row is-collapsed"
					data-testid="proj-row"
					style={{ position: "relative" }}
				>
					<button type="button" className="lp-project-header-item" data-testid="proj-head">
						<span className="lp-project-name">quant</span>
					</button>
					<div className="lp-project-actions" data-testid="proj-actions">
						<button type="button" className="lp-project-btn">
							+
						</button>
						<button type="button" className="lp-del">
							×
						</button>
					</div>
				</div>
			</div>,
		);
		await flushLayout();

		const head = document.querySelector<HTMLButtonElement>("[data-testid='proj-head']")!;
		const actions = document.querySelector<HTMLElement>("[data-testid='proj-actions']")!;
		// 清掉上一个用例残留的鼠标位置，避免默认 :hover 干扰初始隐藏断言
		await userEvent.unhover(document.body);
		await flushLayout();
		expect(getComputedStyle(actions).display).toBe("none");

		// 真实鼠标点击后按钮持有焦点；把鼠标移出行外后，残留焦点不应把操作栏常驻显示
		await userEvent.click(head);
		await userEvent.unhover(head);
		await flushLayout();
		expect(document.activeElement).toBe(head);
		expect(getComputedStyle(actions).display).toBe("none");

		// 键盘 Tab 聚焦（:focus-visible）仍应展示操作按钮，保持键盘可达性
		head.blur();
		await flushLayout();
		for (let i = 0; i < 5 && document.activeElement !== head; i += 1) {
			await userEvent.keyboard("{Tab}");
			await flushLayout();
		}
		expect(document.activeElement).toBe(head);
		expect(getComputedStyle(actions).display).not.toBe("none");
	});
});
