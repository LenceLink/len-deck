import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fakeClientSession } from "../helpers/fake-session.js";

const ROOT = resolve(import.meta.dirname, "../..");

describe("wave2 · 主题 2D ClientSession peekActive/ensureActive 隔离（C-01）", () => {
	it("C-01: activeId 指向不存在会话时，peekActive() 返回 undefined 且不改写 activeId；ensureActive() 才显式回落", () => {
		const sub = { id: "sub-1", isSubagent: true } as any;
		const main = { id: "main-1", isSubagent: false } as any;
		const session = fakeClientSession({
			activeId: "gone-id",
			convs: new Map([
				["sub-1", sub],
				["main-1", main],
			]),
		}) as any;

		expect(session.peekActive()).toBeUndefined();
		expect(session.activeId).toBe("gone-id");

		// 显式 ensureActive 优先回落到非子代理会话
		expect(session.ensureActive()).toBe(main);
		expect(session.activeId).toBe("main-1");
	});

	it("C-01: 关键事件/finally/比较路径不再直接读 this.conv 触发幽灵切换", () => {
		const src = readFileSync(resolve(ROOT, "server/agent-service.ts"), "utf8");
		expect(src).toContain("private peekActive(): Conversation | undefined");
		expect(src).toContain("private ensureActive(): Conversation");
		expect(src).not.toContain("if (conv === this.conv) this.flushSnapshot();");
		expect(src).not.toContain("if (this.conv === conv) this.flushSnapshot();");
		expect(src).not.toContain("if (conv.id !== this.conv.id) return;");
		expect(src).not.toContain("if (conv.id === this.conv.id) this.flushSnapshot();");
	});
});
