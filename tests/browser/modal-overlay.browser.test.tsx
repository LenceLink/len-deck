import { useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../web/src/styles.css";
import { Modal } from "../../web/src/components/Modal";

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

describe("Modal 真浏览器布局与叠栈回归", () => {
	it("弹窗具备真实排版尺寸，且内部滚动容器可真实滚动", async () => {
		mount(
			<Modal open title="滚动测试" onClose={() => {}}>
				<div data-testid="modal-scroll-box" style={{ height: 120, overflowY: "auto", padding: 8 }}>
					<div style={{ height: 480 }}>长内容区域</div>
				</div>
			</Modal>,
		);
		await flushLayout();

		const dialog = document.querySelector<HTMLElement>(".modal");
		expect(dialog).not.toBeNull();
		const rect = dialog!.getBoundingClientRect();
		expect(rect.width).toBeGreaterThan(100);
		expect(rect.height).toBeGreaterThan(100);

		const scrollBox = document.querySelector<HTMLElement>("[data-testid='modal-scroll-box']");
		expect(scrollBox).not.toBeNull();
		expect(scrollBox!.scrollHeight).toBeGreaterThan(scrollBox!.clientHeight);

		scrollBox!.scrollTop = 180;
		expect(scrollBox!.scrollTop).toBeGreaterThan(100);
	});

	it("叠栈弹窗计算样式 z-index 严格递增，且按 Escape 仅关闭顶层", async () => {
		function StackedDemo() {
			const [firstOpen, setFirstOpen] = useState(true);
			const [secondOpen, setSecondOpen] = useState(true);
			return (
				<>
					<Modal
						open={firstOpen}
						backdropClassName="test-backdrop-first"
						title="下层弹窗"
						onClose={() => setFirstOpen(false)}
					>
						<div>第一层</div>
					</Modal>
					<Modal
						open={secondOpen}
						backdropClassName="test-backdrop-second"
						title="顶层弹窗"
						onClose={() => setSecondOpen(false)}
					>
						<div>第二层</div>
					</Modal>
				</>
			);
		}

		mount(<StackedDemo />);

		await vi.waitFor(() => {
			const firstBackdrop = document.querySelector<HTMLElement>(".test-backdrop-first");
			const secondBackdrop = document.querySelector<HTMLElement>(".test-backdrop-second");
			expect(firstBackdrop).not.toBeNull();
			expect(secondBackdrop).not.toBeNull();

			const z1 = Number(getComputedStyle(firstBackdrop!).zIndex);
			const z2 = Number(getComputedStyle(secondBackdrop!).zIndex);
			expect(Number.isFinite(z1)).toBe(true);
			expect(Number.isFinite(z2)).toBe(true);
			expect(z2).toBeGreaterThan(z1);
		});

		// 按 Escape 应仅关闭顶层弹窗，保留下层弹窗（shortcut-stack 监听 document 捕获阶段）
		document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

		await vi.waitFor(() => {
			expect(document.querySelector(".test-backdrop-second")).toBeNull();
			expect(document.querySelector(".test-backdrop-first")).not.toBeNull();
		});
	});
});
