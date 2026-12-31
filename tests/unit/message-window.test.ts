import { describe, expect, it } from "vitest";
import {
	computeWindowStart,
	DEFAULT_HISTORY_CHARS,
	DEFAULT_HISTORY_WINDOW,
	estimateMessageChars,
	MAX_CACHED_CONVERSATIONS,
	MessageWindowTap,
	MOBILE_HISTORY_CHARS,
	MOBILE_HISTORY_WINDOW,
	pickWindowStart,
	readMessageWindowConfig,
	resolveClientMessageWindowConfig,
} from "../../server/message-window.js";
import type { ServerMessage, UiMessage, UiState } from "../../server/protocol.js";

function msg(id: string): UiMessage {
	return { id, role: "user", content: [{ type: "text", text: id }] } as UiMessage;
}

function stateWith(convId: string, messages: UiMessage[]): UiState {
	return { conversationId: convId, messages, rev: 1 } as unknown as UiState;
}

function snapshot(convId: string, messages: UiMessage[]): ServerMessage {
	return { type: "snapshot", state: stateWith(convId, messages) } as ServerMessage;
}

function delta(convId: string, baseRev: number, appended: UiMessage[]): ServerMessage {
	return {
		type: "snapshot_delta",
		conversationId: convId,
		rev: baseRev + 1,
		baseRev,
		appended,
		state: stateWith(convId, []),
	} as unknown as ServerMessage;
}

function makeTap(total: number, windowSize = DEFAULT_HISTORY_WINDOW) {
	const out: ServerMessage[] = [];
	const tap = new MessageWindowTap((m) => out.push(m), { windowSize, charBudget: 0, pageSize: 30 });
	const full = Array.from({ length: total }, (_, i) => msg(`m${i}`));
	return { tap, out, full };
}

describe("shared execution owner isolation", () => {
	it("discards cached local IDs when switching between owners", () => {
		const { tap, out, full } = makeTap(6, 2);
		tap.setScope("owner-a");
		tap.accept(snapshot("c1", full));
		expect(tap.loadEarlier({ conversationId: "c1", all: true })).toBe(true);
		tap.setScope("owner-b");
		expect(tap.loadEarlier({ conversationId: "c1", all: true })).toBe(false);
		tap.accept(snapshot("c1", [msg("other-owner")]));
		const last = out.at(-1);
		expect(last?.type === "snapshot" && last.state.messages.map((m) => m.id)).toEqual(["other-owner"]);
		tap.setScope("owner-a");
		expect(tap.loadEarlier({ conversationId: "c1", all: true })).toBe(false);
	});
});

describe("readMessageWindowConfig", () => {
	it("缺省 200 条；off/0/false/no 关闭；非法值回落默认", () => {
		expect(readMessageWindowConfig({} as NodeJS.ProcessEnv).windowSize).toBe(DEFAULT_HISTORY_WINDOW);
		for (const off of ["0", "off", "false", "no"]) {
			expect(readMessageWindowConfig({ PI_WEB_HISTORY_WINDOW: off } as NodeJS.ProcessEnv).windowSize).toBe(0);
		}
		expect(readMessageWindowConfig({ PI_WEB_HISTORY_WINDOW: "abc" } as NodeJS.ProcessEnv).windowSize).toBe(
			DEFAULT_HISTORY_WINDOW,
		);
		expect(readMessageWindowConfig({ PI_WEB_HISTORY_WINDOW: "50" } as NodeJS.ProcessEnv).windowSize).toBe(50);
	});
});

