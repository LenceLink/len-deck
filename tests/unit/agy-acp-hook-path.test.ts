import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { setAgyMagpieDualRoute } from "../../server/domains/agy-magpie-route.js";
import { flushPendingAgyHookEvents } from "../../server/universal/drivers/agy-acp-hooks.js";

describe("flushPendingAgyHookEvents", () => {
	it("当初始 transcriptPath 不存在时按 sessionId 重解析并捕获 Magpie 目录下的 Hook", () => {
		const fakeHome = mkdtempSync(join(tmpdir(), "agy-hook-retarget-"));
		const prevHome = process.env.HOME;
		process.env.HOME = fakeHome;
		setAgyMagpieDualRoute(true);
		try {
			const sid = "sid-hook-retarget";
			const stalePath = join(
				fakeHome,
				".gemini",
				"antigravity-cli",
				"brain",
				sid,
				".system_generated",
				"logs",
				"transcript.jsonl",
			);
			const realDir = join(fakeHome, ".gemini-magpie", "antigravity-cli", "brain", sid, ".system_generated", "logs");
			mkdirSync(realDir, { recursive: true });
			const realPath = join(realDir, "transcript.jsonl");
			writeFileSync(
				realPath,
				`${JSON.stringify({
					step_index: 15,
					type: "SYSTEM_MESSAGE",
					created_at: "2026-12-24T19:57:19Z",
					content:
						"<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n【进度提醒】测试\n</SYSTEM_MESSAGE>",
				})}\n`,
				"utf8",
			);

			const onHookEvent = vi.fn();
			const turn = {
				sessionId: sid,
				transcriptPath: stalePath,
				transcriptOffset: 0,
				pendingHookCheck: true,
				seenHookSteps: new Set<number>(),
				sink: { onHookEvent } as any,
			};

			const emitted = flushPendingAgyHookEvents(turn);
			expect(emitted).toBe(1);
			expect(turn.transcriptPath).toBe(realPath);
			expect(onHookEvent).toHaveBeenCalledTimes(1);
			expect(onHookEvent).toHaveBeenCalledWith(
				expect.objectContaining({
					callId: "agy-hook-tc-15",
					hookEvent: "PreInvocation",
					message: "【进度提醒】测试",
					phase: "before",
				}),
			);
		} finally {
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			setAgyMagpieDualRoute(false);
			rmSync(fakeHome, { recursive: true, force: true });
		}
	});
});
