import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UniversalSession } from "../../server/universal/universal-session.js";
import { UniversalSessionStore } from "../../server/universal/session-store.js";
import { ClientStateStore } from "../../server/client-state.js";
import type { AgentEventSink, BaseAgentDriver } from "../../server/universal/driver-base.js";
import type { ServerMessage } from "../../server/protocol.js";

function createScriptedDriver(sendImpl: (prompt: string, sink: AgentEventSink) => Promise<void>): BaseAgentDriver {
	let driverCwd = process.cwd();
	return {
		id: "agy-acp",
		name: "Antigravity ACP",
		setCwd: (next: string) => {
			driverCwd = next;
		},
		getCwd: () => driverCwd,
		setModel: async () => {},
		listModels: async () => [],
		createSession: async () => "sess-1",
		resumeSession: async () => {},
		getSupportedThinkingLevels: () => ["off", "low", "medium", "high"],
		setThinkingLevel: () => {},
		sendPrompt: async (prompt: string, _attachments: unknown, sink: AgentEventSink) => sendImpl(prompt, sink),
		abort: async () => {},
		dispose: () => {},
	} as unknown as BaseAgentDriver;
}

describe("UniversalSession PlanBoard 生命周期与自动清理", () => {
	let testAgentDir: string;
	let testDataDir: string;
	let store: UniversalSessionStore;
	let stateStore: ClientStateStore;

	beforeEach(() => {
		testAgentDir = mkdtempSync(join(tmpdir(), "pi-plan-board-agent-"));
		testDataDir = mkdtempSync(join(tmpdir(), "pi-plan-board-data-"));
		store = new UniversalSessionStore(testDataDir);
		stateStore = new ClientStateStore(join(testDataDir, "client-state.json"));
	});

	afterEach(() => {
		vi.useRealTimers();
		try {
			rmSync(testAgentDir, { recursive: true, force: true });
			rmSync(testDataDir, { recursive: true, force: true });
		} catch {}
	});

	it("手动将最后一步标为 done 后清空 activeStepId，1.5s 自动关闭并同步给 peer", () => {
		vi.useFakeTimers();
		const emitted: ServerMessage[] = [];
		const peerBroadcasts: Array<{ cwd: string; convId: string; msg: ServerMessage }> = [];
		const driver = createScriptedDriver(async () => {});

		const session = new UniversalSession({
			clientId: "c1",
			cwd: process.cwd(),
			agentDir: testAgentDir,
			engine: "agy",
			stateStore,
			store,
			driver,
			send: (msg) => emitted.push(msg),
			broadcastPeerDelta: (cwd, convId, msg) => peerBroadcasts.push({ cwd, convId, msg }),
		});

		try {
			session.goals.updatePlan?.(
				[
					{ id: "step-1", title: "步骤一", status: "done" },
					{ id: "step-2", title: "步骤二", status: "in_progress" },
				],
				"step-2",
			);

			emitted.length = 0;
			peerBroadcasts.length = 0;

			// 模拟前端点击状态徽章，将 step-2 从 in_progress 切到 done
			session.goals.updatePlanStep?.("step-2", { status: "done" });

			const updatedMsg = emitted.find((m) => m.type === "plan_updated");
			expect(updatedMsg).toBeDefined();
			if (updatedMsg && updatedMsg.type === "plan_updated") {
				expect(updatedMsg.plan?.activeStepId).toBeNull();
				expect(updatedMsg.plan?.steps.every((s) => s.status === "done")).toBe(true);
			}
			expect(peerBroadcasts.some((b) => b.msg.type === "plan_updated" && b.msg.plan?.activeStepId === null)).toBe(true);

			// 1.5s 后自动清空并广播 plan: null
			vi.advanceTimersByTime(1600);
			const clearedLocal = emitted.filter((m) => m.type === "plan_updated" && m.plan === null);
			const clearedPeer = peerBroadcasts.filter((b) => b.msg.type === "plan_updated" && b.msg.plan === null);
			expect(clearedLocal.length).toBeGreaterThanOrEqual(1);
			expect(clearedPeer.length).toBeGreaterThanOrEqual(1);
		} finally {
			session.dispose();
		}
	});

	it("updatePlan([]) 立即清空看板并取消旧的自动清理定时器", () => {
		const emitted: ServerMessage[] = [];
		const peerBroadcasts: Array<{ cwd: string; convId: string; msg: ServerMessage }> = [];
		const driver = createScriptedDriver(async () => {});

		const session = new UniversalSession({
			clientId: "c1",
			cwd: process.cwd(),
			agentDir: testAgentDir,
			engine: "agy",
			stateStore,
			store,
			driver,
			send: (msg) => emitted.push(msg),
			broadcastPeerDelta: (cwd, convId, msg) => peerBroadcasts.push({ cwd, convId, msg }),
		});

		try {
			session.goals.updatePlan?.([{ id: "step-1", title: "步骤一", status: "in_progress" }], "step-1");
			emitted.length = 0;
			peerBroadcasts.length = 0;

			// 模拟非计划模式点击关闭按钮
			session.goals.updatePlan?.([]);
			expect(emitted.some((m) => m.type === "plan_updated" && m.plan === null)).toBe(true);
			expect(peerBroadcasts.some((b) => b.msg.type === "plan_updated" && b.msg.plan === null)).toBe(true);
		} finally {
			session.dispose();
		}
	});

	it("模型漏发全 done 的 update_steps 时，跨轮未更新且无运行中后台任务会在新回合结束时自动关闭", async () => {
		const emitted: ServerMessage[] = [];
		let turnIndex = 0;
		const driver = createScriptedDriver(async (_prompt, sink) => {
			turnIndex++;
			if (turnIndex === 1) {
				sink.onToolStart?.("call-1", "update_steps", {
					steps: [
						{ title: "步骤一", status: "done" },
						{ title: "步骤二", status: "in_progress" },
					],
				});
				sink.onToolEnd?.("call-1", { output: "OK" });
				sink.onTextDelta?.("第一轮结束，尚未标完第二步");
			} else {
				sink.onTextDelta?.("第二轮直接回答新问题，未再调用 update_steps");
			}
			sink.onTurnComplete?.({ sessionId: "sess-1" });
		});

		const session = new UniversalSession({
			clientId: "c1",
			cwd: process.cwd(),
			agentDir: testAgentDir,
			engine: "agy",
			stateStore,
			store,
			driver,
			send: (msg) => emitted.push(msg),
		});

		try {
			await session.prompt("第一轮");
			// 第 1 轮调用过 update_steps 且未全部 done，应保留看板
			const afterTurn1 = emitted.filter((m) => m.type === "plan_updated");
			expect(afterTurn1.length).toBe(1);
			expect(afterTurn1[0].type === "plan_updated" && afterTurn1[0].plan?.steps.length).toBe(2);

			emitted.length = 0;
			await session.prompt("第二轮");
			// 第 2 轮未碰 update_steps 且无运行中后台任务，回合结束应自动清空看板
			expect(emitted.some((m) => m.type === "plan_updated" && m.plan === null)).toBe(true);
		} finally {
			session.dispose();
		}
	});
});
