import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");

describe("Stage3-S6 Web 前端缺陷修复守卫", () => {
	it("ws-handlers-session.ts 在重连 ready 后派发 transition_clear 防止切会话过渡态残留丢帧", () => {
		const src = readFileSync(resolve(ROOT, "web/src/chat/ws-handlers-session.ts"), "utf-8");
		expect(src).toContain('dispatch({ type: "transition_clear" })');
	});

	it("MessageList.tsx 虚拟项卸载时释放 elsRef 强引用，且 useMessageListExtras.ts 校验 isConnected", () => {
		const listSrc = readFileSync(resolve(ROOT, "web/src/components/MessageList.tsx"), "utf-8");
		const extrasSrc = readFileSync(resolve(ROOT, "web/src/hooks/useMessageListExtras.ts"), "utf-8");
		expect(listSrc).toContain("elsRef.current.delete(itemLazyId)");
		expect(extrasSrc).toContain("cached.isConnected");
	});

	it("useChatSideEffects.ts 在切会话时立即停止旧会话流式朗读（flushAndClose(false)）", () => {
		const src = readFileSync(resolve(ROOT, "web/src/hooks/useChatSideEffects.ts"), "utf-8");
		expect(src).toMatch(/streamConvIdRef\.current !== conversationId[\s\S]*?flushAndClose\(false\)/);
	});

	it("plugin-loader.ts 统一清理陈旧与失败 bundle 的注册与底栏状态", () => {
		const src = readFileSync(resolve(ROOT, "web/src/plugin-loader.ts"), "utf-8");
		expect(src).toContain("function cleanupPluginRuntime(");
		expect(src).toContain("clearFooterStatusesOf(pluginId)");
	});

	it("Markdown.tsx 对桌面与移动端统一优先解析 /api/ 绝对图片路径", () => {
		const src = readFileSync(resolve(ROOT, "web/src/components/Markdown.tsx"), "utf-8");
		expect(src).toContain('if (rawSrc.startsWith("/api/"))');
		expect(src).not.toContain('isMobileRuntime() && rawSrc.startsWith("/api/")');
	});
});
