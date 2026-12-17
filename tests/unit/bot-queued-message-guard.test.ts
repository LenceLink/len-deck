import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * 握手前入队的消息在 hello 之后重放时 clientId 才确定：dispatch 必须补做 Bot 能力校验，
 * 被拒/抛错时关闭连接（1008），不能绕过 ws.on("message") 的握手前检查。
 */
describe("WS 握手前排队消息的 Bot 能力校验", () => {
	it("dispatch 在 clientId 确定后对未校验消息调用 botExecutionMessageAllowed 并 1008 关闭", () => {
		const source = readFileSync(new URL("../../server/boot/ws-hello-dispatch.ts", import.meta.url), "utf8");
		const start = source.indexOf("const dispatch = (msg: ClientMessage");
		const end = source.indexOf("const dispatchToSession", start);
		expect(start).toBeGreaterThan(-1);
		expect(end).toBeGreaterThan(start);
		const body = source.slice(start, end);
		expect(body).toMatch(/botExecutionMessageAllowed\(clientId,\s*msg\.type,\s*msg\)/);
		expect(body).toContain('ws.close(1008, "Bot control command denied")');
		expect(body).toContain('ws.close(1008, "Invalid Bot execution capability")');
		expect(body).toMatch(/botCheckedMessages\.has\(msg\)/);
	});
});
