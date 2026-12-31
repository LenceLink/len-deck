import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import "../../web/src/styles.css";
import "../../web/src/styles/drawer.css";
import { QuestionQueue } from "../../web/src/components/QuestionQueue";
import { ChatInput } from "../../web/src/components/ChatInput";
import { LanguageProvider } from "../../web/src/i18n";
import { TemplateProvider } from "../../web/src/components/PromptTemplates";
import { resetAppGlobals, setAppGlobals, setAppSend } from "../../web/src/app-globals";
import type { QueueQuestion } from "../../web/src/question-queue";

/** 等待两帧，确保 React 提交与浏览器真实排版完成 */
async function flushLayout(): Promise<void> {
	await new Promise<void>((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});
}

function makeLongQuestion(id = "q-long", title = "实现内网穿透与P2P架构设计"): QueueQuestion {
	return {
		id,
		conversationId: "conv-1",
		conversationTitle: title,
		audience: "user",
		createdAt: Date.now() - 57_000,
		questions: [
			{
				id: "step-1",
				header: "部署范围",
				question: "请选择本次任务需要覆盖的交付范围，并确认是否立刻上线到生产服务器？",
				options: [
					{
						label: "仅完成本地代码实现、单元测试、构建与推送到主分支",
						description: "先不触碰线上服务与反向代理配置，待人工复核后再执行生产部署脚本。",
						recommended: true,
					},
					{
						label: "完成代码实现并直接同步部署 len-tunnel-relay.service",
						description: "构建后同步推送到远程服务器并重启中继守护进程，立即生效。",
					},
					{
						label: "仅输出设计方案与变更清单，暂不修改业务代码",
						description: "用于高风险变更前的方案确认。",
					},
				],
			},
			{
				id: "step-2",
				header: "上线确认",
				question: "是否同步更新 link.lence.top 的线上中继服务并验证穿透链路？",
				options: [
					{
						label: "是，一并完成 len-tunnel-relay.service 部署与端到端联通测试",
						description: "包含配置文件核对、systemd 守护重启与外网健康探针校验。",
						recommended: true,
					},
					{
						label: "否，先仅完成 LenDeck 代码实现、测试、构建与推送，稍后再手动确认线上部署 link.lence.top",
						description: "保持线上现有服务零变动，只交付代码与构建产物。",
					},
				],
			},
		],
	};
}

function Harness({ questions, showExpandedPlan = false }: { questions: QueueQuestion[]; showExpandedPlan?: boolean }) {
	return (
		<LanguageProvider>
			<TemplateProvider currentModelId={null}>
				<div className="app" data-testid="app">
					<div className="topbar" style={{ height: 44, flexShrink: 0 }} />
					<div className="layout">
						<main className="main" data-testid="main">
							<div className="messages-wrap" data-testid="messages-wrap">
								<div className="messages" data-testid="messages">
									<div style={{ height: 800 }}>消息内容</div>
								</div>
							</div>
							<QuestionQueue questions={questions} activeConversationId="conv-1" mode="all" />
							{showExpandedPlan ? (
								<div className="plan-board" data-testid="plan-board">
									<div className="plan-board-head">
										<div className="plan-board-head-main">
											<span className="plan-board-title">任务</span>
											<span className="plan-board-count">0/8</span>
										</div>
									</div>
									<div
										className="plan-board-steps"
										style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 8 }}
									>
										{Array.from({ length: 8 }, (_, i) => (
											<div key={i} style={{ minHeight: 32, flexShrink: 0 }}>
												步骤 {i + 1}
											</div>
										))}
									</div>
								</div>
							) : (
								<div className="plan-board collapsed" data-testid="plan-board" style={{ flexShrink: 0 }}>
									<div className="plan-board-head">
										<div className="plan-board-head-main">
											<span className="plan-board-title">任务</span>
											<span className="plan-board-count">0/8</span>
										</div>
									</div>
								</div>
							)}
							<ChatInput
								streaming={false}
								hasMessages
								slashCommands={[]}
								modelState={null}
								models={[]}
								modelsLoading={false}
								attachments={[]}
								onRemoveAttachment={() => {}}
								onAddImageFiles={() => {}}
								onAddLocalFiles={() => {}}
								onNotice={() => {}}
								onSent={() => {}}
								onManageModels={() => {}}
								providerKeys={{}}
								quickPhrases={[]}
								quickPhrasesEnabled={false}
								sessionId="test-session"
								conversationId="conv-1"
								preserveDraftAcrossConversations={false}
								goalModeEnabled={false}
							/>
						</main>
					</div>
				</div>
			</TemplateProvider>
		</LanguageProvider>
	);
}

let activeRoot: Root | null = null;
let activeHost: HTMLDivElement | null = null;

function mount(node: React.ReactNode): void {
	activeHost = document.createElement("div");
	activeHost.style.height = "100%";
	document.body.appendChild(activeHost);
	activeRoot = createRoot(activeHost);
	activeRoot.render(node);
}

