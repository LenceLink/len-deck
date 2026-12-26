import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import "../../web/src/styles.css";
import "../../web/src/styles/drawer.css";
import { ChatInput } from "../../web/src/components/ChatInput";
import { LanguageProvider } from "../../web/src/i18n";
import { TemplateProvider } from "../../web/src/components/PromptTemplates";
import { resetAppGlobals, setAppGlobals, setAppSend } from "../../web/src/app-globals";
import type { SlashCommandInfo } from "../../web/src/types";

/** 等待两帧，确保 React 提交与浏览器真实排版完成 */
async function flushLayout(): Promise<void> {
	await new Promise<void>((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});
}

const SLASH_COMMANDS: SlashCommandInfo[] = Array.from({ length: 20 }, (_, i) => ({
	name: `cmd${i + 1}`,
	description: `示例命令 ${i + 1}`,
	source: "builtin",
}));

function Harness() {
	return (
		<LanguageProvider>
			<TemplateProvider currentModelId={null}>
				<div className="app" data-testid="app">
					<div className="layout">
						<main className="main" data-testid="main">
							<div className="messages-wrap" data-testid="messages-wrap">
								<div className="messages" data-testid="messages">
									<div style={{ height: 800 }}>消息内容</div>
								</div>
							</div>
							<div className="plan-board" data-testid="plan-board">
								<div className="plan-board-head">
									<div className="plan-board-head-main">
										<span className="plan-board-title">任务看板</span>
										<span className="plan-board-count">0/12</span>
									</div>
								</div>
								<div
									className="plan-board-steps"
									data-testid="plan-steps"
									style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 8 }}
								>
									{Array.from({ length: 12 }, (_, i) => (
										<div key={i} style={{ minHeight: 36, flexShrink: 0 }}>
											步骤 {i + 1}
										</div>
									))}
								</div>
							</div>
							<section className="question-queue" data-testid="question-queue" aria-label="待回答问题">
								<div className="question-queue-list" data-testid="question-list">
									<div>待回答问题 · 10</div>
									{Array.from({ length: 10 }, (_, i) => (
										<div className="question-queue-item has-heading" key={i} style={{ minHeight: 36 }}>
											<div className="question-queue-head">
												<div className="question-queue-heading">
													<span className="question-queue-heading-title">问题 {i + 1}</span>
												</div>
												<div className="question-queue-actions">
													<button type="button" className="btn">
														打开
													</button>
												</div>
											</div>
											<div className="question-queue-summary">摘要 {i + 1}</div>
										</div>
									))}
								</div>
							</section>
							<ChatInput
								streaming={false}
								hasMessages
								slashCommands={SLASH_COMMANDS}
								modelState={null}
								models={[]}
								modelsLoading={false}
								attachments={[{ path: "/tmp/demo.ts", name: "demo.ts", mode: "reference" }]}
								onRemoveAttachment={() => {}}
								onAddImageFiles={() => {}}
								onAddLocalFiles={() => {}}
								onNotice={() => {}}
								onSent={() => {}}
								onManageModels={() => {}}
								providerKeys={{}}
								quickPhrases={["继续", "总结"]}
								quickPhrasesEnabled
								sessionId="test-session"
								conversationId="test-conv"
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
	try {
		localStorage.removeItem("pi-web-ui:composer-height");
		localStorage.removeItem("pi-web-ui:composer-draft:test-session");
		localStorage.removeItem("pi-web-ui:draft-global");
	} catch {}
	await flushLayout();
});

describe("390×460 软键盘态输入区叠层带真浏览器回归", () => {
	it("叠层带不互相覆盖也不盖住输入栏，输入栏不越界，补全浮层不顶出视口顶部", async () => {
		await page.viewport(390, 460);
		document.documentElement.style.setProperty("--vv-height", "460px");
		// 模拟高输入框态（手动拉高），验证仍受可视视口与叠层带约束
		localStorage.setItem("pi-web-ui:composer-height", "320");
		setAppGlobals({ ready: true, status: "open", engine: "pi", cwd: "/tmp/demo" });
		setAppSend(() => true);

		mount(<Harness />);
		await flushLayout();
		await flushLayout();

		const ta = document.querySelector<HTMLTextAreaElement>(".inputbar textarea");
		expect(ta).not.toBeNull();
		// 输入 "/" 打开斜杠补全浮层
		const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
		expect(valueSetter).toBeDefined();
		valueSetter!.call(ta, "/");
		ta!.dispatchEvent(new Event("input", { bubbles: true }));
		await flushLayout();
		await flushLayout();

		const main = document.querySelector<HTMLElement>("[data-testid='main']")!;
		const messagesWrap = document.querySelector<HTMLElement>("[data-testid='messages-wrap']")!;
		const planBoard = document.querySelector<HTMLElement>("[data-testid='plan-board']")!;
		const planSteps = document.querySelector<HTMLElement>("[data-testid='plan-steps']")!;
		const questionQueue = document.querySelector<HTMLElement>("[data-testid='question-queue']")!;
		const questionList = document.querySelector<HTMLElement>("[data-testid='question-list']")!;
		const inputbar = document.querySelector<HTMLElement>(".inputbar")!;
		const slashMenu = document.querySelector<HTMLElement>(".slash-menu")!;

		expect(slashMenu, "输入 / 后应打开补全浮层").not.toBeNull();

		const viewportH = 460;
		const mainRect = main.getBoundingClientRect();
		const planRect = planBoard.getBoundingClientRect();
		const stepsRect = planSteps.getBoundingClientRect();
		const queueRect = questionQueue.getBoundingClientRect();
		const listRect = questionList.getBoundingClientRect();
		const inputRect = inputbar.getBoundingClientRect();
		const taRect = ta!.getBoundingClientRect();
		const menuRect = slashMenu.getBoundingClientRect();

		// 1. 输入栏底部不超出视口底边，且 .main 不出现整页底部裁切
		expect(inputRect.bottom).toBeLessThanOrEqual(viewportH + 1);
		expect(mainRect.bottom).toBeLessThanOrEqual(viewportH + 1);

		// 2. 任务看板 / 提问队列不溢出父容器，也不盖到输入栏上
		expect(planRect.bottom).toBeLessThanOrEqual(inputRect.top + 1);
		expect(stepsRect.bottom).toBeLessThanOrEqual(planRect.bottom + 1);
		expect(planSteps.scrollHeight).toBeGreaterThan(planSteps.clientHeight);
		expect(questionQueue.scrollHeight).toBeLessThanOrEqual(questionQueue.clientHeight + 1);
		expect(queueRect.bottom).toBeLessThanOrEqual(inputRect.top + 1);
		expect(listRect.bottom).toBeLessThanOrEqual(queueRect.bottom + 1);
		expect(questionList.scrollHeight).toBeGreaterThan(questionList.clientHeight);

		// 3. 仍为消息区保留可读空间
		expect(messagesWrap.getBoundingClientRect().height).toBeGreaterThanOrEqual(16);

		// 4. 高输入框态下 textarea 受剩余可视空间约束
		expect(taRect.height).toBeLessThanOrEqual(140);
		expect(ta!.style.maxHeight).not.toBe("");

		// 5. 补全浮层顶部不被顶出屏幕
		expect(slashMenu.style.maxHeight).not.toBe("");
		expect(menuRect.top).toBeGreaterThanOrEqual(4);
		expect(menuRect.bottom).toBeLessThanOrEqual(inputRect.top + 6);
		expect(slashMenu.scrollHeight).toBeGreaterThan(slashMenu.clientHeight);
	});
});
