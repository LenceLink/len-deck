import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "../../web/src/styles.css";
import { setAppSend } from "../../web/src/app-globals";
import { ModelPickerModal } from "../../web/src/components/ModelPickerModal";
import { ModelConfigModal } from "../../web/src/components/ModelConfigModal";
import { PluginManagerModal } from "../../web/src/components/PluginManagerModal";
import { GlobalSearchModal } from "../../web/src/components/GlobalSearchModal";
import { ToolApprovalDialog } from "../../web/src/components/ToolApprovalDialog";
import { TurnReviewDrawer, dispatchOpenTurnReview } from "../../web/src/components/TurnReviewDrawer";
import { ToolDiffDrawer } from "../../web/src/components/ToolDiffDrawer";
import { dispatchOpenToolDiff } from "../../web/src/components/tool-diff-events";
import { TurnDiffSummaryCard } from "../../web/src/components/TurnDiffSummaryCard";
import { BotEditDialog } from "../../web/src/components/BotEditDialog";

/** 等待两帧并留一小段真实排版时间，确保 React 提交与浏览器布局完成 */
async function flushLayout(): Promise<void> {
	await new Promise<void>((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});
	await new Promise<void>((resolve) => setTimeout(resolve, 40));
}

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;
const origFetch = window.fetch;

function mount(node: React.ReactNode): void {
	activeHost = document.createElement("div");
	document.body.appendChild(activeHost);
	activeRoot = createRoot(activeHost);
	activeRoot.render(node);
}

beforeEach(() => {
	setAppSend(() => true);
});

afterEach(async () => {
	activeRoot?.unmount();
	activeRoot = null;
	activeHost?.remove();
	activeHost = null;
	document.documentElement.style.removeProperty("--vv-height");
	window.fetch = origFetch;
	setAppSend(null);
	await flushLayout();
});

