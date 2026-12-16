import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgyAcpDriver, MockAgentDriver, UniversalSession, UniversalSessionStore } from "../../server/universal/index.js";
import type { UniversalConversation } from "../../server/universal/universal-types.js";

describe("ACP session_info_update 异步标题回写", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("AgyAcpDriver 在 activeTurns 为空时仍能拦截 session_info_update 并触发回调，回放抑制期间忽略", () => {
		const driver = new AgyAcpDriver("/tmp");
		const received: Array<{ sid: string; title: string }> = [];
		driver.onSessionTitleUpdate((sid, title) => {
			received.push({ sid, title });
		});

		const internals = driver as unknown as {
			handleAcpMessage: (proc: unknown, msg: Record<string, unknown>) => void;
			suppressReplaySessionIds: Set<string>;
		};
		const proc = { pid: 12345 };

		// 主回合已结束（activeTurns 为空）时到达的异步标题通知
		internals.handleAcpMessage(proc, {
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "sid-async-1",
				update: {
					sessionUpdate: "session_info_update",
					title: "简单问候",
				},
			},
		});
		expect(received).toEqual([{ sid: "sid-async-1", title: "简单问候" }]);

		// session/load 回放抑制期间应跳过
		internals.suppressReplaySessionIds.add("sid-replay-1");
		internals.handleAcpMessage(proc, {
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: "sid-replay-1",
				update: {
					sessionUpdate: "session_info_update",
					title: "不应触发",
				},
			},
		});
		expect(received).toEqual([{ sid: "sid-async-1", title: "简单问候" }]);
	});

	it("UniversalSession 收到引擎推送的标题后更新 uconv-*，但跳过手动重命名、子代理与原生 agy-* 会话", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "len-title-update-"));
		tempDirs.push(dataDir);
		const cwd = "/tmp";
		const store = new UniversalSessionStore(dataDir, "agy-quick");

		let titleListener: ((sid: string, title: string) => void) | undefined;
		const driver = new MockAgentDriver(cwd);
		(driver as unknown as { onSessionTitleUpdate: (fn: (sid: string, title: string) => void) => void }).onSessionTitleUpdate =
			(fn) => {
				titleListener = fn;
			};

		const sent: unknown[] = [];
		const session = new UniversalSession({
			clientId: "c-test",
			cwd,
			dataDir,
			send: (msg) => sent.push(msg),
			store,
			driver,
			driverFactory: () => new MockAgentDriver(cwd),
			engine: "agy-quick",
		});

		const convUconv: UniversalConversation = {
			id: "uconv-1000-abcd",
			title: "你好",
			driverSessionId: "drv-sid-1",
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		};
		const convAgy = {
			id: "agy-drv-sid-2",
			title: "旧标题",
			driverSessionId: "drv-sid-2",
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		};
		const convSubagent = {
			id: "uconv-sub-1",
			title: "子代理任务",
			driverSessionId: "drv-sid-3",
			isSubagent: true,
			createdAt: 1000,
			updatedAt: 1000,
			messages: [],
			isEphemeral: false,
		};

		const internals = session as unknown as {
			conversations: Map<string, typeof convUconv>;
			activeConvId: string;
		};
		internals.conversations.set(convUconv.id, convUconv);
		internals.conversations.set(convAgy.id, convAgy);
		internals.conversations.set(convSubagent.id, convSubagent);
		internals.activeConvId = convUconv.id;

		expect(titleListener).toBeDefined();
		titleListener!("drv-sid-1", "User Says Hello");
		expect(convUconv.title).toBe("User Says Hello");

		// 原生 agy-* 与子代理不被修改
		titleListener!("drv-sid-2", "不应覆盖原生");
		titleListener!("drv-sid-3", "不应覆盖子代理");
		expect(convAgy.title).toBe("旧标题");
		expect(convSubagent.title).toBe("子代理任务");

		// 手动重命名后，后续推送不再覆盖
		await session.renameConversation(convUconv.id, "我的自定义标题");
		expect(convUconv.titleManual).toBe(true);
		titleListener!("drv-sid-1", "再次推送的标题");
		expect(convUconv.title).toBe("我的自定义标题");

		await session.dispose();
	});
});
