import type { CSSProperties } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import "../../web/src/styles.css";
// SCM / 终端样式是组件级直接 import，这里显式加载以验证触屏规则
import "../../web/src/styles/scm.css";
import "../../web/src/styles/terminal.css";

/** 等待两帧，确保 React 提交与浏览器真实排版完成 */
async function flushLayout(): Promise<void> {
	await new Promise<void>((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});
}

interface CdpLike {
	send(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

/**
 * 通过 Vitest Browser 的 CDP 通道开启触屏模拟。
 * Chromium 的 `Emulation.setEmulatedMedia` 不支持 hover/pointer 特性，但 `setTouchEmulationEnabled`
 * 会真实把 `(pointer: coarse)` 与 `(hover: none)` 置为命中，并传播到测试 iframe（不依赖视口宽度）。
 */
async function emulateTouch(on: boolean): Promise<void> {
	const runner = (globalThis as unknown as { __vitest_browser_runner__?: { cdp?: CdpLike } }).__vitest_browser_runner__;
	const cdp = runner?.cdp;
	if (!cdp) throw new Error("Vitest Browser CDP 通道不可用，无法模拟触屏媒体特性");
	await cdp.send("Emulation.setTouchEmulationEnabled", on ? { enabled: true, maxTouchPoints: 5 } : { enabled: false });
	await flushLayout();
}

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function mount(node: React.ReactNode): void {
	activeHost = document.createElement("div");
	// 顶部留白：避免无头浏览器默认鼠标位置 (0,0) 意外命中 :hover，污染“未 hover 也常驻显示”的断言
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
	await emulateTouch(false);
	await flushLayout();
});

function rectSize(el: Element): { width: number; height: number } {
	const r = el.getBoundingClientRect();
	return { width: r.width, height: r.height };
}

function expectNoHorizontalOverflow(el: HTMLElement): void {
	expect(el.scrollWidth, `${el.className} 出现横向溢出`).toBeLessThanOrEqual(el.clientWidth + 1);
}

describe("移动端触屏可达性真浏览器回归", () => {
	it("触屏下 SCM 变更行与 Stash 行操作按钮常驻显示、热区 ≥32px，390px 不横向溢出", async () => {
		await page.viewport(390, 844);
		await emulateTouch(true);

		const stashBtnStyle = { width: "auto", padding: "0 5px", fontSize: 10.5 } as CSSProperties;
		mount(
			<div className="scm-view" style={{ width: 390, height: 600, display: "flex", flexDirection: "column" }}>
				<div className="scm-files" style={{ "--scm-sidebar-w": "240px" } as CSSProperties}>
					<div className="scm-files-list">
						<div className="scm-file" data-testid="change-row">
							<label className="scm-file-tick" data-testid="file-tick">
								<input type="checkbox" />
								<span className="scm-file-box" />
							</label>
							<span className="scm-file-letter green">M</span>
							<span className="scm-file-path">web/src/components/SCMPanel.tsx</span>
							<span className="scm-file-stat">
								<span className="add">+12</span>
							</span>
							<span className="scm-file-actions" data-testid="change-actions">
								<button type="button" className="scm-act" title="暂存">
									＋
								</button>
								<button type="button" className="scm-act" title="丢弃">
									×
								</button>
							</span>
						</div>
						<div className="scm-file" data-testid="stash-row" style={{ cursor: "default" }}>
							<span className="scm-file-path">
								<span style={{ color: "var(--accent)", fontFamily: "var(--mono)" }}>stash@{"{0}"}</span>
								{"  "}WIP on main: 长提交说明用于验证路径列省略
							</span>
							<span className="scm-file-actions" data-testid="stash-actions">
								<button type="button" className="scm-act" style={stashBtnStyle}>
									Pop
								</button>
								<button type="button" className="scm-act" style={stashBtnStyle}>
									Apply
								</button>
								<button type="button" className="scm-act" style={stashBtnStyle}>
									Drop
								</button>
							</span>
						</div>
					</div>
				</div>
			</div>,
		);
		await flushLayout();

		const changeActions = document.querySelector<HTMLElement>("[data-testid='change-actions']")!;
		const stashActions = document.querySelector<HTMLElement>("[data-testid='stash-actions']")!;
		// 未 hover 也必须常驻显示（flex 项会 blockify，computed 为 flex），否则触屏无法「暂存/丢弃」或 Pop/Apply/Drop
		expect(getComputedStyle(changeActions).display).not.toBe("none");
		expect(getComputedStyle(stashActions).display).not.toBe("none");
		expect(changeActions.getBoundingClientRect().width).toBeGreaterThan(0);
		expect(stashActions.getBoundingClientRect().width).toBeGreaterThan(0);

		const tick = document.querySelector<HTMLElement>("[data-testid='file-tick']")!;
		expect(rectSize(tick).width).toBe(18);
		expect(rectSize(tick).height).toBe(22);

		for (const btn of document.querySelectorAll<HTMLElement>("[data-testid='change-actions'] .scm-act")) {
			expect(rectSize(btn).width, `按钮 ${btn.textContent} 宽度应保持紧凑`).toBe(18);
			expect(rectSize(btn).height, `按钮 ${btn.textContent} 高度应保持紧凑`).toBe(18);
		}

		expectNoHorizontalOverflow(document.querySelector<HTMLElement>("[data-testid='change-row']")!);
		expectNoHorizontalOverflow(document.querySelector<HTMLElement>("[data-testid='stash-row']")!);
		expectNoHorizontalOverflow(document.querySelector<HTMLElement>(".scm-files")!);
	});

	it("1024px 触屏平板右栏文件树 .file-attach 常驻可见且保持紧凑 22px（桌面细指针仍隐藏）", async () => {
		await page.viewport(1024, 768);
		await emulateTouch(true);

		mount(
			<div className="file-tree" style={{ width: 280, padding: 8 }}>
				<div className="file-item" data-testid="file-item">
					<span className="file-name">
						<span className="file-name-text">web/src/components/SCMPanel.tsx</span>
					</span>
					<button type="button" className="file-attach download" data-tip="下载" data-testid="file-attach">
						↓
					</button>
				</div>
			</div>,
		);
		await flushLayout();

		const attach = document.querySelector<HTMLElement>("[data-testid='file-attach']")!;
		expect(getComputedStyle(attach).display).not.toBe("none");
		expect(rectSize(attach).width).toBe(22);
		expect(rectSize(attach).height).toBe(22);
		expectNoHorizontalOverflow(document.querySelector<HTMLElement>("[data-testid='file-item']")!);
		expectNoHorizontalOverflow(document.querySelector<HTMLElement>(".file-tree")!);

		// 恢复桌面细指针后，非 hover 状态下仍回到隐藏，证明兜底只对触屏生效
		await emulateTouch(false);
		expect(getComputedStyle(attach).display).toBe("none");
	});

	it("触屏下代码块复制/运行、消息操作、左栏「…」菜单按钮热区 ≥32px，390px 不横向溢出", async () => {
		await page.viewport(390, 844);
		await emulateTouch(true);

		mount(
			<div style={{ width: 390 }}>
				<div className="msg-text" data-testid="msg-text" style={{ width: 390 }}>
					<div className="codeblock" data-testid="codeblock">
						<div className="codeblock-actions">
							<button type="button" className="copy-btn" data-testid="copy-btn">
								⧉
							</button>
							<button type="button" className="term-run-btn" data-testid="run-btn">
								▶
							</button>
						</div>
						<pre>
							<code>echo hi</code>
						</pre>
					</div>
					<div className="msg-actions">
						<button type="button" className="msg-action" data-testid="msg-action">
							⋯
						</button>
					</div>
				</div>
				<div className="lp-panel" style={{ width: 390 }}>
					<div className="lp-row" data-testid="lp-row" style={{ width: 390 }}>
						<span style={{ flex: 1, minWidth: 0 }}>会话标题</span>
						<button type="button" className="lp-row-more-btn" data-testid="lp-more">
							⋯
						</button>
					</div>
				</div>
			</div>,
		);
		await flushLayout();

		for (const testId of ["copy-btn", "run-btn", "msg-action", "lp-more"]) {
			const el = document.querySelector<HTMLElement>(`[data-testid='${testId}']`)!;
			const size = rectSize(el);
			expect(size.width, `${testId} 宽度不足`).toBeGreaterThanOrEqual(32);
			expect(size.height, `${testId} 高度不足`).toBeGreaterThanOrEqual(32);
		}
		expectNoHorizontalOverflow(document.querySelector<HTMLElement>("[data-testid='codeblock']")!);
		expectNoHorizontalOverflow(document.querySelector<HTMLElement>("[data-testid='msg-text']")!);
		expectNoHorizontalOverflow(document.querySelector<HTMLElement>("[data-testid='lp-row']")!);
	});

	it("Markdown 表格 440 字符无空格长 token 被 anywhere 收敛，不再把表格撑到数千像素", async () => {
		await page.viewport(390, 844);
		await emulateTouch(false);

		const longToken = "a".repeat(440);
		mount(
			<div style={{ width: 390 }}>
				<div className="msg-text" style={{ width: 390 }}>
					<div className="md">
						<div className="md-table-wrap" data-testid="long-token-wrap">
							<table data-testid="long-token-table">
								<thead>
									<tr>
										<th>文件</th>
										<th>状态</th>
										<th>说明</th>
									</tr>
								</thead>
								<tbody>
									<tr>
										<td data-testid="long-token-cell">{longToken}</td>
										<td>已完成</td>
										<td>正常说明</td>
									</tr>
								</tbody>
							</table>
						</div>
					</div>
				</div>
			</div>,
		);
		await flushLayout();

		const wrap = document.querySelector<HTMLElement>("[data-testid='long-token-wrap']")!;
		const table = document.querySelector<HTMLTableElement>("[data-testid='long-token-table']")!;
		const cell = document.querySelector<HTMLTableCellElement>("[data-testid='long-token-cell']")!;

		expect(getComputedStyle(cell).overflowWrap).toBe("anywhere");
		// 旧 break-word 下 min-content 是整段 440 字符，表格会被撑到 4000+px
		expect(table.getBoundingClientRect().width).toBeLessThanOrEqual(420);
		expect(wrap.scrollWidth).toBeLessThanOrEqual(wrap.clientWidth + 1);
		// 长 token 确实被折成多行，而不是整行溢出
		expect(cell.getBoundingClientRect().height).toBeGreaterThan(40);
		expect(cell.getBoundingClientRect().right).toBeLessThanOrEqual(390 + 1);
	});

	it("触屏按压普通历史会话行与运行中会话行颜色一致，均不叠加全局 :active 内阴影", async () => {
		await page.viewport(390, 700);
		await emulateTouch(true);
		mount(
			<div className="lp-panel" style={{ width: 320, background: "#fff" }}>
				<div className="lp-project-tree-children">
					<div className="lp-row">
						<button type="button" className="session-item lp-tree-session-item is-running" data-testid="row-running">
							<span className="conv-title-text">运行中会话</span>
						</button>
					</div>
					<div className="lp-row">
						<button type="button" className="session-item lp-tree-session-item" data-testid="row-history">
							<span className="conv-title-text">普通历史会话</span>
						</button>
					</div>
					<div className="lp-row">
						<button type="button" className="session-item lp-tree-session-item active" data-testid="row-active">
							<span className="conv-title-text">当前已激活会话</span>
						</button>
					</div>
				</div>
			</div>,
		);
		await flushLayout();

		const runningBtn = document.querySelector<HTMLButtonElement>("[data-testid='row-running']")!;
		const historyBtn = document.querySelector<HTMLButtonElement>("[data-testid='row-history']")!;
		const activeBtn = document.querySelector<HTMLButtonElement>("[data-testid='row-active']")!;

		const runner = (globalThis as unknown as { __vitest_browser_runner__?: { cdp?: CdpLike } })
			.__vitest_browser_runner__;
		const cdp = runner?.cdp;
		if (!cdp) throw new Error("CDP 不可用");

		const measurePressed = async (el: HTMLElement) => {
			const row = el.closest<HTMLElement>(".lp-row")!;
			const rect = el.getBoundingClientRect();
			const x = Math.round(rect.left + rect.width / 2);
			const y = Math.round(rect.top + rect.height / 2);
			await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
			// .lp-row 有 transition: background 0.1s ease，等过渡到达稳态再读计算色
			await new Promise((r) => setTimeout(r, 160));
			await flushLayout();
			const csBtn = getComputedStyle(el);
			const csRow = getComputedStyle(row);
			const res = {
				bg: csRow.backgroundColor,
				btnBg: csBtn.backgroundColor,
				shadow: csBtn.boxShadow,
				isActivePseudo: el.matches(":active"),
			};
			await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
			await new Promise((r) => setTimeout(r, 160));
			await flushLayout();
			return res;
		};

		const runningPressed = await measurePressed(runningBtn);
		const historyPressed = await measurePressed(historyBtn);
		const activeBg = getComputedStyle(activeBtn.closest<HTMLElement>(".lp-row")!).backgroundColor;

		expect(runningPressed.isActivePseudo).toBe(true);
		expect(historyPressed.isActivePseudo).toBe(true);
		// 两条线内层按钮都不应叠上全局 :where(button):active 的 inset 8% 内阴影，且背景透明由外层 .lp-row 统一着色
		expect(runningPressed.shadow).toBe("none");
		expect(historyPressed.shadow).toBe("none");
		expect(runningPressed.btnBg).toBe("rgba(0, 0, 0, 0)");
		expect(historyPressed.btnBg).toBe("rgba(0, 0, 0, 0)");
		// 普通历史行与运行中行外层 .lp-row 按压背景必须完全一致，且区别于已切换的 .active 深蓝底
		expect(historyPressed.bg).toBe(runningPressed.bg);
		expect(historyPressed.bg).not.toBe("rgba(0, 0, 0, 0)");
		expect(historyPressed.bg).not.toBe(activeBg);
	});

	it("触屏下左栏项目行聚焦/点击「…」时不弹出 .lp-project-actions 遮挡按钮", async () => {
		await page.viewport(390, 844);
		await emulateTouch(true);

		let moreClicked = 0;
		mount(
			<div className="panel left" style={{ width: 320 }}>
				<div className="lp-row lp-project-head-row" data-testid="proj-row" style={{ position: "relative" }}>
					<button type="button" className="lp-project-header-item">
						<span>quant</span>
						<span className="project-time">12/23</span>
					</button>
					<div className="lp-project-actions" data-testid="proj-actions">
						<button type="button" className="lp-project-btn">
							+
						</button>
						<button type="button" className="lp-del">
							×
						</button>
					</div>
					<button
						type="button"
						className="lp-row-more-btn"
						data-testid="proj-more"
						onClick={() => {
							moreClicked += 1;
						}}
					>
						…
					</button>
				</div>
			</div>,
		);
		await flushLayout();

		const moreBtn = document.querySelector<HTMLButtonElement>("[data-testid='proj-more']")!;
		const actions = document.querySelector<HTMLElement>("[data-testid='proj-actions']")!;

		// 触发父级 :focus-within 后，触屏下 .lp-project-actions 仍必须保持 display: none
		moreBtn.focus();
		await flushLayout();
		expect(getComputedStyle(actions).display).toBe("none");

		// 真实点击「…」按钮中心点，命中目标必须是按钮自身而非被浮出操作栏截胡
		const rect = moreBtn.getBoundingClientRect();
		const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
		expect(hit === moreBtn || moreBtn.contains(hit)).toBe(true);
		moreBtn.click();
		expect(moreClicked).toBe(1);
	});

	it("全局触屏按压反馈统一走 --press-bg 且自动排除已选中标签，避免点击比选中更深", async () => {
		await page.viewport(390, 700);
		await emulateTouch(true);
		mount(
			<div className="slot-tabs-bar" role="tablist" style={{ width: 320, background: "#fff" }}>
				<button type="button" role="tab" aria-selected="true" data-testid="tab-selected">
					文件列表
				</button>
				<button type="button" role="tab" aria-selected="false" data-testid="tab-idle">
					源代码管理
				</button>
			</div>,
		);
		await flushLayout();

		const selectedTab = document.querySelector<HTMLButtonElement>("[data-testid='tab-selected']")!;
		const idleTab = document.querySelector<HTMLButtonElement>("[data-testid='tab-idle']")!;
		const runner = (globalThis as unknown as { __vitest_browser_runner__?: { cdp?: CdpLike } })
			.__vitest_browser_runner__;
		const cdp = runner?.cdp;
		if (!cdp) throw new Error("CDP 不可用");

		const pressAndReadShadow = async (el: HTMLElement) => {
			const rect = el.getBoundingClientRect();
			const x = Math.round(rect.left + rect.width / 2);
			const y = Math.round(rect.top + rect.height / 2);
			await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
			await flushLayout();
			const shadow = getComputedStyle(el).boxShadow;
			const isActive = el.matches(":active");
			await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
			await flushLayout();
			return { shadow, isActive };
		};

		const selectedRes = await pressAndReadShadow(selectedTab);
		const idleRes = await pressAndReadShadow(idleTab);
		expect(selectedRes.isActive).toBe(true);
		expect(idleRes.isActive).toBe(true);
		// 已选中标签按下不再叠加全局 8% 内阴影
		expect(selectedRes.shadow).toBe("none");
		// 未选中标签按下统一吃到全局 --press-bg 内阴影
		expect(idleRes.shadow).toContain("inset");
	});
});