describe("pickWindowStart（条数 + 字符预算取更严者）", () => {
	const messages = Array.from({ length: 10 }, (_, i) => msg(`m${i}`));

	it("无预算时只看条数", () => {
		expect(pickWindowStart(messages, { windowSize: 4, charBudget: 0 })).toBe(6);
	});

	it("字符超预算时往前收窄窗口（巨型 tool 输出场景）", () => {
		const heavy = [...messages.slice(0, 9), msg("x".repeat(1000))];
		expect(pickWindowStart(heavy, { windowSize: 10, charBudget: 500 })).toBe(9);
	});

	it("至少保留最后一条（单条就超预算也不空手）", () => {
		expect(pickWindowStart([msg("y".repeat(9999))], { windowSize: 10, charBudget: 10 })).toBe(0);
	});

	it("预算充裕时不裁", () => {
		expect(pickWindowStart(messages, { windowSize: 10, charBudget: DEFAULT_HISTORY_CHARS })).toBe(0);
	});

	it("窗口化关闭时恒为 0", () => {
		expect(pickWindowStart(messages, { windowSize: 0, charBudget: 100 })).toBe(0);
	});

	it("单条带大图 dataUrl 的消息不会把移动端首屏窗口砍成只剩 1 条", () => {
		const bigImgMsg = {
			id: "img-1",
			role: "user",
			content: [
				{ type: "text", text: "看下截图" },
				{ type: "image", dataUrl: `data:image/jpeg;base64,${"A".repeat(450_000)}` },
			],
		} as unknown as UiMessage;
		const conv = [...messages, bigImgMsg];
		expect(pickWindowStart(conv, { windowSize: 100, charBudget: MOBILE_HISTORY_CHARS })).toBe(0);
	});

	it("estimateMessageChars 只累加文本类字段（含图片 dataUrl）", () => {
		const m = {
			id: "z",
			role: "toolResult",
			content: [
				{ type: "text", text: "abc" },
				{ type: "image", dataUrl: "x".repeat(10) },
			],
		} as unknown as UiMessage;
		expect(estimateMessageChars(m)).toBe(13);
	});

	it("起点落在 toolResult 上时向前微调带入配对的 assistant(toolCall)", () => {
		const conv = [
			msg("u0"),
			{ id: "a1", role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash" }] } as unknown as UiMessage,
			{ id: "tr1", role: "toolResult", content: [{ type: "text", text: "ok1" }] } as unknown as UiMessage,
			{ id: "tr2", role: "toolResult", content: [{ type: "text", text: "ok2" }] } as unknown as UiMessage,
			msg("u1"),
			msg("u2"),
		];
		// total=6, windowSize=3 -> 原起点 3 (tr2)，应回退到 1 (a1)
		expect(pickWindowStart(conv, { windowSize: 3, charBudget: 0 })).toBe(1);
	});

	it("连续超长 toolResult 超过回退上限时保持原起点不无限突破预算", () => {
		const results = Array.from({ length: 12 }, (_, i) => ({
			id: `tr${i}`,
			role: "toolResult",
			content: [{ type: "text", text: "ok" }],
		})) as unknown as UiMessage[];
		const conv = [msg("u0"), ...results, msg("u1")];
		// total=14, windowSize=2 -> 原起点 12 (tr11)，往前 10 条仍是 tr1，不强行回退
		expect(pickWindowStart(conv, { windowSize: 2, charBudget: 0 })).toBe(12);
	});

	it("窗口内全是 toolResult（零可见消息）时突破 10 条上限回退到配对 assistant 防止首屏全白", () => {
		const results = Array.from({ length: 25 }, (_, i) => ({
			id: `tr${i}`,
			role: "toolResult",
			content: [{ type: "text", text: "ok" }],
		})) as unknown as UiMessage[];
		const a1 = {
			id: "a1",
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash" }],
		} as unknown as UiMessage;
		const conv = [msg("u0"), a1, ...results];
		// total=27, windowSize=10 -> 原起点 17..26 全是 toolResult，应回退到索引 1 (a1)
		expect(pickWindowStart(conv, { windowSize: 10, charBudget: 0 })).toBe(1);
	});
});

describe("computeWindowStart", () => {
	it("短对话起点恒为 0", () => {
		expect(computeWindowStart(-1, 20, 300)).toBe(0);
	});

	it("长对话取尾部窗口", () => {
		expect(computeWindowStart(-1, 1000, 300)).toBe(700);
	});

	it("起点单调不增：客户端翻过的页不会被全量快照推回去", () => {
		expect(computeWindowStart(200, 1000, 300)).toBe(200);
	});

	it("消息变少（压缩重写）时以尾部窗口为准", () => {
		expect(computeWindowStart(200, 320, 300)).toBe(20);
	});

	it("windowSize<=0 时等于关闭窗口化", () => {
		expect(computeWindowStart(50, 1000, 0)).toBe(0);
	});
});

describe("MessageWindowTap", () => {
	it("关闭时原样透传（含全量快照）", () => {
		const { tap, out, full } = makeTap(1000, 0);
		tap.accept(snapshot("c1", full));
		expect((out[0] as Extract<ServerMessage, { type: "snapshot" }>).state.messages).toBe(full);
		expect((out[0] as Extract<ServerMessage, { type: "snapshot" }>).state.historyStart).toBeUndefined();
	});

	it("全量快照只下发尾部窗口并回填起点/总数", () => {
		const { tap, out, full } = makeTap(1000, 300);
		tap.accept(snapshot("c1", full));
		const s = out[0] as Extract<ServerMessage, { type: "snapshot" }>;
		expect(s.state.messages).toHaveLength(300);
		expect(s.state.messages[0]).toBe(full[700]);
		expect(s.state.historyStart).toBe(700);
		expect(s.state.historyTotal).toBe(1000);
	});

	it("短对话不做裁剪", () => {
		const { tap, out, full } = makeTap(50);
		tap.accept(snapshot("c1", full));
		const s = out[0] as Extract<ServerMessage, { type: "snapshot" }>;
		expect(s.state.messages).toBe(full);
		expect(s.state.historyStart).toBe(0);
	});

	it("loadEarlier 往前扩一页，回 earlier_messages（连续、不重叠）", () => {
		const { tap, out, full } = makeTap(1000, 300);
		tap.accept(snapshot("c1", full));
		tap.loadEarlier(30);
		const page = out[1] as Extract<ServerMessage, { type: "earlier_messages" }>;
		expect(page.type).toBe("earlier_messages");
		expect(page.messages).toHaveLength(30);
		expect(page.messages[0]).toBe(full[670]);
		expect(page.messages.at(-1)).toBe(full[699]);
		expect(page.historyStart).toBe(670);
		expect(page.historyStart + page.messages.length).toBe(700);
	});

	it("loadEarlier all=true 一路拉到最早；到底后回空页", () => {
		const { tap, out, full } = makeTap(1000, 300);
		tap.accept(snapshot("c1", full));
		tap.loadEarlier(undefined, true);
		const all = out[1] as Extract<ServerMessage, { type: "earlier_messages" }>;
		expect(all.historyStart).toBe(0);
		expect(all.messages).toHaveLength(700);
		tap.loadEarlier(undefined, true);
		const empty = out[2] as Extract<ServerMessage, { type: "earlier_messages" }>;
		expect(empty.messages).toEqual([]);
		expect(empty.historyStart).toBe(0);
	});

	it("翻过的页不会被后续全量快照推回（reconnect/get_state 不丢历史）", () => {
		const { tap, out, full } = makeTap(1000, 300);
		tap.accept(snapshot("c1", full));
		tap.loadEarlier(100);
		const startAfterPage = (out.at(-1) as Extract<ServerMessage, { type: "earlier_messages" }>).historyStart;
		expect(startAfterPage).toBe(600);
		tap.accept({ type: "snapshot", state: stateWith("c1", full) } as ServerMessage);
		const s = out.at(-1) as Extract<ServerMessage, { type: "snapshot" }>;
		expect(s.state.historyStart).toBe(600);
		expect(s.state.messages).toHaveLength(400);
	});

	it("增量：追加消息进缓存并回填计数，不动 rev/baseRev", () => {
		const { tap, out, full } = makeTap(1000, 300);
		tap.accept(snapshot("c1", full));
		tap.accept(delta("c1", 1, [msg("m1000")]));
		const d = out.at(-1) as Extract<ServerMessage, { type: "snapshot_delta" }>;
		expect(d.appended).toHaveLength(1);
		expect(d.baseRev).toBe(1);
		expect(d.state.historyStart).toBe(700);
		expect(d.state.historyTotal).toBe(1001);
	});

	it("没见过基线的增量原样透传（不猜缓存）", () => {
		const { tap, out } = makeTap(10);
		const d = delta("c9", 3, [msg("x")]);
		tap.accept(d);
		expect(out[0]).toBe(d);
	});

	it("非快照消息一律透传", () => {
		const { tap, out } = makeTap(10);
		const notice = { type: "notice", level: "info", text: "hi" } as ServerMessage;
		tap.accept(notice);
		expect(out[0]).toBe(notice);
	});

	it("未命中时返回 false；rehydrate 回水后当场成功服务", () => {
		const { tap, out, full } = makeTap(1000, 300);
		expect(tap.loadEarlier({ conversationId: "c_unknown", count: 30 })).toBe(false);
		expect(out).toHaveLength(0);

		tap.rehydrate("c_unknown", full, 700);
		expect(tap.loadEarlier({ conversationId: "c_unknown", count: 30 })).toBe(true);
		expect(out).toHaveLength(1);
		const page = out[0] as Extract<ServerMessage, { type: "earlier_messages" }>;
		expect(page.type).toBe("earlier_messages");
		expect(page.conversationId).toBe("c_unknown");
		expect(page.historyStart).toBe(670);
		expect(page.messages).toHaveLength(30);
	});

	it("beforeId 优先于下标进行不可变锚定（防止下标漂移）", () => {
		const { tap, out, full } = makeTap(1000, 300);
		tap.accept(snapshot("c1", full));
		const ok = tap.loadEarlier({ conversationId: "c1", count: 20, beforeId: "m700" });
		expect(ok).toBe(true);
		const page = out[1] as Extract<ServerMessage, { type: "earlier_messages" }>;
		expect(page.historyStart).toBe(680);
		expect(page.messages).toHaveLength(20);
		expect(page.messages.at(-1)?.id).toBe("m699");
	});

	it("keeps character-limited snapshots stable, including appended messages and explicit pages", () => {
		const out: ServerMessage[] = [];
		const tap = new MessageWindowTap((m) => out.push(m), { windowSize: 300, charBudget: 15, pageSize: 2 });
		const full = Array.from({ length: 10 }, (_, i) => msg(`message-${i}`));
		const latest = () => (out.at(-1) as Extract<ServerMessage, { type: "snapshot" }>).state;
		tap.accept(snapshot("c1", full));
		expect(latest().historyStart).toBe(9);
		const generation = latest().historyGeneration;
		for (let i = 0; i < 3; i++) {
			tap.accept(snapshot("c1", [...full]));
			expect(latest().historyStart).toBe(9);
		}
		tap.accept(snapshot("c1", [...full, msg("new")]));
		expect(latest().historyStart).toBe(9);
		expect(latest().historyGeneration).toBe(generation);
		tap.loadEarlier({ conversationId: "c1", beforeId: "message-9", before: 9, historyGeneration: generation });
		tap.accept(snapshot("c1", [...full, msg("new")]));
		expect(latest().historyStart).toBe(7);
	});

	it("rotates history generation on same-length rewrites and refuses stale pages", () => {
		const { tap, out, full } = makeTap(10, 3);
		tap.accept(snapshot("c1", full));
		const generation = (out[0] as Extract<ServerMessage, { type: "snapshot" }>).state.historyGeneration;
		full[0] = msg("replacement");
		tap.accept(snapshot("c1", full));
		const next = (out[1] as Extract<ServerMessage, { type: "snapshot" }>).state;
		expect(next.historyGeneration).not.toBe(generation);
		tap.loadEarlier({ conversationId: "c1", historyGeneration: generation, beforeId: "m7", before: 7 });
		expect(out.at(-1)).toMatchObject({ type: "earlier_messages", resyncRequired: true, messages: [] });
	});

	it("compaction resets the window and only pages from the new baseline", () => {
		const { tap, out, full } = makeTap(1000, 3);
		tap.accept(snapshot("c1", full));
		const old = (out[0] as Extract<ServerMessage, { type: "snapshot" }>).state;
		const compacted = Array.from({ length: 20 }, (_, i) => msg(`compacted-${i}`));
		tap.accept(snapshot("c1", compacted));
		const next = (out[1] as Extract<ServerMessage, { type: "snapshot" }>).state;
		expect(next.historyStart).toBe(17);
		expect(next.historyGeneration).not.toBe(old.historyGeneration);
		tap.loadEarlier({
			conversationId: "c1",
			beforeId: old.messages[0].id,
			before: old.historyStart,
			historyGeneration: old.historyGeneration,
		});
		expect(out.at(-1)).toMatchObject({ resyncRequired: true, messages: [] });
		tap.loadEarlier({
			conversationId: "c1",
			count: 2,
			beforeId: next.messages[0].id,
			before: next.historyStart,
			historyGeneration: next.historyGeneration,
		});
		expect(out.at(-1)).toMatchObject({
			historyGeneration: next.historyGeneration,
			before: 17,
			beforeId: "compacted-17",
			historyStart: 15,
			messages: [compacted[15], compacted[16]],
		});
	});

	it("rejects missing and displaced anchors instead of falling back to numeric cursors", () => {
		const { tap, out, full } = makeTap(10, 3);
		tap.accept(snapshot("c1", full));
		for (const opts of [
			{ beforeId: "deleted", before: 7 },
			{ beforeId: "m7", before: 6 },
		]) {
			tap.loadEarlier({ conversationId: "c1", ...opts });
			expect(out.at(-1)).toMatchObject({ resyncRequired: true, messages: [], historyStart: 7 });
		}
	});

	it("rehydrated caches have a new lineage and require a snapshot before paging", () => {
		const { tap, out, full } = makeTap(10, 3);
		tap.accept(snapshot("c1", full));
		const generation = (out[0] as Extract<ServerMessage, { type: "snapshot" }>).state.historyGeneration;
		const restored = new MessageWindowTap((m) => out.push(m), { windowSize: 3, charBudget: 0, pageSize: 2 });
		restored.rehydrate("c1", full, 7);
		restored.loadEarlier({ conversationId: "c1", historyGeneration: generation, beforeId: "m7", before: 7 });
		expect(out.at(-1)).toMatchObject({ resyncRequired: true, messages: [] });
	});

	it("before 下标自描述游标截取", () => {
		const { tap, out, full } = makeTap(1000, 300);
		tap.accept(snapshot("c1", full));
		const ok = tap.loadEarlier({ conversationId: "c1", count: 20, before: 500 });
		expect(ok).toBe(true);
		const page = out[1] as Extract<ServerMessage, { type: "earlier_messages" }>;
		expect(page.historyStart).toBe(480);
		expect(page.messages).toHaveLength(20);
		expect(page.messages[0].id).toBe("m480");
		expect(page.messages.at(-1)?.id).toBe("m499");
	});
});

describe("resolveClientMessageWindowConfig（移动端自适应收窄）", () => {
	it("移动端视口收窄为 200 条 / 900 KB；桌面端保持服务端默认；显式关闭时保持关闭", () => {
		const base = readMessageWindowConfig({} as NodeJS.ProcessEnv);
		expect(resolveClientMessageWindowConfig(base, 390)).toEqual({
			windowSize: MOBILE_HISTORY_WINDOW,
			charBudget: MOBILE_HISTORY_CHARS,
			pageSize: MOBILE_HISTORY_WINDOW,
		});
		expect(resolveClientMessageWindowConfig(base, 1280)).toEqual(base);
		expect(resolveClientMessageWindowConfig(base, undefined)).toEqual(base);

		const off = readMessageWindowConfig({ PI_WEB_HISTORY_WINDOW: "0" } as NodeJS.ProcessEnv);
		expect(resolveClientMessageWindowConfig(off, 390).windowSize).toBe(0);

		const smaller = readMessageWindowConfig({ PI_WEB_HISTORY_WINDOW: "20" } as NodeJS.ProcessEnv);
		expect(resolveClientMessageWindowConfig(smaller, 390).windowSize).toBe(20);
	});

	it("MessageWindowTap.updateConfig 切换移动端配置后立即对后续 snapshot 生效", () => {
		const out: ServerMessage[] = [];
		const tap = new MessageWindowTap((m) => out.push(m), readMessageWindowConfig({} as NodeJS.ProcessEnv));
		tap.updateConfig(resolveClientMessageWindowConfig(readMessageWindowConfig({} as NodeJS.ProcessEnv), 390));
		const full = Array.from({ length: MOBILE_HISTORY_WINDOW + 20 }, (_, i) => msg(`m${i}`));
		tap.accept(snapshot("c1", full));
		const snap = out[0] as Extract<ServerMessage, { type: "snapshot" }>;
		expect(snap.state.messages).toHaveLength(MOBILE_HISTORY_WINDOW);
		expect(snap.state.historyStart).toBe(20);
	});

	it("首屏消息条数桌面与移动端统一为 200 条", () => {
		expect(DEFAULT_HISTORY_WINDOW).toBe(200);
		expect(MOBILE_HISTORY_WINDOW).toBe(200);
	});

	it("snapshot_delta 携带 replaceTail 时正确更新全量缓存并在越过窗口起点时安全降级为全量 snapshot（保留 draft/turnDiffs/engineChrome）", () => {
		const out: ServerMessage[] = [];
		const tap = new MessageWindowTap((m) => out.push(m), { windowSize: 3, charBudget: 0, pageSize: 3 });
		const full = [msg("m0"), msg("m1"), msg("m2"), msg("m3"), msg("m4")];
		const draft = { text: "草稿未发" } as any;
		const turnDiffs = [{ turnId: "t1", files: [] }] as any;
		const engineChrome = { engine: "pi" } as any;
		tap.accept({
			type: "snapshot",
			state: { conversationId: "c1", rev: 1, messages: full, draft, turnDiffs } as any,
			engineChrome,
		});
		const first = out[0] as Extract<ServerMessage, { type: "snapshot" }>;
		expect(first.state.historyStart).toBe(2);
		expect(first.state.historyTotal).toBe(5);

		// 常规截尾替换最后 1 条并追加 1 条：未越过 entry.start=2，保持 snapshot_delta
		tap.accept({
			type: "snapshot_delta",
			conversationId: "c1",
			rev: 2,
			baseRev: 1,
			replaceTail: 1,
			appended: [msg("m4-v2"), msg("m5")],
			state: { conversationId: "c1", rev: 2 } as any,
		});
		const d1 = out[1] as Extract<ServerMessage, { type: "snapshot_delta" }>;
		expect(d1.type).toBe("snapshot_delta");
		expect(d1.replaceTail).toBe(1);
		expect(d1.state.historyStart).toBe(2);
		expect(d1.state.historyTotal).toBe(6);

		// 截尾越过客户端可见窗口起点（当前可见 4 条 m2..m5，replaceTail=5 越过 start=2）：自动降级为全量 snapshot，并补回省略的 draft / turnDiffs / engineChrome
		tap.accept({
			type: "snapshot_delta",
			conversationId: "c1",
			rev: 3,
			baseRev: 2,
			replaceTail: 5,
			appended: [msg("m1-new")],
			state: { conversationId: "c1", rev: 3 } as any,
		});
		const d2 = out[2] as Extract<ServerMessage, { type: "snapshot" }>;
		expect(d2.type).toBe("snapshot");
		expect(d2.state.messages.map((m) => m.id)).toEqual(["m0", "m1-new"]);
		expect(d2.state.historyStart).toBe(0);
		expect(d2.state.historyTotal).toBe(2);
		expect(d2.state.historyGeneration).not.toBe(first.state.historyGeneration);
		expect(d2.state.draft).toEqual(draft);
		expect(d2.state.turnDiffs).toEqual(turnDiffs);
		expect(d2.engineChrome).toEqual(engineChrome);
	});

	it("loadEarlier 遇到重复消息 ID 时按 (before, beforeId) 精确核对，不陷入 resyncRequired 死循环", () => {
		const out: ServerMessage[] = [];
		const tap = new MessageWindowTap((m) => out.push(m), { windowSize: 3, charBudget: 0, pageSize: 2 });
		const full = [msg("m0"), msg("dup-id"), msg("m2"), msg("dup-id"), msg("m4"), msg("m5")];
		tap.accept(snapshot("c1", full));
		const first = out[0] as Extract<ServerMessage, { type: "snapshot" }>;
		expect(first.state.historyStart).toBe(3);
		expect(first.state.messages[0]?.id).toBe("dup-id");

		// full[1] 与 full[3] 同名 "dup-id"，传 before=3, beforeId="dup-id" 应直接命中索引 3 正常翻页
		const handled = tap.loadEarlier({
			conversationId: "c1",
			count: 2,
			before: 3,
			beforeId: "dup-id",
			historyGeneration: first.state.historyGeneration,
		});
		expect(handled).toBe(true);
		const page = out[1] as Extract<ServerMessage, { type: "earlier_messages" }>;
		expect(page.resyncRequired).toBeUndefined();
		expect(page.historyStart).toBe(1);
		expect(page.messages.map((m) => m.id)).toEqual(["dup-id", "m2"]);
	});

	it("超过 MAX_CACHED_CONVERSATIONS(8) 淘汰最旧会话后，loadEarlier 返回 false，rehydrate 后可正常翻页", () => {
		expect(MAX_CACHED_CONVERSATIONS).toBe(8);
		const out: ServerMessage[] = [];
		const tap = new MessageWindowTap((m) => out.push(m), { windowSize: 2, charBudget: 0, pageSize: 2 });
		const fullC0 = [msg("m0"), msg("m1"), msg("m2"), msg("m3"), msg("m4")];
		tap.accept(snapshot("c0", fullC0));
		// 再写入 MAX_CACHED_CONVERSATIONS 个不同会话，将最旧的 c0 挤出 LRU 缓存
		for (let i = 1; i <= MAX_CACHED_CONVERSATIONS; i++) {
			tap.accept(snapshot(`c${i}`, [msg(`x${i}-0`), msg(`x${i}-1`), msg(`x${i}-2`)]));
		}
		// c0 已被淘汰，直接 loadEarlier 返回 false
		expect(tap.loadEarlier({ conversationId: "c0", count: 2, before: 3 })).toBe(false);
		// 回退 rehydrate 后，loadEarlier 恢复正常并准确返回更早页
		out.length = 0;
		tap.rehydrate("c0", fullC0, 3);
		expect(tap.loadEarlier({ conversationId: "c0", count: 2, before: 3 })).toBe(true);
		const page = out[0] as Extract<ServerMessage, { type: "earlier_messages" }>;
		expect(page.type).toBe("earlier_messages");
		expect(page.conversationId).toBe("c0");
		expect(page.historyStart).toBe(1);
		expect(page.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
	});
});