describe("高频弹窗 / 审查抽屉 / TurnDiffSummaryCard 在 390px 与软键盘 --vv-height 下的布局回归", () => {
	it("ModelPickerModal：390px 下不被 440px 最小宽度撑破，高度跟随 --vv-height，关闭键可点", async () => {
		await page.viewport(390, 844);
		document.documentElement.style.setProperty("--vv-height", "420px");
		const onClose = vi.fn();

		mount(
			<ModelPickerModal
				models={[{ id: "p/m", name: "模型", provider: "p", reasoning: false, vision: false }]}
				currentModelId="p/m"
				onSelect={() => {}}
				onClose={onClose}
			/>,
		);
		await flushLayout();

		const modal = document.querySelector<HTMLElement>(".modal.dd-menu-model");
		expect(modal).not.toBeNull();
		const rect = modal!.getBoundingClientRect();
		expect(rect.left).toBeGreaterThanOrEqual(-0.5);
		expect(rect.right).toBeLessThanOrEqual(390.5);
		expect(parseFloat(getComputedStyle(modal!).minWidth)).toBe(0);
		expect(modal!.scrollWidth).toBeLessThanOrEqual(modal!.clientWidth + 1);
		expect(rect.height).toBeLessThanOrEqual(420 - 16 + 1);

		const close = modal!.querySelector<HTMLButtonElement>(".dd-header-btn");
		expect(close).not.toBeNull();
		const closeRect = close!.getBoundingClientRect();
		expect(closeRect.left).toBeGreaterThanOrEqual(rect.left - 0.5);
		expect(closeRect.right).toBeLessThanOrEqual(rect.right + 0.5);
		expect(closeRect.right).toBeLessThanOrEqual(390.5);
		close!.click();
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("ModelConfigModal：390px 下头部操作区换行不溢出，关闭键在视口内可点，高度跟随 --vv-height", async () => {
		await page.viewport(390, 844);
		document.documentElement.style.setProperty("--vv-height", "420px");
		const onClose = vi.fn();

		mount(
			<ModelConfigModal
				providers={
					[
						{
							providerId: "custom-demo",
							enabled: true,
							name: "演示服务商",
							api: "openai-completions",
							baseUrl: "https://api.example.com/v1",
							hasApiKey: true,
							authHeader: false,
							models: [],
						},
					] as any
				}
				providerStatus={
					[
						{
							id: "builtin-provider",
							name: "内置服务商",
							configured: false,
							supportsApiKey: true,
							supportsOAuth: false,
							usingOAuth: false,
						},
					] as any
				}
				providerKeys={{}}
				providerOAuthFlows={[]}
				providerOAuthResults={{}}
				defaultModel="custom-demo/a-very-long-default-model-name-for-narrow-header"
				onClose={onClose}
			/>,
		);
		await flushLayout();

		const modal = document.querySelector<HTMLElement>(".modal.model-studio-modal");
		expect(modal).not.toBeNull();
		const rect = modal!.getBoundingClientRect();
		expect(rect.left).toBeGreaterThanOrEqual(-0.5);
		expect(rect.right).toBeLessThanOrEqual(390.5);
		expect(modal!.scrollWidth).toBeLessThanOrEqual(modal!.clientWidth + 1);
		expect(rect.height).toBeLessThanOrEqual(420 - 16 + 1);

		const header = modal!.querySelector<HTMLElement>(".studio-header");
		expect(header).not.toBeNull();
		expect(header!.scrollWidth).toBeLessThanOrEqual(header!.clientWidth + 1);
		expect(getComputedStyle(header!).flexWrap).toBe("wrap");

		const close = modal!.querySelector<HTMLButtonElement>(".studio-header-iconbtn.close-btn");
		expect(close).not.toBeNull();
		const closeRect = close!.getBoundingClientRect();
		expect(closeRect.left).toBeGreaterThanOrEqual(rect.left - 0.5);
		expect(closeRect.right).toBeLessThanOrEqual(rect.right + 0.5);
		expect(closeRect.right).toBeLessThanOrEqual(390.5);
		expect(closeRect.width).toBeGreaterThan(0);
		close!.click();
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("PluginManagerModal：390px 下标题不被压扁、筛选条换行、卡片改上下两行、关闭键可点且高度跟随 --vv-height", async () => {
		await page.viewport(390, 844);
		document.documentElement.style.setProperty("--vv-height", "420px");
		const onClose = vi.fn();

		mount(
			<PluginManagerModal
				open
				onClose={onClose}
				plugins={
					[
						{
							id: "demo-plugin",
							name: "超长演示插件名称用于窄屏回归测试",
							version: "1.0.0",
							hasClient: false,
							view: false,
							active: true,
						},
					] as any
				}
				disabledPlugins={[]}
				onTogglePlugin={() => {}}
				onOpenMarketplace={() => {}}
			/>,
		);
		await flushLayout();

		const modal = document.querySelector<HTMLElement>(".plugin-mgr-modal");
		expect(modal).not.toBeNull();
		const rect = modal!.getBoundingClientRect();
		expect(rect.left).toBeGreaterThanOrEqual(-0.5);
		expect(rect.right).toBeLessThanOrEqual(390.5);
		expect(modal!.scrollWidth).toBeLessThanOrEqual(modal!.clientWidth + 1);
		expect(parseFloat(getComputedStyle(modal!).maxHeight)).toBeLessThanOrEqual(420 - 16 + 1);

		const titleLeft = modal!.querySelector<HTMLElement>(".plugin-mgr-title-left");
		const title = modal!.querySelector<HTMLElement>(".plugin-mgr-title");
		expect(titleLeft).not.toBeNull();
		expect(title).not.toBeNull();
		expect(titleLeft!.getBoundingClientRect().width).toBeGreaterThanOrEqual(139);
		const titleRect = title!.getBoundingClientRect();
		expect(titleRect.width).toBeGreaterThan(50);
		expect(titleRect.height).toBeLessThan(40);

		const toolbar = modal!.querySelector<HTMLElement>(".plugin-mgr-toolbar");
		expect(toolbar).not.toBeNull();
		expect(toolbar!.scrollWidth).toBeLessThanOrEqual(toolbar!.clientWidth + 1);
		expect(getComputedStyle(modal!.querySelector<HTMLElement>(".plugin-mgr-filters")!).flexWrap).toBe("wrap");

		const cardHead = modal!.querySelector<HTMLElement>(".plugin-mgr-card-head");
		const identity = modal!.querySelector<HTMLElement>(".plugin-mgr-card-identity");
		const controls = modal!.querySelector<HTMLElement>(".plugin-mgr-card-controls");
		const cardName = modal!.querySelector<HTMLElement>(".plugin-mgr-card-name");
		expect(cardHead).not.toBeNull();
		expect(identity).not.toBeNull();
		expect(controls).not.toBeNull();
		expect(cardName).not.toBeNull();
		expect(getComputedStyle(cardHead!).flexDirection).toBe("column");
		// 操作区在身份信息下方（上下两行）
		expect(controls!.getBoundingClientRect().top).toBeGreaterThanOrEqual(identity!.getBoundingClientRect().bottom - 1);
		// 插件名保持横向可读宽度，不被压成竖排
		const nameRect = cardName!.getBoundingClientRect();
		expect(nameRect.width).toBeGreaterThan(100);
		expect(nameRect.height).toBeLessThan(30);

		const close = modal!.querySelector<HTMLButtonElement>(".plugin-mgr-close-btn");
		expect(close).not.toBeNull();
		const closeRect = close!.getBoundingClientRect();
		expect(closeRect.left).toBeGreaterThanOrEqual(rect.left - 0.5);
		expect(closeRect.right).toBeLessThanOrEqual(rect.right + 0.5);
		expect(closeRect.width).toBeGreaterThanOrEqual(28);
		expect(closeRect.height).toBeGreaterThanOrEqual(28);
		close!.click();
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("GlobalSearchModal：.gs-modal 的 max-height 跟随 70dvh 与 --vv-height，结果区保持可滚动", async () => {
		await page.viewport(390, 844);
		document.documentElement.style.setProperty("--vv-height", "420px");

		mount(
			<GlobalSearchModal
				open
				projects={[]}
				fileSearch={null}
				sessionSearch={null}
				onClose={() => {}}
				onSwitchSession={() => {}}
				onSwitchProject={() => {}}
				onPreviewFile={() => {}}
			/>,
		);
		await flushLayout();

		const modal = document.querySelector<HTMLElement>(".gs-modal");
		expect(modal).not.toBeNull();
		const cs = getComputedStyle(modal!);
		// min(70dvh=590.8px, 420-16=404px) -> 404px
		expect(parseFloat(cs.maxHeight)).toBeLessThanOrEqual(405);
		expect(parseFloat(cs.maxHeight)).toBeGreaterThan(300);
		expect(modal!.getBoundingClientRect().right).toBeLessThanOrEqual(390.5);

		const results = modal!.querySelector<HTMLElement>(".gs-results");
		expect(results).not.toBeNull();
		expect(getComputedStyle(results!).overflowY).toBe("auto");
		expect(getComputedStyle(results!).minHeight).toBe("0px");
	});

	it("ToolApprovalDialog：头部允许换行不压扁标题/工具名，高度跟随 --vv-height，操作栏可滚动触达", async () => {
		await page.viewport(390, 844);
		document.documentElement.style.setProperty("--vv-height", "420px");

		const approval = {
			id: "approval-1",
			toolCallId: "call-1",
			toolName: "mcp__very_long_tool_name_for_narrow_screen",
			conversationTitle: "一个比较长的会话标题用于测试窄屏头部换行",
			reason: "这是一段很长的风险提示文案，用于撑开弹窗内容并验证操作栏仍然可以在弹窗可视区内滚动触达。".repeat(4),
			category: { id: "danger", label: "高危命令", labelEn: "Dangerous command" },
			params: { command: "echo " + "very-long-command-segment ".repeat(20) },
		};

		mount(<ToolApprovalDialog approvals={[approval] as any} mode="all" />);
		await flushLayout();

		const modal = document.querySelector<HTMLElement>(".approval-modal");
		expect(modal).not.toBeNull();
		const modalRect = modal!.getBoundingClientRect();
		expect(modalRect.right).toBeLessThanOrEqual(390.5);
		expect(parseFloat(getComputedStyle(modal!).maxHeight)).toBeLessThanOrEqual(420 - 16 + 1);
		expect(modalRect.height).toBeLessThanOrEqual(420 - 16 + 1);

		const head = modal!.querySelector<HTMLElement>(".tool-info-head");
		const title = modal!.querySelector<HTMLElement>(".tool-info-title");
		const name = modal!.querySelector<HTMLElement>(".tool-info-name");
		expect(head).not.toBeNull();
		expect(title).not.toBeNull();
		expect(name).not.toBeNull();
		expect(getComputedStyle(head!).flexWrap).toBe("wrap");
		expect(title!.getBoundingClientRect().width).toBeGreaterThan(60);
		expect(name!.getBoundingClientRect().width).toBeGreaterThan(80);
		expect(name!.getBoundingClientRect().height).toBeLessThan(30);

		const body = modal!.querySelector<HTMLElement>(".tool-info-body");
		expect(body).not.toBeNull();
		expect(body!.scrollHeight).toBeGreaterThan(body!.clientHeight);
		body!.scrollTop = body!.scrollHeight;
		await flushLayout();

		const actionRow = body!.lastElementChild as HTMLElement;
		const approveBtn = actionRow.querySelector<HTMLButtonElement>("button:last-child");
		expect(approveBtn).not.toBeNull();
		const btnRect = approveBtn!.getBoundingClientRect();
		const bodyRect = body!.getBoundingClientRect();
		expect(btnRect.bottom).toBeLessThanOrEqual(modalRect.bottom + 1);
		expect(btnRect.bottom).toBeLessThanOrEqual(bodyRect.bottom + 1);
		expect(btnRect.top).toBeGreaterThanOrEqual(bodyRect.top - 1);
	});

	it("TurnReviewDrawer / ToolDiffDrawer：抽屉高度跟随 --vv-height，移动端关闭键热区至少 32×32", async () => {
		await page.viewport(390, 844);
		document.documentElement.style.setProperty("--vv-height", "420px");

		const turnDiffs = [
			{
				turnId: "turn-1",
				createdAt: 1,
				files: [
					{
						path: "src/a.ts",
						displayPath: "src/a.ts",
						status: "modified",
						additions: 2,
						deletions: 1,
						patch: "@@ -1 +1 @@\n-a\n+b",
					},
				],
			},
		];
		mount(<TurnReviewDrawer turnDiffs={turnDiffs as any} />);
		await flushLayout();
		dispatchOpenTurnReview("turn-1");
		await flushLayout();

		const reviewDrawer = document.querySelector<HTMLElement>(".turn-review-drawer");
		expect(reviewDrawer).not.toBeNull();
		expect(reviewDrawer!.getBoundingClientRect().height).toBeLessThanOrEqual(420 + 1);
		expect(reviewDrawer!.getBoundingClientRect().height).toBeGreaterThan(300);
		const reviewClose = reviewDrawer!.querySelector<HTMLElement>(".turn-review-close");
		expect(reviewClose).not.toBeNull();
		expect(reviewClose!.getBoundingClientRect().width).toBeGreaterThanOrEqual(32);
		expect(reviewClose!.getBoundingClientRect().height).toBeGreaterThanOrEqual(32);

		// 切换到 ToolDiffDrawer（复用同一套抽屉样式）
		activeRoot?.unmount();
		activeRoot = null;
		activeHost?.remove();
		activeHost = null;
		await flushLayout();
		mount(<ToolDiffDrawer />);
		await flushLayout();
		dispatchOpenToolDiff({
			filePath: "src/b.ts",
			toolName: "edit_file",
			isWrite: false,
			language: "typescript",
			stats: { additions: 1, deletions: 1 },
			hunks: [],
		} as any);
		await flushLayout();

		const diffDrawer = document.querySelector<HTMLElement>(".turn-review-drawer");
		expect(diffDrawer).not.toBeNull();
		expect(diffDrawer!.getBoundingClientRect().height).toBeLessThanOrEqual(420 + 1);
		const diffClose = diffDrawer!.querySelector<HTMLElement>(".turn-review-close");
		expect(diffClose).not.toBeNull();
		expect(diffClose!.getBoundingClientRect().width).toBeGreaterThanOrEqual(32);
		expect(diffClose!.getBoundingClientRect().height).toBeGreaterThanOrEqual(32);
	});

	it("TurnDiffSummaryCard：超长文件名单行省略且不把统计推到卡片外", async () => {
		await page.viewport(390, 844);
		const longBase = "very-long-file-name-segment-".repeat(8) + "end.ts";
		const fullPath = `/project/src/${longBase}`;

		mount(
			<div style={{ width: 360 }}>
				<TurnDiffSummaryCard
					diff={
						{
							turnId: "turn-1",
							createdAt: 1,
							files: [
								{
									path: fullPath,
									displayPath: fullPath,
									status: "modified",
									additions: 10,
									deletions: 2,
									patch: "",
								},
							],
						} as any
					}
				/>
			</div>,
		);
		await flushLayout();

		const card = document.querySelector<HTMLElement>(".turn-diff-card");
		expect(card).not.toBeNull();
		card!.querySelector<HTMLButtonElement>(".turn-diff-card-toggle")!.click();
		await flushLayout();

		const row = document.querySelector<HTMLElement>(".turn-diff-file-row");
		const name = document.querySelector<HTMLElement>(".turn-diff-file-name");
		const stats = document.querySelector<HTMLElement>(".turn-diff-file-stats");
		expect(row).not.toBeNull();
		expect(name).not.toBeNull();
		expect(stats).not.toBeNull();

		const rowRect = row!.getBoundingClientRect();
		const cardRect = card!.getBoundingClientRect();
		const statsRect = stats!.getBoundingClientRect();
		expect(row!.scrollWidth).toBeLessThanOrEqual(row!.clientWidth + 1);
		expect(statsRect.right).toBeLessThanOrEqual(rowRect.right + 1);
		expect(statsRect.right).toBeLessThanOrEqual(cardRect.right + 1);

		const nameCs = getComputedStyle(name!);
		expect(nameCs.overflow).toBe("hidden");
		expect(nameCs.textOverflow).toBe("ellipsis");
		expect(nameCs.whiteSpace).toBe("nowrap");
		expect(parseFloat(nameCs.minWidth)).toBe(0);
		expect(parseFloat(getComputedStyle(stats!).flexShrink)).toBe(0);
	});

	it("BotEditDialog：加载态弹窗高度按 --vv-height 收敛，关闭按钮最小高度 32px 且可点", async () => {
		await page.viewport(390, 844);
		document.documentElement.style.setProperty("--vv-height", "420px");
		// 保持加载态：请求挂起不返回
		window.fetch = vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch;
		const onClose = vi.fn();

		mount(<BotEditDialog botId="bot-1" onClose={onClose} />);
		await flushLayout();

		const dialog = document.querySelector<HTMLElement>(".lp-memory-dialog-state");
		expect(dialog).not.toBeNull();
		const maxHeight = parseFloat(getComputedStyle(dialog!).maxHeight);
		expect(maxHeight).toBeLessThanOrEqual(420 - 16 + 1);
		expect(maxHeight).toBeGreaterThan(300);

		const close = dialog!.querySelector<HTMLButtonElement>(".lp-memory-close");
		expect(close).not.toBeNull();
		const closeRect = close!.getBoundingClientRect();
		expect(closeRect.height).toBeGreaterThanOrEqual(32);
		expect(closeRect.width).toBeGreaterThanOrEqual(32);
		close!.click();
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