afterEach(async () => {
	activeRoot?.unmount();
	activeRoot = null;
	activeHost?.remove();
	activeHost = null;
	resetAppGlobals();
	setAppSend(null);
	document.documentElement.style.removeProperty("--vv-height");
	document.documentElement.style.removeProperty("--quick-row-h");
	localStorage.clear();
	await flushLayout();
});

describe("QuestionDialog 移动端与桌面端布局回归", () => {
	it("390×760 手机正常屏：底栏按钮完整可见、无双层嵌套滚动、可滚到补充回答且切题复位", async () => {
		await page.viewport(390, 760);
		document.documentElement.style.setProperty("--vv-height", "760px");
		setAppGlobals({ ready: true, status: "open", engine: "pi", cwd: "/tmp/demo" });
		setAppSend(() => true);

		mount(<Harness questions={[makeLongQuestion()]} />);
		await vi.waitFor(() => {
			expect(document.querySelector<HTMLElement>(".dialog-inline")).not.toBeNull();
		});
		await flushLayout();
		await flushLayout();

		const queue = document.querySelector<HTMLElement>(".question-queue")!;
		const queueDialog = document.querySelector<HTMLElement>(".question-queue-dialog")!;
		const dialogInline = document.querySelector<HTMLElement>(".dialog-inline")!;
		const head = document.querySelector<HTMLElement>(".dialog-head")!;
		const scrollBody = document.querySelector<HTMLElement>(".dialog-scroll-body")!;
		const footer = document.querySelector<HTMLElement>(".dialog-footer")!;
		const submitBtn = document.querySelector<HTMLButtonElement>(".dialog-submit")!;
		const cancelBtn = document.querySelector<HTMLButtonElement>(".dialog-dismiss-inline")!;
		const customInput = document.querySelector<HTMLInputElement>(".question-custom")!;
		const planBoard = document.querySelector<HTMLElement>("[data-testid='plan-board']")!;
		const inputbar = document.querySelector<HTMLElement>(".inputbar")!;

		const queueRect = queue.getBoundingClientRect();
		const queueDialogRect = queueDialog.getBoundingClientRect();
		const inlineRect = dialogInline.getBoundingClientRect();
		const headRect = head.getBoundingClientRect();
		const scrollRect = scrollBody.getBoundingClientRect();
		const footerRect = footer.getBoundingClientRect();
		const submitRect = submitBtn.getBoundingClientRect();
		const cancelRect = cancelBtn.getBoundingClientRect();
		const planRect = planBoard.getBoundingClientRect();
		const inputRect = inputbar.getBoundingClientRect();

		// 1. 无双层嵌套滚动：外层 .question-queue 与 .question-queue-dialog 本身不溢出、不滚动
		expect(queue.scrollHeight).toBeLessThanOrEqual(queue.clientHeight + 1);
		expect(queueDialog.scrollHeight).toBeLessThanOrEqual(queueDialog.clientHeight + 1);

		// 2. .dialog-inline 完整落在 .question-queue-dialog 内，不被下方任务栏切断
		expect(inlineRect.bottom).toBeLessThanOrEqual(queueDialogRect.bottom + 1);
		expect(queueRect.bottom).toBeLessThanOrEqual(planRect.top + 1);
		expect(inputRect.bottom).toBeLessThanOrEqual(761);

		// 3. 正常手机屏给足问卷高度（旧版被压到 ~308px，现应 >= 380px）
		expect(inlineRect.height).toBeGreaterThanOrEqual(380);

		// 4. 头部与底栏固定且全部完整落在 .dialog-inline 内
		expect(headRect.top).toBeGreaterThanOrEqual(inlineRect.top - 1);
		expect(scrollRect.top).toBeGreaterThanOrEqual(headRect.bottom - 1);
		expect(footerRect.top).toBeGreaterThanOrEqual(scrollRect.bottom - 1);
		expect(footerRect.bottom).toBeLessThanOrEqual(inlineRect.bottom + 1);
		expect(submitRect.bottom).toBeLessThanOrEqual(inlineRect.bottom + 1);
		expect(cancelRect.bottom).toBeLessThanOrEqual(inlineRect.bottom + 1);
		expect(submitRect.height).toBeGreaterThanOrEqual(24);

		// 5. 唯一滚动体 .dialog-scroll-body 可滚到底部，完整露出「补充回答」与复选框
		if (scrollBody.scrollHeight > scrollBody.clientHeight) {
			scrollBody.scrollTop = scrollBody.scrollHeight;
			await flushLayout();
			const inputAfterScroll = customInput.getBoundingClientRect();
			const autoSubmitRect = document.querySelector<HTMLElement>(".question-auto-submit")!.getBoundingClientRect();
			expect(inputAfterScroll.bottom).toBeLessThanOrEqual(scrollRect.bottom + 1);
			expect(autoSubmitRect.bottom).toBeLessThanOrEqual(scrollRect.bottom + 1);
			// 滚动后底栏仍在原地完整可见
			expect(submitBtn.getBoundingClientRect().bottom).toBeLessThanOrEqual(inlineRect.bottom + 1);
		}

		// 6. 切到第 2 题时滚动位置应自动复位到顶部，避免顶部题干滚出视野
		scrollBody.scrollTop = 120;
		const firstOption = document.querySelector<HTMLButtonElement>(".question-option")!;
		firstOption.click();
		await flushLayout();
		expect(scrollBody.scrollTop).toBe(0);
		expect(document.querySelector(".question-progress")?.textContent).toContain("2 / 2");
	});

	it("390×460 手机软键盘态（含展开任务看板）：问卷底栏与输入栏均不被裁切或顶出视口", async () => {
		await page.viewport(390, 460);
		document.documentElement.style.setProperty("--vv-height", "460px");
		setAppGlobals({ ready: true, status: "open", engine: "pi", cwd: "/tmp/demo" });
		setAppSend(() => true);

		mount(<Harness questions={[makeLongQuestion()]} showExpandedPlan />);
		await flushLayout();
		await flushLayout();

		const queueDialog = document.querySelector<HTMLElement>(".question-queue-dialog")!;
		const dialogInline = document.querySelector<HTMLElement>(".dialog-inline")!;
		const footer = document.querySelector<HTMLElement>(".dialog-footer")!;
		const submitBtn = document.querySelector<HTMLButtonElement>(".dialog-submit")!;
		const inputbar = document.querySelector<HTMLElement>(".inputbar")!;

		const queueDialogRect = queueDialog.getBoundingClientRect();
		const inlineRect = dialogInline.getBoundingClientRect();
		const footerRect = footer.getBoundingClientRect();
		const submitRect = submitBtn.getBoundingClientRect();
		const inputRect = inputbar.getBoundingClientRect();

		expect(inputRect.bottom).toBeLessThanOrEqual(461);
		expect(queueDialog.scrollHeight).toBeLessThanOrEqual(queueDialog.clientHeight + 1);
		expect(inlineRect.bottom).toBeLessThanOrEqual(queueDialogRect.bottom + 1);
		expect(footerRect.bottom).toBeLessThanOrEqual(inlineRect.bottom + 1);
		expect(submitRect.bottom).toBeLessThanOrEqual(inlineRect.bottom + 1);
	});

	it("390×760 多问卷排队态：排队列表与当前问卷不互遮，底栏完整可见", async () => {
		await page.viewport(390, 760);
		document.documentElement.style.setProperty("--vv-height", "760px");
		setAppGlobals({ ready: true, status: "open", engine: "pi", cwd: "/tmp/demo" });
		setAppSend(() => true);

		mount(<Harness questions={[makeLongQuestion("q-1", "当前会话"), makeLongQuestion("q-2", "另一个会话")]} />);
		await flushLayout();
		await flushLayout();

		const list = document.querySelector<HTMLElement>(".question-queue-list")!;
		const queueDialog = document.querySelector<HTMLElement>(".question-queue-dialog")!;
		const dialogInline = document.querySelector<HTMLElement>(".dialog-inline")!;
		const footer = document.querySelector<HTMLElement>(".dialog-footer")!;

		expect(list).not.toBeNull();
		const listRect = list.getBoundingClientRect();
		const inlineRect = dialogInline.getBoundingClientRect();
		const footerRect = footer.getBoundingClientRect();

		expect(listRect.bottom).toBeLessThanOrEqual(inlineRect.top + 1);
		expect(queueDialog.scrollHeight).toBeLessThanOrEqual(queueDialog.clientHeight + 1);
		expect(inlineRect.bottom).toBeLessThanOrEqual(queueDialog.getBoundingClientRect().bottom + 1);
		expect(footerRect.bottom).toBeLessThanOrEqual(inlineRect.bottom + 1);
	});

	it("1280×900 桌面视口：长问卷完整展开至接近 520px 上限且底栏固定", async () => {
		await page.viewport(1280, 900);
		document.documentElement.style.setProperty("--vv-height", "900px");
		setAppGlobals({ ready: true, status: "open", engine: "pi", cwd: "/tmp/demo" });
		setAppSend(() => true);

		const extraLong = makeLongQuestion("q-desk");
		extraLong.questions[0].options = Array.from({ length: 8 }, (_, i) => ({
			label: `选项 ${i + 1}：完整方案描述，包含多段参数说明与注意事项，用于拉高内容触发滚动`,
			description: `详细说明 ${i + 1}`,
		}));

		mount(<Harness questions={[extraLong]} />);
		await flushLayout();
		await flushLayout();

		const queueDialog = document.querySelector<HTMLElement>(".question-queue-dialog")!;
		const dialogInline = document.querySelector<HTMLElement>(".dialog-inline")!;
		const scrollBody = document.querySelector<HTMLElement>(".dialog-scroll-body")!;
		const footer = document.querySelector<HTMLElement>(".dialog-footer")!;

		const inlineRect = dialogInline.getBoundingClientRect();
		expect(inlineRect.height).toBeGreaterThanOrEqual(450);
		expect(inlineRect.bottom).toBeLessThanOrEqual(queueDialog.getBoundingClientRect().bottom + 1);
		expect(footer.getBoundingClientRect().bottom).toBeLessThanOrEqual(inlineRect.bottom + 1);
		expect(scrollBody.scrollHeight).toBeGreaterThanOrEqual(scrollBody.clientHeight);
	});
});
