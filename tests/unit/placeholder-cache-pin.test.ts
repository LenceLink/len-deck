import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * 长列表占位高度缓存（mutation pin）。
 *
 * 历史实现是 JS 懒窗口：占位块按实测高度缓存（getPlaceholderHeight + contentFingerprint 指纹）。
 * 该实现已在 `refactor(chat-scroll)` 里整体移除——JS 估算高度与真实高度有差会导致视口突跳，
 * 现在统一交给浏览器原生 CSS `content-visibility: auto` + `contain-intrinsic-size`。
 * 这里守住「不要回退到 JS 占位估算」这条不变量。
 */
const messageList = readFileSync(new URL("../../web/src/components/MessageList.tsx", import.meta.url), "utf8");
const styles = readFileSync(new URL("../../web/src/styles.css", import.meta.url), "utf8");

describe("长列表占位高度交给 CSS content-visibility（mutation pin）", () => {
	it("MessageList 不再用 JS 估算/注入占位高度", () => {
		// 禁止回退到按估算高度渲染的占位块（会把底部越推越远 / 上滑跳动）
		expect(messageList).not.toMatch(/height=\{\s*estimateMessageHeight\(/);
		expect(messageList).not.toMatch(/getPlaceholderHeight\(/);
		expect(messageList).not.toMatch(/contentFingerprint/);
	});

	it("离屏消息的固有尺寸由样式表统一声明，触屏端保持参与布局", () => {
		expect(styles).toMatch(
			/\.msg:not\(\.msg-streaming\):not\(:nth-last-child\(-n \+ 16\)\)\s*\{[^}]*content-visibility:\s*auto;/,
		);
		expect(styles).toMatch(/contain-intrinsic-size:\s*auto 180px;/);
		// 触屏惯性滚动时估算高度差会抖，粗指针下改回始终参与布局
		expect(styles).toMatch(/@media \(pointer: coarse\)\s*\{[^}]*content-visibility:\s*visible;/);
	});
});
