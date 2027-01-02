import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STREAM_CSS = readFileSync(join(ROOT, "web", "src", "styles", "message-stream.css"), "utf8");
const RESPONSIVE_CSS = readFileSync(join(ROOT, "web", "src", "styles", "responsive.css"), "utf8");

function ruleBody(css: string, selector: string): string {
	const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
	const match = css.match(new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`));
	expect(match, `缺少规则：${selector}`).not.toBeNull();
	return match![1] ?? "";
}

describe("通知 toast 顶部居中与弹窗避让", () => {
	it("桌面端 .notices 恢复顶部居中（顶栏下方）", () => {
		const body = ruleBody(STREAM_CSS, ".notices");
		expect(body).toMatch(/top:\s*calc\(58px \+ var\(--safe-top\) \+ var\(--vv-offset-top,\s*0px\)\)/);
		expect(body).toMatch(/left:\s*50%/);
		expect(body).toMatch(/transform:\s*translateX\(-50%\)/);
		expect(body).toMatch(/flex-direction:\s*column;/);
		expect(body).toMatch(/align-items:\s*center/);
		expect(body).not.toMatch(/right:\s*16px/);
		expect(body).not.toMatch(/bottom:\s*calc\(36px/);
	});

	it("弹窗打开时通知避让到底部居中，避免压住居中弹窗顶栏", () => {
		const body = ruleBody(STREAM_CSS, "body:has(.modal-backdrop) .notices");
		expect(body).toMatch(/top:\s*auto/);
		expect(body).toMatch(/bottom:\s*calc\(12px \+ var\(--safe-bottom,\s*0px\)\)/);
		expect(body).toMatch(/flex-direction:\s*column-reverse/);
	});

	it("移动端仍保持顶部并跟随软键盘 visualViewport 偏移", () => {
		expect(RESPONSIVE_CSS).toMatch(
			/\.notices\s*\{[^}]*top:\s*calc\(56px \+ var\(--safe-top\) \+ var\(--vv-offset-top,\s*0px\)\)/s,
		);
		expect(RESPONSIVE_CSS).toMatch(/\.notices\s*\{[^}]*bottom:\s*auto/s);
	});
});
