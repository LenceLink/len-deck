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

/** 等待 CSS transition 完成（如 .codeblock-actions 的 opacity 0.15s） */
async function waitTransition(): Promise<void> {
	await new Promise<void>((resolve) => setTimeout(resolve, 250));
	await flushLayout();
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

/** 从 body 起按 Tab 直到目标元素获得焦点（验证键盘 :focus-visible 可达性） */
async function tabTo(target: HTMLElement): Promise<void> {
	target.blur();
	await flushLayout();
	for (let i = 0; i < 5 && document.activeElement !== target; i += 1) {
		await userEvent.keyboard("{Tab}");
		await flushLayout();
	}
	expect(document.activeElement).toBe(target);
}

describe("操作按钮焦点可见性回归", () => {
	it("项目行：鼠标点击收起后残留焦点不常驻显示 .lp-project-actions；键盘聚焦仍显示", async () => {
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
		await tabTo(head);
		expect(getComputedStyle(actions).display).not.toBe("none");
	});

	it("会话行：鼠标点击后残留焦点不常驻显示 .lp-del；键盘聚焦仍显示", async () => {
		await page.viewport(1280, 800);
		mount(
			<div className="panel left" style={{ width: 320 }}>
				<div className="lp-row" data-testid="sess-row" style={{ position: "relative" }}>
					<button type="button" className="session-item" data-testid="sess-main">
						<span className="conv-title-text">会话</span>
					</button>
					<button type="button" className="lp-del" data-testid="sess-del">
						×
					</button>
				</div>
			</div>,
		);
		await flushLayout();

		const main = document.querySelector<HTMLButtonElement>("[data-testid='sess-main']")!;
		const del = document.querySelector<HTMLElement>("[data-testid='sess-del']")!;
		await userEvent.unhover(document.body);
		await flushLayout();
		expect(getComputedStyle(del).display).toBe("none");

		await userEvent.click(main);
		await userEvent.unhover(main);
		await flushLayout();
		expect(document.activeElement).toBe(main);
		expect(getComputedStyle(del).display).toBe("none");

		await tabTo(main);
		expect(getComputedStyle(del).display).not.toBe("none");
	});

	it("代码块：鼠标点击后残留焦点不常驻提亮 .codeblock-actions；键盘聚焦仍提亮", async () => {
		await page.viewport(1280, 800);
		mount(
			<div className="panel left" style={{ width: 320 }}>
				<div className="codeblock" data-testid="codeblock">
					<div className="codeblock-actions" data-testid="codeblock-actions">
						<button type="button" className="copy-btn" data-testid="codeblock-copy">
							复制
						</button>
					</div>
					<pre>const a = 1;</pre>
				</div>
			</div>,
		);
		await flushLayout();

		const copy = document.querySelector<HTMLButtonElement>("[data-testid='codeblock-copy']")!;
		const actions = document.querySelector<HTMLElement>("[data-testid='codeblock-actions']")!;
		await userEvent.unhover(document.body);
		await waitTransition();
		expect(getComputedStyle(actions).opacity).toBe("0.82");

		await userEvent.click(copy);
		await userEvent.unhover(copy);
		await waitTransition();
		expect(document.activeElement).toBe(copy);
		expect(getComputedStyle(actions).opacity).toBe("0.82");

		await tabTo(copy);
		await waitTransition();
		expect(getComputedStyle(actions).opacity).toBe("1");
	});

	it("项目树会话行：elsewhere 与历史会话行悬停时内层按钮均保持透明，不与外层 .lp-row 叠色", async () => {
		await page.viewport(1280, 800);
		mount(
			<div className="panel left" style={{ width: 320 }}>
				<div className="lp-project-tree-children is-expanded">
					<div className="lp-row" data-testid="elsewhere-row">
						<button
							type="button"
							className="session-item lp-tree-session-item elsewhere-item"
							data-testid="elsewhere-btn"
						>
							<span className="conv-title-text">别处会话</span>
						</button>
						<button type="button" className="lp-del">
							×
						</button>
					</div>
					<div className="lp-row" data-testid="history-row">
						<button type="button" className="session-item lp-tree-session-item" data-testid="history-btn">
							<span className="conv-title-text">历史会话</span>
						</button>
						<button type="button" className="lp-del">
							×
						</button>
					</div>
				</div>
			</div>,
		);
		await flushLayout();

		const elsewhereRow = document.querySelector<HTMLElement>("[data-testid='elsewhere-row']")!;
		const elsewhereBtn = document.querySelector<HTMLButtonElement>("[data-testid='elsewhere-btn']")!;
		const historyRow = document.querySelector<HTMLElement>("[data-testid='history-row']")!;
		const historyBtn = document.querySelector<HTMLButtonElement>("[data-testid='history-btn']")!;

		await userEvent.hover(elsewhereBtn);
		await waitTransition();
		const elsewhereRowBg = getComputedStyle(elsewhereRow).backgroundColor;
		const elsewhereBtnBg = getComputedStyle(elsewhereBtn).backgroundColor;

		await userEvent.hover(historyBtn);
		await waitTransition();
		const historyRowBg = getComputedStyle(historyRow).backgroundColor;
		const historyBtnBg = getComputedStyle(historyBtn).backgroundColor;

		expect(elsewhereRowBg).not.toBe("rgba(0, 0, 0, 0)");
		expect(elsewhereRowBg).toBe(historyRowBg);
		expect(elsewhereBtnBg).toBe("rgba(0, 0, 0, 0)");
		expect(historyBtnBg).toBe("rgba(0, 0, 0, 0)");
	});
});
