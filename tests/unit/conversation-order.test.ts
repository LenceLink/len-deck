import { afterEach, describe, expect, it, vi } from "vitest";
import {
	compareConversationOrderKeys,
	ConversationOrder,
	conversationOrder,
	conversationOrderScope,
	recordUserPrompt,
} from "../../web/src/conversation-order";

const scope = conversationOrderScope("pi", "/project");
const ids = <T extends { id: string }>(items: T[]) => items.map((item) => item.id);
const identity = <T>(item: T) => item;

afterEach(() => {
	conversationOrder.clear();
	vi.restoreAllMocks();
});

describe("page conversation order", () => {
	it("freezes timestamps and tie order across background snapshots, then reloads current timestamps on a new page", () => {
		const order = new ConversationOrder();
		const initial = [
			{ id: "newer", modified: 200 },
			{ id: "older", modified: 100 },
			{ id: "tie", modified: 100 },
		];
		expect(ids(order.sort(scope, initial, identity))).toEqual(["newer", "older", "tie"]);
		const updated = [{ ...initial[2], modified: 900 }, { ...initial[1], modified: 500 }, initial[0]];
		expect(ids(order.sort(scope, updated, identity))).toEqual(["newer", "older", "tie"]);
		expect(ids(new ConversationOrder().sort(scope, updated, identity))).toEqual(["tie", "older", "newer"]);
	});

	it("only explicit user prompts record promoted state without overriding modified order while PROMOTED_SORT_ENABLED is false", () => {
		const order = new ConversationOrder();
		const items = [
			{ id: "latest", modified: 300 },
			{ id: "middle", modified: 200 },
			{ id: "oldest", modified: 100 },
		];
		order.sort(scope, items, identity);
		order.promote(scope, items[2]);
		expect(order.rank(scope, items[2]).promoted).toBeGreaterThan(0);
		expect(ids(order.sort(scope, items, identity))).toEqual(["latest", "middle", "oldest"]);
		order.promote(scope, items[1]);
		expect(order.rank(scope, items[1]).promoted).toBeGreaterThan(order.rank(scope, items[2]).promoted);
		expect(ids(order.sort(scope, items, identity))).toEqual(["latest", "middle", "oldest"]);
	});

	it("keeps the same position when history becomes active, a session is reopened, or ownership changes", () => {
		const order = new ConversationOrder();
		const recent = { id: "recent", modified: 200 };
		const history = { path: "E:/project/older.jsonl", sessionId: "older-session", modified: 100 };
		order.sort(scope, [recent, history], identity);
		const active = {
			id: "new-owner-id",
			sessionFile: "e:\\PROJECT\\older.jsonl",
			sessionId: "older-session",
			modified: 999,
		};
		expect(ids(order.sort(scope, [active, recent], identity))).toEqual(["recent", "new-owner-id"]);
		order.promote(scope, active);
		expect(order.rank(scope, history).promoted).toBeGreaterThan(0);
		expect(order.sort(scope, [recent, history], identity)).toEqual([recent, history]);
	});

	it("does not merge different sessions when a server restart reuses a runtime conversation ID", () => {
		const order = new ConversationOrder();
		const previous = { id: "c1", sessionId: "previous-session", sessionFile: "/project/previous.jsonl", modified: 100 };
		const recent = { id: "c2", sessionId: "recent-session", modified: 200 };
		order.sort(scope, [recent, previous], identity);
		const previousKey = order.key(scope, previous);
		const replacement = {
			id: "c1",
			sessionId: "replacement-session",
			sessionFile: "/project/replacement.jsonl",
			modified: 9000,
		};
		const history = { sessionId: previous.sessionId, path: previous.sessionFile, modified: 8000 };
		const current = [replacement, recent, history];
		const sessions = () => order.sort(scope, current, identity).map((entry) => entry.sessionId);
		expect(sessions()).toEqual(["recent-session", "previous-session", "replacement-session"]);
		expect(order.key(scope, replacement)).not.toBe(previousKey);
		order.promote(scope, replacement);
		expect(order.rank(scope, replacement).promoted).toBeGreaterThan(0);
		expect(order.rank(scope, previous).promoted).toBe(0);
		expect(sessions()).toEqual(["recent-session", "previous-session", "replacement-session"]);
	});

	it("does not lose a first-message promotion when a new conversation gains its session identity", () => {
		const order = new ConversationOrder();
		const recent = { id: "recent", modified: 200 };
		const pending = { id: "pending", modified: 50 };
		order.sort(scope, [recent, pending], identity);
		order.promote(scope, pending);
		const history = { path: "/project/new.jsonl", sessionId: "new-session", modified: 10 };
		order.sort(scope, [history], identity);
		const saved = { ...pending, sessionFile: history.path, sessionId: history.sessionId };
		order.sort(scope, [saved], identity);
		expect(order.rank(scope, history).promoted).toBeGreaterThan(0);
		expect(order.sort(scope, [recent, history], identity)).toEqual([recent, history]);
	});

	it("a new subagent never promotes its parent; directly messaging a nested subagent records promoted on the complete tree", () => {
		const order = new ConversationOrder();
		const recent = { id: "recent", modified: 200 };
		const parent = { id: "parent", modified: 100 };
		order.sort(scope, [recent, parent], identity);
		const child = { id: "child", parentId: "parent", modified: 400 };
		const grandchild = { id: "grandchild", parentId: "child", modified: 500 };
		order.sort(scope, [grandchild, child, parent, recent], identity);
		expect(ids(order.sort(scope, [parent, recent], identity))).toEqual(["recent", "parent"]);
		order.promote(scope, grandchild);
		expect(order.rank(scope, parent).promoted).toBeGreaterThan(0);
		expect(ids(order.sort(scope, [parent, recent], identity))).toEqual(["recent", "parent"]);
	});

	it("isolates engines and projects while accepting equivalent Windows paths", () => {
		const order = new ConversationOrder();
		const items = [
			{ id: "recent", modified: 200 },
			{ id: "old", modified: 100 },
		];
		const windowsScope = conversationOrderScope("pi", "E:\\Project\\");
		order.sort(windowsScope, items, identity);
		order.promote(windowsScope, items[1]);
		expect(order.rank(conversationOrderScope("pi", "e:/project"), items[1]).promoted).toBeGreaterThan(0);
		expect(ids(order.sort(conversationOrderScope("pi", "e:/project"), items, identity))).toEqual(["recent", "old"]);
		for (const other of [conversationOrderScope("dsh", "e:/project"), conversationOrderScope("pi", "/elsewhere")]) {
			expect(order.rank(other, items[1]).promoted).toBe(0);
			expect(ids(order.sort(other, items, identity))).toEqual(["recent", "old"]);
		}
	});

	it("records a direct child prompt in the root project even when the child runs in a worktree", () => {
		const recent = { id: "recent", cwd: "/project", modified: 200 };
		const parent = { id: "parent", cwd: "/project", modified: 100 };
		const child = { id: "child", parentId: "parent", cwd: "/worktree", modified: 300 };
		conversationOrder.sort(scope, [recent, parent, child], identity);
		recordUserPrompt({ engine: "pi", cwd: "/worktree", conversationId: "child" }, [child, parent, recent]);
		// recordUserPrompt 生产路径按 “all” 引擎作用域归集（root 项目路径决定归属），断言需用同一作用域
		const rootScope = conversationOrderScope("all", "/project");
		expect(conversationOrder.rank(rootScope, parent).promoted).toBeGreaterThan(0);
		expect(ids(conversationOrder.sort(rootScope, [recent, parent], identity))).toEqual(["recent", "parent"]);
	});

	it("appends a newly discovered conversation and records promoted on its first message", () => {
		const order = new ConversationOrder();
		const existing = { id: "existing", modified: 100 };
		order.sort(scope, [existing], identity);
		const newConversation = { id: "new", modified: 900 };
		expect(ids(order.sort(scope, [newConversation, existing], identity))).toEqual(["existing", "new"]);
		order.promote(scope, newConversation);
		expect(order.rank(scope, newConversation).promoted).toBeGreaterThan(0);
		expect(ids(order.sort(scope, [existing, newConversation], identity))).toEqual(["existing", "new"]);
	});

	it("uses the first live session response to replace cached timestamps during page initialization", () => {
		const order = new ConversationOrder();
		const cached = [
			{ id: "a", modified: 200 },
			{ id: "b", modified: 100 },
		];
		order.observe(scope, cached, false);
		expect(ids(order.sort(scope, cached, identity, false))).toEqual(["a", "b"]);
		const live = [
			{ id: "b", modified: 500 },
			{ id: "a", modified: 200 },
		];
		order.observe(scope, live);
		expect(ids(order.sort(scope, live, identity, false))).toEqual(["b", "a"]);
		expect(ids(order.sort(scope, [{ id: "a", modified: 900 }, live[0]], identity))).toEqual(["b", "a"]);
	});

	it("does not replay an old CLI submission after a newer conversation has been messaged", () => {
		const order = new ConversationOrder();
		const cli = { id: "cli", sessionId: "cli-session", modified: 100 };
		const chat = { id: "chat", modified: 200 };
		order.sort(scope, [cli, chat], identity);
		order.promote(scope, cli, "official-submit-1");
		order.promote(scope, chat);
		const version = order.getSnapshot();
		order.promote(scope, cli, "official-submit-1");
		expect(order.getSnapshot()).toBe(version);
		expect(ids(order.sort(scope, [cli, chat], identity))).toEqual(["chat", "cli"]);
	});

	it("notifies page subscribers after a user prompt", () => {
		const order = new ConversationOrder();
		const listener = vi.fn();
		const unsubscribe = order.subscribe(listener);
		order.sort(scope, [{ id: "a", modified: 100 }], identity);
		expect(listener).not.toHaveBeenCalled();
		order.promote(scope, { id: "a" });
		expect(listener).toHaveBeenCalledOnce();
		expect(order.getSnapshot()).toBe(1);
		unsubscribe();
		order.promote(scope, { id: "a" });
		expect(listener).toHaveBeenCalledOnce();
	});

	it("places newly discovered active external conversations (preferTop) at the top while promoted sorting is disabled", () => {
		const order = new ConversationOrder();
		const active = { id: "active", modified: 300 };
		const hist1 = { id: "hist1", modified: 200 };
		const hist2 = { id: "hist2", modified: 100 };
		order.sort(scope, [active, hist1, hist2], identity);
		order.promote(scope, active);
		const delegate = { id: "elsewhere:pi-delegate-1:c1", preferTop: true };
		expect(ids(order.sort(scope, [active, hist1, hist2, delegate], identity))).toEqual([
			"elsewhere:pi-delegate-1:c1",
			"active",
			"hist1",
			"hist2",
		]);
	});

	it("places newly discovered offline disk sessions by their modified timestamp instead of sinking to the bottom", () => {
		const order = new ConversationOrder();
		const hist1 = { path: "/project/hist1.jsonl", sessionId: "h1", modified: 200 };
		const hist2 = { path: "/project/hist2.jsonl", sessionId: "h2", modified: 100 };
		order.sort(scope, [hist1, hist2], identity);
		const cliSession = { path: "/project/cli.jsonl", sessionId: "cli", modified: 500 };
		expect(order.sort(scope, [cliSession, hist1, hist2], identity).map((s) => s.sessionId)).toEqual([
			"cli",
			"h1",
			"h2",
		]);
	});

	it("refreshScope allows re-reading disk modified timestamps strictly by modified while promoted sorting is disabled", () => {
		const order = new ConversationOrder();
		const hist1 = { path: "/project/hist1.jsonl", sessionId: "h1", modified: 200 };
		const hist2 = { path: "/project/hist2.jsonl", sessionId: "h2", modified: 100 };
		order.sort(scope, [hist1, hist2], identity);
		order.promote(scope, hist1);
		// 外部 CLI 续写了 hist2 使其时间戳更新，关闭 promoted 排序后刷新作用域应严格按 modified 倒序
		const hist3 = { path: "/project/hist3.jsonl", sessionId: "h3", modified: 150 };
		order.sort(scope, [hist1, hist3, hist2], identity);
		expect(order.sort(scope, [hist1, hist3, hist2], identity).map((s) => s.sessionId)).toEqual(["h1", "h3", "h2"]);
		order.refreshScope(scope);
		const updatedHist2 = { ...hist2, modified: 900 };
		expect(order.sort(scope, [hist1, hist3, updatedHist2], identity).map((s) => s.sessionId)).toEqual([
			"h2",
			"h1",
			"h3",
		]);
	});

	it("unified display comparator ranks running > modified > key while promoted sorting is disabled", () => {
		const key = (overrides: Record<string, unknown>) => ({
			promoted: 0,
			key: 0,
			running: false,
			preferTop: false,
			createdAt: 0,
			modified: 0,
			...overrides,
		});
		const items = [
			key({ key: 5, modified: 100 }),
			key({ key: 4, modified: 900, preferTop: true }),
			key({ key: 3, modified: 50, running: true, createdAt: 100 }),
			key({ key: 2, modified: 10, running: true, createdAt: 500 }),
			key({ key: 1, modified: 1, promoted: 2 }),
			key({ key: 0, modified: 999, promoted: 1 }),
			key({ key: 6, modified: 5, running: true, createdAt: 50, promoted: 1 }),
			key({ key: 7, modified: 1, running: true, createdAt: 10, promoted: 2 }),
		];
		// promoted 已关闭：运行中按 createdAt 倒序，非运行中严格按 modified 倒序（preferTop 不再压过较新的 modified）
		expect([...items].sort(compareConversationOrderKeys).map((item) => item.key)).toEqual([2, 3, 6, 7, 0, 4, 5, 1]);
		expect(
			compareConversationOrderKeys(
				key({ key: 9, running: true, modified: 1 }),
				key({ key: 8, promoted: 99, modified: 999 }),
			),
		).toBeLessThan(0);
	});
});
