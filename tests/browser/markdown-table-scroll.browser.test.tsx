import type { CSSProperties } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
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

describe("Markdown 多列表格真浏览器横向滚动回归", () => {
	it("窄屏文件预览（.fp-markdown.msg-text）中 6 列表格由 .md-table-wrap 单层滚动到底且最后一列完整可见", async () => {
		const tableStyle = { "--md-table-cols": "6" } as CSSProperties;
		mount(
			<div style={{ width: 390, height: 600, display: "flex", flexDirection: "column", overflow: "hidden" }}>
				<div className="fp-markdown msg-text" style={{ flex: 1 }}>
					<div className="md">
						<div className="md-table-wrap" data-testid="table-wrap">
							<table style={tableStyle} data-testid="md-table">
								<thead>
									<tr>
										<th>批次</th>
										<th>对应 df 阶段</th>
										<th>主题</th>
										<th>优先级</th>
										<th>预计改动面</th>
										<th>状态</th>
									</tr>
								</thead>
								<tbody>
									<tr>
										<td>批次 2</td>
										<td>Stage A</td>
										<td>统一 RoomHubCore（Pi → Universal → DSH，纯服务端零协议变更）</td>
										<td>P0</td>
										<td>server/domains/session-core/ + 3 份 *-room-hub.ts</td>
										<td data-testid="last-col-cell">已完成（b99b4a25d / f7d3f1cd0）</td>
									</tr>
								</tbody>
							</table>
						</div>
					</div>
				</div>
			</div>,
		);
		await flushLayout();

		const wrap = document.querySelector<HTMLElement>("[data-testid='table-wrap']")!;
		const table = document.querySelector<HTMLTableElement>("[data-testid='md-table']")!;
		const lastCell = document.querySelector<HTMLTableCellElement>("[data-testid='last-col-cell']")!;

		// 表格自身必须保持原生 table 布局且不形成嵌套横向滚动容器
		const tableCs = getComputedStyle(table);
		expect(tableCs.display).toBe("table");
		expect(tableCs.overflowX).toBe("visible");

		// 外层容器确实溢出可横向滚动，且完整承载 table 真实宽度
		expect(wrap.scrollWidth).toBeGreaterThan(wrap.clientWidth);
		expect(table.getBoundingClientRect().width).toBeGreaterThanOrEqual(600);
		expect(wrap.scrollWidth).toBeGreaterThanOrEqual(Math.floor(table.getBoundingClientRect().width));

		// 滚到底后，最后一列（第 6 列）右边界完整落在外层视口内，不会卡在半路
		wrap.scrollLeft = wrap.scrollWidth;
		await flushLayout();
		expect(wrap.scrollLeft).toBeGreaterThan(0);

		const wrapRect = wrap.getBoundingClientRect();
		const lastCellRect = lastCell.getBoundingClientRect();
		expect(lastCellRect.left).toBeGreaterThanOrEqual(wrapRect.left - 1);
		expect(lastCellRect.right).toBeLessThanOrEqual(wrapRect.right + 1);
	});

	it("浅色主题下代码预览 .hljs 不被 github-dark.css 黑底反向覆盖", async () => {
		mount(
			<div data-color-scheme="light" className="fp-code">
				<code className="hljs" data-testid="hljs-light">
					const x = 1;
				</code>
			</div>,
		);
		await flushLayout();

		const code = document.querySelector<HTMLElement>("[data-testid='hljs-light']")!;
		const cs = getComputedStyle(code);
		// github-dark.css 的 rgb(13, 17, 23) 不得盖过 code-content.css 的浅色透明底
		expect(cs.backgroundColor).not.toBe("rgb(13, 17, 23)");
		expect(cs.color).toBe("rgb(31, 35, 40)");
	});
});
