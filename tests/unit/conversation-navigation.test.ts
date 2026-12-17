import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { notifySessionSwitch, registerSessionSwitchSink, resetComposerSinks } from "../../web/src/composer-bridge";

/**
 * 从 `use-chat.ts` 切出来的片段仍是 TypeScript（`(s?: string)`、`let x: string | undefined`），
 * 直接丢给 `vm` 会抛 `Unexpected token ':'`。这里用项目已依赖的 esbuild 剥类型，
 * 不再逐个正则打补丁（每新增一个注解就会再坏一次）；包一层函数让片段里的 `return` 也合法。
 */
function toRunnableSnippet(snippet: string): string {
	return transformSync(`function __snippet() {\n${snippet}\n}\n__snippet();\n`, {
		loader: "ts",
		target: "node22",
	}).code;
}

const source = readFileSync(new URL("../../web/src/use-chat.ts", import.meta.url), "utf8");
const begin = source.search(/if\s*\(\s*msg\.type === "new_chat" \|\|/);
const end = source.indexOf('\t\tif (msg.type === "set_cwd" && msg.path)', begin);
const navigation = toRunnableSnippet(source.slice(begin, end));

const transitionBegin = source.indexOf('\t\tif (msg.type === "set_cwd" && msg.path)');
const transitionEnd = source.indexOf("\t\tif (isWsOpen(ws)) {", transitionBegin);
const transitionLogic = toRunnableSnippet(source.slice(transitionBegin, transitionEnd));

afterEach(resetComposerSinks);

describe("conversation navigation from group view", () => {
	it.each([
		{ type: "open_shared_conversation", owner: "bot-client", id: "c1" },
		{ type: "take_over_conversation", owner: "bot-client", id: "c1" },
		{ type: "switch_conversation", id: "c1" },
		{ type: "switch_session", sessionId: "session-1" },
		{ type: "switch_session", path: "/project/session.jsonl" },
		{ type: "new_chat" },
		// 左栏「智能体」点一行 = 打开（或回到）这个 Bot 的私聊：也是一次导航。
		{ type: "open_bot_chat", botId: "bot-1" },
		{ type: "switch_engine", engine: "pi" },
	])("leaves the group when sending $type", (msg) => {
		let activeGroupId: string | null = "group-1";
		const leaveGroup = vi.fn(() => {
			activeGroupId = null;
		});
		registerSessionSwitchSink(leaveGroup);
		runInNewContext(navigation, { msg, curState: null, notifySessionSwitch, dispatch: vi.fn() });
		expect(activeGroupId).toBeNull();
		expect(leaveGroup).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ type: "get_state" },
		{ type: "peek_elsewhere_question", owner: "bot-client", id: "question-1" },
		{ type: "switch_conversation", id: "" },
		{ type: "switch_session" },
		{ type: "open_bot_chat", botId: "" },
	])("keeps the group for $type without a navigation target", (msg) => {
		const leaveGroup = vi.fn();
		registerSessionSwitchSink(leaveGroup);
		runInNewContext(navigation, { msg, curState: null, notifySessionSwitch, dispatch: vi.fn() });
		expect(leaveGroup).not.toHaveBeenCalled();
	});

	it("suppresses transition_start when target session matches currently active session (exact or substring)", () => {
		const dispatch = vi.fn();
		const curState = {
			sessionId: "0191a07a-32d0-7208-b133-cf7870ab850e",
			sessionFile: "E:/pi-web-ui/.sessions/--E--pi-web-ui--/2026-04-18_0191a07a-32d0-7208-b133-cf7870ab850e.jsonl",
			conversationId: "c1",
		};

		runInNewContext(transitionLogic, {
			msg: { type: "switch_session", sessionId: "0191a07a-32d0-7208-b133-cf7870ab850e" },
			curState,
			dispatch,
		});
		expect(dispatch).not.toHaveBeenCalled();

		runInNewContext(transitionLogic, {
			msg: { type: "switch_session", sessionId: "1a07a-32d0-7208-b133-cf7870ab850e" },
			curState,
			dispatch,
		});
		expect(dispatch).not.toHaveBeenCalled();

		runInNewContext(transitionLogic, {
			msg: { type: "switch_session", sessionId: "other-session-uuid" },
			curState,
			dispatch,
		});
		expect(dispatch).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "transition_start",
				kind: "session",
				target: "other-session-uuid",
			}),
		);
	});

	it("starts conversation transition with targetOwner for shared conversation and suppresses same owner+id", () => {
		const dispatch = vi.fn();
		const curState = {
			conversationId: "c1",
			sharedConversation: { owner: "owner-a", conversationId: "c1" },
		};
		// 同一 owner 同一会话：不启动过渡
		runInNewContext(transitionLogic, {
			msg: { type: "open_shared_conversation", owner: "owner-a", id: "c1" },
			curState,
			dispatch,
		});
		expect(dispatch).not.toHaveBeenCalled();

		// 不同 owner 但局部 id 相同：必须启动过渡并带 targetOwner
		runInNewContext(transitionLogic, {
			msg: { type: "open_shared_conversation", owner: "owner-b", id: "c1" },
			curState,
			dispatch,
		});
		expect(dispatch).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "transition_start",
				kind: "conversation",
				target: "c1",
				targetOwner: "owner-b",
				textKey: "transitionSwitchConversation",
			}),
		);

		dispatch.mockClear();
		// 本地会话打开共享会话：启动过渡
		runInNewContext(transitionLogic, {
			msg: { type: "open_shared_conversation", owner: "owner-b", id: "c1" },
			curState: { conversationId: "c1", sharedConversation: null },
			dispatch,
		});
		expect(dispatch).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "transition_start",
				kind: "conversation",
				target: "c1",
				targetOwner: "owner-b",
			}),
		);
	});

	it("starts transition when switching to a different engine and suppresses same-engine switch", () => {
		const dispatch = vi.fn();
		runInNewContext(transitionLogic, {
			msg: { type: "switch_engine", engine: "agy-quick" },
			curState: null,
			currentChat: { engine: "agy-quick" },
			dispatch,
		});
		expect(dispatch).not.toHaveBeenCalled();

		runInNewContext(transitionLogic, {
			msg: { type: "switch_engine", engine: "pi" },
			curState: null,
			currentChat: { engine: "agy-quick" },
			dispatch,
		});
		expect(dispatch).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "transition_start",
				kind: "engine",
				target: "pi",
			}),
		);
	});
});
