import { describe, expect, it } from "vitest";
import { extractAgyWakeupSenderIds, isAgyOneShotTimerText } from "../../server/universal/agy/agy-session-sync.js";

describe("agy 一次性定时器后台任务识别与唤醒提取", () => {
	it("识别实时文本与 JSONL 转义行中的 Timer: 一次性定时器", () => {
		const liveText = [
			"Created At: 2026-12-16T04:15:28+08:00",
			"Tool is running as a background task with task id: dd7ccb3e-74c6-43b7-afd5-dee9b7ea1620/task-130",
			"Task Description: Timer: 2m, Prompt: Check task-113 vitest completion",
		].join("\n");
		expect(isAgyOneShotTimerText(liveText)).toBe(true);

		const jsonlLine =
			'{"step_index":130,"type":"GENERIC","content":"Created At: 2026-12-16T04:15:28+08:00\\nTool is running as a background task with task id: dd7ccb3e-74c6-43b7-afd5-dee9b7ea1620/task-130\\nTask Description: Timer: 2m, Prompt: Check task-113 vitest completion\\nTask logs are available at: file:///tmp/task-130.log"}';
		expect(isAgyOneShotTimerText(jsonlLine)).toBe(true);
	});

	it("不将普通命令或 Cron 周期任务误判为一次性定时器", () => {
		const runCommandLine =
			'{"step_index":18,"type":"GENERIC","content":"Created At: 2026-12-16T04:03:01+08:00\\nTool is running as a background task with task id: dd7ccb3e/task-18\\nTask Description: npx vitest run\\n"}';
		expect(isAgyOneShotTimerText(runCommandLine)).toBe(false);

		const cronLine =
			'{"step_index":20,"type":"GENERIC","content":"Created At: 2026-12-16T04:03:01+08:00\\nTool is running as a background task with task id: dd7ccb3e/task-20\\nTask Description: Cron: */5 * * * *, Prompt: poll status\\n"}';
		expect(isAgyOneShotTimerText(cronLine)).toBe(false);
	});

	it("从 SYSTEM_MESSAGE 唤醒消息中提取 sender=<sid>/task-xxx", () => {
		const wakeupLine =
			'{"step_index":132,"source":"SYSTEM","type":"SYSTEM_MESSAGE","status":"DONE","content":"<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-12-15T20:17:28Z sender=dd7ccb3e-74c6-43b7-afd5-dee9b7ea1620/task-130 priority=MESSAGE_PRIORITY_HIGH content=Check task-113 vitest completion\\n</SYSTEM_MESSAGE>"}';
		expect(extractAgyWakeupSenderIds(wakeupLine)).toEqual(["dd7ccb3e-74c6-43b7-afd5-dee9b7ea1620/task-130"]);
		expect(extractAgyWakeupSenderIds('{"type":"SYSTEM_MESSAGE","content":"no sender here"}')).toEqual([]);
	});
});
