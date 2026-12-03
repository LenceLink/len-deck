import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { ClientSession } from "../../server/agent-service.js";
import { piSessionCatalog } from "../../server/domains/session-catalog.js";
import { fakeClientSession, protoMethod } from "../helpers/fake-session.js";

const pushSessionsForCwd = protoMethod(ClientSession.prototype, "pushSessionsForCwd") as unknown as (
	cwd: string,
	opts?: { force?: boolean },
) => Promise<void>;

afterEach(() => {
	piSessionCatalog.clear();
});

describe("turn 结束后即时补推会话列表（4.3a 移除 600ms 节流与 30s TTL）", () => {
	it("turn_end 分支直接调用 pushSessionsForCwd(conv.cwd)，不再经过 scheduleSessionsPush 节流", () => {
		const src = readFileSync(new URL("../../server/agent-service.ts", import.meta.url), "utf8");
		const start = src.indexOf('case "turn_end": {');
		expect(start).toBeGreaterThan(-1);
		const block = src.slice(start, src.indexOf("break;", start));
		expect(block).toContain("this.sessionsRequested");
		expect(block).toContain("pushSessionsForCwd(conv.cwd)");
		expect(src).not.toContain("scheduleSessionsPush");
		expect(src).not.toContain("sessionInfosCache");
	});

	it("会话已销毁时不推送", async () => {
		const emit = vi.fn();
		const csDisposed = fakeClientSession({
			cwd: "/tmp/a",
			disposed: true,
			sessionsRequested: true,
			emit,
		});
		await pushSessionsForCwd.call(csDisposed, "/tmp/b");
		expect(emit).not.toHaveBeenCalled();
	});
});
