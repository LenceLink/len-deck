/**
 * SnapshotEmitter（session-core 域单源）行为单测 + 三引擎接入/域隔离架构守卫。
 *
 * 覆盖：
 * 1. 纯判定 helper `isAppendOnlyMessages` 的边界；
 * 2. `SnapshotEmitter.buildFrame` 的增量/全量切换、baseRev、会话切换、mutationSeq、reset；
 * 3. 静态守卫：三引擎均接入且惰性初始化、不再手写 emitted* 字段、DSH baseRev 缺陷与
 *    Universal externalWorking 粘滞缺陷已修复、`snapshot-emitter.ts` 仅依赖协议纯类型。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
	SnapshotEmitter,
	isAppendOnlyMessages,
	stripTurnDiffPatches,
} from "../../server/domains/session-core/index.js";
import { DshClientSession } from "../../server/dsh/dsh-agent-service.js";
import type { EngineChromeSnapshot, ServerMessage, UiMessage, UiState } from "../../server/protocol.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function source(relPath: string): string {
	return readFileSync(resolve(ROOT, relPath), "utf8");
}

/** 剥离注释，避免静态守卫被注释里的示例文本误触发。 */
function stripComments(src: string): string {
	return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

function msg(id: string, role = "user"): UiMessage {
	return { id, role, content: [{ type: "text", text: id }] };
}

function makeChrome(): EngineChromeSnapshot {
	return { goalModeEnabled: true, dshPresets: null, dshPermission: null, claudePermission: null };
}

type LightState = Omit<UiState, "messages" | "rev"> & { rev: number };

/** 构造完整合法的轻量状态；`isStreaming` 复用为 incremental 标志位便于断言传参。 */
function makeLightState(rev: number, incremental: boolean): LightState {
	return {
		clientId: "client-1",
		cwd: "/tmp",
		sessionId: "sess-1",
		conversationId: "conv-1",
		rev,
		streamingMessage: null,
		isStreaming: incremental,
		model: null,
		thinkingLevel: "off",
		availableThinkingLevels: [],
		queue: { steering: [], followUp: [] },
		tools: [],
		version: rev,
		piConfigured: true,
		piAgentInstalled: true,
		stats: {
			totalMessages: 0,
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			contextUsage: { tokens: null, contextWindow: 0, percent: null },
		},
	};
}

describe("isAppendOnlyMessages · 纯判定 helper", () => {
	it("prev 为 null 时不允许增量", () => {
		expect(isAppendOnlyMessages(null, [])).toBe(false);
		expect(isAppendOnlyMessages(null, [msg("a")])).toBe(false);
	});

	it("旧列表是当前列表的引用相等前缀时返回 true（含空列表与等长）", () => {
		const a = msg("a");
		const b = msg("b");
		expect(isAppendOnlyMessages([], [])).toBe(true);
		expect(isAppendOnlyMessages([], [a])).toBe(true);
		expect(isAppendOnlyMessages([a], [a])).toBe(true);
		expect(isAppendOnlyMessages([a], [a, b])).toBe(true);
	});

	it("列表变短、同位置引用变化或乱序时返回 false", () => {
		const a = msg("a");
		const b = msg("b");
		const a2 = msg("a"); // 内容相同但引用不同，代表原地替换
		expect(isAppendOnlyMessages([a, b], [a])).toBe(false);
		expect(isAppendOnlyMessages([a], [a2])).toBe(false);
		expect(isAppendOnlyMessages([a, b], [b, a])).toBe(false);
		expect(isAppendOnlyMessages([a, b], [a, a2, b])).toBe(false);
	});
});

describe("SnapshotEmitter · 帧构造与状态机", () => {
	it("首帧必为全量 snapshot，携带 messages、rev 与 engineChrome", () => {
		const emitter = new SnapshotEmitter();
		const a = msg("a");
		const buildEngineChrome = vi.fn(() => makeChrome());
		const frame = emitter.buildFrame({
			conversationId: "c1",
			rev: 1,
			messages: [a],
			buildLightState: (incremental) => makeLightState(1, incremental),
			buildEngineChrome,
		});

		expect(frame.type).toBe("snapshot");
		if (frame.type !== "snapshot") return;
		expect(frame.state.messages).toEqual([a]);
		expect(frame.state.rev).toBe(1);
		expect(frame.state.isStreaming, "全量帧必须传 incremental=false").toBe(false);
		expect(frame.engineChrome).toEqual(makeChrome());
		expect(buildEngineChrome).toHaveBeenCalledTimes(1);
	});

	it("未提供 buildEngineChrome 时全量帧不携带 engineChrome 字段", () => {
		const emitter = new SnapshotEmitter();
		const frame = emitter.buildFrame({
			conversationId: "c1",
			rev: 1,
			messages: [],
			buildLightState: (incremental) => makeLightState(1, incremental),
		});

		expect(frame.type).toBe("snapshot");
		expect("engineChrome" in frame).toBe(false);
	});

	it("同会话纯追加走 snapshot_delta：baseRev 取上一帧真实 rev（非 rev-1），仅带新增消息且不调用 buildEngineChrome", () => {
		const emitter = new SnapshotEmitter();
		const a = msg("a");
		const b = msg("b");
		const buildEngineChrome = vi.fn(() => makeChrome());

		const first = emitter.buildFrame({
			conversationId: "c1",
			rev: 3,
			messages: [a],
			buildLightState: (incremental) => makeLightState(3, incremental),
			buildEngineChrome,
		});
		expect(first.type).toBe("snapshot");

		// rev 故意不连续（3 → 7），验证 baseRev 不是 rev - 1
		const frame = emitter.buildFrame({
			conversationId: "c1",
			rev: 7,
			messages: [a, b],
			buildLightState: (incremental) => makeLightState(7, incremental),
			buildEngineChrome,
		});

		expect(frame.type).toBe("snapshot_delta");
		if (frame.type !== "snapshot_delta") return;
		expect(frame.conversationId).toBe("c1");
		expect(frame.rev).toBe(7);
		expect(frame.baseRev, "必须取上一帧真实 rev").toBe(3);
		expect(frame.appended).toEqual([b]);
		expect(frame.state.rev).toBe(7);
		expect(frame.state.isStreaming, "增量帧必须传 incremental=true").toBe(true);
		expect(buildEngineChrome, "engineChrome 仅随全量帧下发").toHaveBeenCalledTimes(1);
	});

	it("增量帧在 turnDiffs 未变化时省略下发，变化或全量帧时重新下发", () => {
		const emitter = new SnapshotEmitter();
		const a = msg("a");
		const b = msg("b");
		const c = msg("c");
		const diff1 = { turnId: "t1", files: [] } as unknown as NonNullable<UiState["turnDiffs"]>[number];
		const diff2 = { turnId: "t2", files: [] } as unknown as NonNullable<UiState["turnDiffs"]>[number];

		// 1. 首帧全量：完整下发 turnDiffs
		const f1 = emitter.buildFrame({
			conversationId: "c1",
			rev: 1,
			messages: [a],
			buildLightState: (inc) => ({ ...makeLightState(1, inc), turnDiffs: [diff1] }),
		});
		expect(f1.type).toBe("snapshot");
		expect(f1.state.turnDiffs).toEqual([diff1]);

		// 2. 增量帧：数组为新实例但逐项引用一致，必须省略 turnDiffs 省带宽
		const f2 = emitter.buildFrame({
			conversationId: "c1",
			rev: 2,
			messages: [a, b],
			buildLightState: (inc) => ({ ...makeLightState(2, inc), turnDiffs: [diff1] }),
		});
		expect(f2.type).toBe("snapshot_delta");
		expect("turnDiffs" in f2.state).toBe(false);

		// 3. 增量帧：新增一条 diff，必须显式下发最新数组
		const f3 = emitter.buildFrame({
			conversationId: "c1",
			rev: 3,
			messages: [a, b, c],
			buildLightState: (inc) => ({ ...makeLightState(3, inc), turnDiffs: [diff1, diff2] }),
		});
		expect(f3.type).toBe("snapshot_delta");
		expect(f3.state.turnDiffs).toEqual([diff1, diff2]);

		// 4. 增量帧：清空为 []，必须显式下发 []（不能省略导致前端粘滞）
		const f4 = emitter.buildFrame({
			conversationId: "c1",
			rev: 4,
			messages: [a, b, c],
			buildLightState: (inc) => ({ ...makeLightState(4, inc), turnDiffs: [] }),
		});
		expect(f4.type).toBe("snapshot_delta");
		expect(f4.state.turnDiffs).toEqual([]);
	});

	it("消息列表未变化（等长同引用）仍走增量且 appended 为空", () => {
		const emitter = new SnapshotEmitter();
		const a = msg("a");
		emitter.buildFrame({
			conversationId: "c1",
			rev: 1,
			messages: [a],
			buildLightState: (incremental) => makeLightState(1, incremental),
		});
		const frame = emitter.buildFrame({
			conversationId: "c1",
			rev: 2,
			messages: [a],
			buildLightState: (incremental) => makeLightState(2, incremental),
		});

		expect(frame.type).toBe("snapshot_delta");
		if (frame.type !== "snapshot_delta") return;
		expect(frame.appended).toEqual([]);
		expect(frame.baseRev).toBe(1);
	});

	it("forceFull 强制全量并推进状态，下一帧可继续增量且 baseRev 指向本次 rev", () => {
		const emitter = new SnapshotEmitter();
		const a = msg("a");
		const b = msg("b");
		emitter.buildFrame({
			conversationId: "c1",
			rev: 1,
			messages: [a],
			buildLightState: (incremental) => makeLightState(1, incremental),
		});
		const forced = emitter.buildFrame({
			conversationId: "c1",
			rev: 2,
			messages: [a, b],
			forceFull: true,
			buildLightState: (incremental) => makeLightState(2, incremental),
		});
		expect(forced.type).toBe("snapshot");
		if (forced.type !== "snapshot") return;
		expect(forced.state.messages).toEqual([a, b]);

		const delta = emitter.buildFrame({
			conversationId: "c1",
			rev: 3,
			messages: [a, b],
			buildLightState: (incremental) => makeLightState(3, incremental),
		});
		expect(delta.type).toBe("snapshot_delta");
		if (delta.type !== "snapshot_delta") return;
		expect(delta.baseRev).toBe(2);
	});

	it("allowIncremental=false 强制全量，但内部状态仍推进（下一帧可增量）", () => {
		const emitter = new SnapshotEmitter();
		const a = msg("a");
		const b = msg("b");
		emitter.buildFrame({
			conversationId: "c1",
			rev: 1,
			messages: [a],
			buildLightState: (incremental) => makeLightState(1, incremental),
		});
		const blocked = emitter.buildFrame({
			conversationId: "c1",
			rev: 2,
			messages: [a, b],
			allowIncremental: false,
			buildLightState: (incremental) => makeLightState(2, incremental),
		});
		expect(blocked.type).toBe("snapshot");

		const delta = emitter.buildFrame({
			conversationId: "c1",
			rev: 3,
			messages: [a, b, msg("c")],
			buildLightState: (incremental) => makeLightState(3, incremental),
		});
		expect(delta.type).toBe("snapshot_delta");
		if (delta.type !== "snapshot_delta") return;
		expect(delta.baseRev).toBe(2);
	});

	it("切换会话强制全量（含切到空会话或切回旧会话），新会话后续追加可正常增量", () => {
		const emitter = new SnapshotEmitter();
		const a = msg("a");
		emitter.buildFrame({
			conversationId: "c1",
			rev: 1,
			messages: [a],
			buildLightState: (incremental) => makeLightState(1, incremental),
		});

		// 切到空会话：即使 cur 更短，也必须全量
		const switched = emitter.buildFrame({
			conversationId: "c2",
			rev: 2,
			messages: [],
			buildLightState: (incremental) => makeLightState(2, incremental),
		});
		expect(switched.type).toBe("snapshot");
		if (switched.type !== "snapshot") return;
		expect(switched.state.messages).toEqual([]);

		// 新会话追加消息：可增量，baseRev 为切会话时的全量帧 rev
		const delta = emitter.buildFrame({
			conversationId: "c2",
			rev: 3,
			messages: [a],
			buildLightState: (incremental) => makeLightState(3, incremental),
		});
		expect(delta.type).toBe("snapshot_delta");
		if (delta.type !== "snapshot_delta") return;
		expect(delta.conversationId).toBe("c2");
		expect(delta.baseRev).toBe(2);

		// 切回 c1（与上一帧会话不一致）同样必须全量
		const back = emitter.buildFrame({
			conversationId: "c1",
			rev: 4,
			messages: [a],
			buildLightState: (incremental) => makeLightState(4, incremental),
		});
		expect(back.type).toBe("snapshot");
	});

	it("mutationSeq：变化强制全量，相同或缺省不阻断增量", () => {
		const emitter = new SnapshotEmitter();
		const a = msg("a");
		const b = msg("b");
		const c = msg("c");
		const light = (rev: number, incremental: boolean) => makeLightState(rev, incremental);

		// 首帧 mutationSeq=1 → 全量，并记录 emittedMutationSeq=1
		const f1 = emitter.buildFrame({
			conversationId: "c1",
			rev: 1,
			messages: [a],
			mutationSeq: 1,
			buildLightState: (incremental) => light(1, incremental),
		});
		expect(f1.type).toBe("snapshot");

		// mutationSeq 相同 → 增量
		const f2 = emitter.buildFrame({
			conversationId: "c1",
			rev: 2,
			messages: [a, b],
			mutationSeq: 1,
			buildLightState: (incremental) => light(2, incremental),
		});
		expect(f2.type).toBe("snapshot_delta");

		// 缺省 mutationSeq 不参与判定 → 增量
		const f3 = emitter.buildFrame({
			conversationId: "c1",
			rev: 3,
			messages: [a, b, c],
			buildLightState: (incremental) => light(3, incremental),
		});
		expect(f3.type).toBe("snapshot_delta");

		// mutationSeq 变化（1 → 2）→ 全量，并推进 emittedMutationSeq=2
		const f4 = emitter.buildFrame({
			conversationId: "c1",
			rev: 4,
			messages: [a, b, c],
			mutationSeq: 2,
			buildLightState: (incremental) => light(4, incremental),
		});
		expect(f4.type).toBe("snapshot");

		// 新值相同 → 恢复增量
		const f5 = emitter.buildFrame({
			conversationId: "c1",
			rev: 5,
			messages: [a, b, c],
			mutationSeq: 2,
			buildLightState: (incremental) => light(5, incremental),
		});
		expect(f5.type).toBe("snapshot_delta");
	});

	it("mutationSeq 变化时即使处于 streaming 也不得被 canStayDeltaInStream 压成空增量帧", () => {
		const emitter = new SnapshotEmitter();
		const oldU = msg("u1-old");
		const oldA = msg("a1-old", "assistant");
		const newU = msg("u1-new");
		const light = (rev: number, incremental: boolean) => makeLightState(rev, incremental);

		const f1 = emitter.buildFrame({
			conversationId: "c1",
			rev: 1,
			messages: [oldU, oldA],
			mutationSeq: 1,
			buildLightState: (incremental) => light(1, incremental),
		});
		expect(f1.type).toBe("snapshot");

		// 发生结构性变更（mutationSeq 1 -> 2）且立刻进入流式：不能走 canStayDeltaInStream 吞掉 newU
		const f2 = emitter.buildFrame({
			conversationId: "c1",
			rev: 2,
			messages: [newU],
			mutationSeq: 2,
			streaming: true,
			buildLightState: (incremental) => light(2, incremental),
		});
		expect(f2.type).toBe("snapshot");
		if (f2.type === "snapshot") {
			expect(f2.state.messages.map((m) => m.id)).toEqual(["u1-new"]);
		}

		// 基线已同步到 mutationSeq=2，后续流式帧恢复走轻量增量
		const f3 = emitter.buildFrame({
			conversationId: "c1",
			rev: 3,
			messages: [newU],
			mutationSeq: 2,
			streaming: true,
			buildLightState: (incremental) => light(3, incremental),
		});
		expect(f3.type).toBe("snapshot_delta");
	});

	it("reset 清空全部状态：同会话纯追加回落全量，且 mutationSeq 归零", () => {
		const emitter = new SnapshotEmitter();
		const a = msg("a");
		const b = msg("b");
		const light = (rev: number, incremental: boolean) => makeLightState(rev, incremental);

		emitter.buildFrame({
			conversationId: "c1",
			rev: 5,
			messages: [a],
			mutationSeq: 3,
			buildLightState: (incremental) => light(5, incremental),
		});
		emitter.reset();

		// reset 后同会话纯追加也必须全量（emittedMessages/emittedRev 已清空）
		const afterReset = emitter.buildFrame({
			conversationId: "c1",
			rev: 6,
			messages: [a, b],
			buildLightState: (incremental) => light(6, incremental),
		});
		expect(afterReset.type).toBe("snapshot");

		// 上一帧未传 mutationSeq，emittedMutationSeq 应保持 reset 后的 0；传 0 必须匹配并走增量
		const delta = emitter.buildFrame({
			conversationId: "c1",
			rev: 7,
			messages: [a, b],
			mutationSeq: 0,
			buildLightState: (incremental) => light(7, incremental),
		});
		expect(delta.type).toBe("snapshot_delta");
		if (delta.type !== "snapshot_delta") return;
		expect(delta.baseRev).toBe(6);
	});

	it("回调抛错时不推进内部状态，下一次正常调用仍以抛错前 rev 为 baseRev", () => {
		const emitter = new SnapshotEmitter();
		const a = msg("a");
		const b = msg("b");
		emitter.buildFrame({
			conversationId: "c1",
			rev: 2,
			messages: [a],
			buildLightState: (incremental) => makeLightState(2, incremental),
		});

		// 增量分支 buildLightState 抛错：不得污染 emittedRev=2
		expect(() =>
			emitter.buildFrame({
				conversationId: "c1",
				rev: 3,
				messages: [a, b],
				buildLightState: () => {
					throw new Error("boom-delta");
				},
			}),
		).toThrow("boom-delta");

		// 全量分支 buildEngineChrome 抛错：同样不得污染 emittedRev=2
		expect(() =>
			emitter.buildFrame({
				conversationId: "c2",
				rev: 4,
				messages: [],
				buildLightState: (incremental) => makeLightState(4, incremental),
				buildEngineChrome: () => {
					throw new Error("boom-chrome");
				},
			}),
		).toThrow("boom-chrome");

		// 恢复正常：baseRev 仍必须是 2，且 appended 仍包含 b
		const recovered = emitter.buildFrame({
			conversationId: "c1",
			rev: 5,
			messages: [a, b],
			buildLightState: (incremental) => makeLightState(5, incremental),
		});
		expect(recovered.type).toBe("snapshot_delta");
		if (recovered.type !== "snapshot_delta") return;
		expect(recovered.baseRev).toBe(2);
		expect(recovered.appended).toEqual([b]);
	});

	it("turnDiffs 快照自动剥离 patch 并标 patchOmitted，且不修改原对象", () => {
		const emitter = new SnapshotEmitter();
		const a = msg("a");
		const b = msg("b");
		const td1 = {
			turnId: "td-1",
			createdAt: 1,
			files: [
				{
					path: "src/a.ts",
					displayPath: "src/a.ts",
					status: "modified" as const,
					additions: 2,
					deletions: 1,
					patch: "@@ -1 +1 @@\n-old\n+new\n",
				},
				{
					path: "src/empty.bin",
					displayPath: "src/empty.bin",
					status: "added" as const,
					additions: 0,
					deletions: 0,
					patch: "",
				},
			],
		};
		const diffs1 = [td1];

		const full = emitter.buildFrame({
			conversationId: "c1",
			rev: 1,
			messages: [a],
			buildLightState: (incremental) => ({ ...makeLightState(1, incremental), turnDiffs: diffs1 }),
		});
		expect(full.type).toBe("snapshot");
		if (full.type !== "snapshot") return;
		expect(full.state.turnDiffs?.[0].files[0].patch).toBe("");
		expect(full.state.turnDiffs?.[0].files[0].patchOmitted).toBe(true);
		expect(full.state.turnDiffs?.[0].files[1].patchOmitted).toBeUndefined();
		// 原始对象 patch 保持完整，供 get_turn_diff 返回
		expect(td1.files[0].patch).toContain("+new");

		// 增量帧 turnDiffs 未变时整字段省略
		const deltaSame = emitter.buildFrame({
			conversationId: "c1",
			rev: 2,
			messages: [a, b],
			buildLightState: (incremental) => ({ ...makeLightState(2, incremental), turnDiffs: diffs1 }),
		});
		expect(deltaSame.type).toBe("snapshot_delta");
		if (deltaSame.type !== "snapshot_delta") return;
		expect("turnDiffs" in deltaSame.state).toBe(false);

		// 增量帧 turnDiffs 新增轮次时下发摘要（同样剥离 patch）
		const td2 = {
			...td1,
			turnId: "td-2",
		};
		const deltaNext = emitter.buildFrame({
			conversationId: "c1",
			rev: 3,
			messages: [a, b],
			buildLightState: (incremental) => ({ ...makeLightState(3, incremental), turnDiffs: [td1, td2] }),
		});
		expect(deltaNext.type).toBe("snapshot_delta");
		if (deltaNext.type !== "snapshot_delta") return;
		expect(deltaNext.state.turnDiffs?.length).toBe(2);
		expect(deltaNext.state.turnDiffs?.[1].files[0].patch).toBe("");
		expect(deltaNext.state.turnDiffs?.[1].files[0].patchOmitted).toBe(true);

		// 直接调用 stripTurnDiffPatches 对空数组原样返回
		const empty: typeof diffs1 = [];
		expect(stripTurnDiffPatches(empty)).toBe(empty);
	});

	it("DSH 真实 emitSnapshotNow 集成：切换空会话强制全量，非连续 rev 下 baseRev 指向真实上一帧", () => {
		const emitted: ServerMessage[] = [];
		const conv1 = { id: "dsh-1", messages: [] as UiMessage[], queue: { steering: [], followUp: [] } };
		const conv2 = { id: "dsh-2", messages: [] as UiMessage[], queue: { steering: [], followUp: [] } };
		const proto = DshClientSession.prototype as unknown as {
			emitSnapshotNow(forceFull?: boolean): void;
		};
		const host: Record<string, unknown> = {
			disposed: false,
			activeId: "dsh-1",
			conv: conv1,
			snapRev: 0,
			sandboxes: {},
			markerSvc: {},
			turnDiffsBySession: new Map(),
			sessionDrafts: new Map(),
			settings: { goalModeEnabled: false },
			agentPresetsAvailable: false,
			agentPresets: [],
			agentPresetDefault: "standard",
			permissionOptions: [],
			emit: (m: ServerMessage) => emitted.push(m),
			buildLightState: (rev: number) => ({
				...makeLightState(rev, false),
				conversationId: host.activeId as string,
			}),
		};
		// 挂载生产类的惰性 snapshotEmitter getter，模拟无构造器运行态
		const getterDesc = Object.getOwnPropertyDescriptor(DshClientSession.prototype, "snapshotEmitter");
		if (getterDesc) Object.defineProperty(host, "snapshotEmitter", getterDesc);

		// 1. 首帧全量（rev=1）
		proto.emitSnapshotNow.call(host, false);
		expect(emitted[0]?.type).toBe("snapshot");

		// 2. 外部递增 snapRev（模拟 Room 快照消耗 rev=2），再追加消息应发 delta 且 baseRev=1（非 rev-1=2）
		host.snapRev = 2;
		const m1 = msg("m1");
		conv1.messages.push(m1);
		proto.emitSnapshotNow.call(host, false);
		const delta = emitted[1];
		expect(delta?.type).toBe("snapshot_delta");
		if (delta?.type === "snapshot_delta") {
			expect(delta.rev).toBe(3);
			expect(delta.baseRev).toBe(1);
			expect(delta.appended).toEqual([m1]);
		}

		// 3. 切换到同样为空消息的新会话 dsh-2：必须下发全量 snapshot，不再错发 snapshot_delta
		conv1.messages.length = 0;
		proto.emitSnapshotNow.call(host, true); // 回到空消息基线（dsh-1）
		host.activeId = "dsh-2";
		host.conv = conv2;
		proto.emitSnapshotNow.call(host, false);
		const afterSwitch = emitted[3];
		expect(afterSwitch?.type).toBe("snapshot");
		if (afterSwitch?.type === "snapshot") {
			expect(afterSwitch.state.conversationId).toBe("dsh-2");
		}
	});
});

describe("SnapshotEmitter · 三引擎接入与域隔离守卫", () => {
	const ENGINES = [
		"server/agent-service.ts",
		"server/universal/universal-session.ts",
		"server/dsh/dsh-agent-service.ts",
	] as const;

	it("session-core 统一出口导出 SnapshotEmitter 与 isAppendOnlyMessages", () => {
		const index = source("server/domains/session-core/index.ts");
		expect(index).toContain("SnapshotEmitter");
		expect(index).toContain("isAppendOnlyMessages");
	});

	it("snapshot-emitter.ts 仅依赖协议纯类型，不 import 任何引擎实现或其它 domain", () => {
		const src = stripComments(source("server/domains/session-core/snapshot-emitter.ts"));
		const imports = [...src.matchAll(/^import\s+([\s\S]*?)\s+from\s+["']([^"']+)["'];/gm)];
		expect(imports.length).toBeGreaterThan(0);
		for (const [, clause, spec] of imports) {
			expect(spec, "只能从协议出口导入类型").toBe("../../protocol.js");
			expect(clause.trimStart().startsWith("type "), "必须为 import type").toBe(true);
		}
		expect(src, "不得出现引擎实现或其它 domain 引用").not.toMatch(/\.\.\/(?:universal|dsh|agent-service|domains\/)/);
	});

	it("三套引擎都接入 SnapshotEmitter 且通过惰性 getter 创建（兼容 Object.create 测试假体）", () => {
		for (const file of ENGINES) {
			const src = source(file);
			expect(src, `${file} 必须从 session-core 引入 SnapshotEmitter`).toMatch(
				/import\s*\{[^}]*\bSnapshotEmitter\b[^}]*\}\s*from\s*"\.\.?\/domains\/session-core\/index\.js"/,
			);
			expect(src, `${file} 必须通过 snapshotEmitter.buildFrame 构造快照帧`).toContain(
				"this.snapshotEmitter.buildFrame(",
			);
			expect(src, `${file} 必须用惰性 getter 初始化 SnapshotEmitter`).toMatch(
				/return \(this\.snapshotEmitterCache \?\?= new SnapshotEmitter\(\)\);/,
			);
		}
	});

	it("三套引擎不再手写 emittedMessages / emittedConvId / emittedRev / emittedMutationSeq 字段", () => {
		for (const file of ENGINES) {
			const src = stripComments(source(file));
			expect(src, `${file} 不应再声明或读写 emitted* 快照状态字段`).not.toMatch(
				/\bemitted(?:Messages|ConvId|Rev|MutationSeq)\b/,
			);
		}
	});

	it("Pi 引擎：subscribeConversation 复用 SnapshotEmitter 且不手写 snapshot_delta，rollback/edit 走 snapshotEmitter.reset()", () => {
		const agentSrc = stripComments(source("server/agent-service.ts"));
		const factorySrc = stripComments(source("server/pi/pi-layer2-deps-factory.ts"));
		const lifecycleSrc = stripComments(source("server/pi/pi-session-lifecycle.ts"));
		expect(agentSrc).not.toContain('type: "snapshot_delta"');
		expect(factorySrc).toContain("host.snapshotEmitter.reset()");
		expect(lifecycleSrc).toContain("deps.resetSnapshotEmitter()");
	});

	it("Universal 引擎：显式下发 externalWorking: Boolean(conv.externalWorking)，并透传 allowIncremental 与 mutationSeq", () => {
		const src = source("server/universal/universal-session.ts");
		expect(src).toContain("externalWorking: Boolean(conv.externalWorking)");
		expect(src).not.toContain("...(conv.externalWorking ? { externalWorking: true } : {})");
		expect(src).toContain("allowIncremental: !peerLive");
		expect(src).toContain("mutationSeq: this.convMutationSeq");
	});

	it("DSH 引擎：不再用 emittedRev - 1 推算 baseRev，也不手写 snapshot_delta", () => {
		const src = source("server/dsh/dsh-agent-service.ts");
		expect(src).not.toContain("baseRev: this.emittedRev - 1");
		expect(src).not.toContain('type: "snapshot_delta"');
	});

	it("末尾 1~4 条消息替换（含同时追加）走 snapshot_delta 并携带 replaceTail；超限或首条变化回落全量", () => {
		const emitter = new SnapshotEmitter();
		const m0 = msg("m0");
		const m1 = msg("m1");
		const m2 = msg("m2");
		const m3 = msg("m3");
		const m4 = msg("m4");

		const f1 = emitter.buildFrame({
			conversationId: "c1",
			rev: 1,
			messages: [m0, m1, m2, m3, m4],
			buildLightState: (incremental) => makeLightState(1, incremental),
		});
		expect(f1.type).toBe("snapshot");

		// 末尾 1 条引用变化 + 追加 1 条新消息 → replaceTail: 1
		const m4v2 = msg("m4");
		const m5 = msg("m5");
		const f2 = emitter.buildFrame({
			conversationId: "c1",
			rev: 2,
			messages: [m0, m1, m2, m3, m4v2, m5],
			buildLightState: (incremental) => makeLightState(2, incremental),
		});
		expect(f2.type).toBe("snapshot_delta");
		if (f2.type !== "snapshot_delta") return;
		expect(f2.baseRev).toBe(1);
		expect(f2.replaceTail).toBe(1);
		expect(f2.appended).toEqual([m4v2, m5]);

		// 末尾恰好 4 条变化（保留前缀 m0, m1）→ replaceTail: 4
		const f3 = emitter.buildFrame({
			conversationId: "c1",
			rev: 3,
			messages: [m0, m1, msg("m2-v2")],
			buildLightState: (incremental) => makeLightState(3, incremental),
		});
		expect(f3.type).toBe("snapshot_delta");
		if (f3.type !== "snapshot_delta") return;
		expect(f3.baseRev).toBe(2);
		expect(f3.replaceTail).toBe(4);
		expect(f3.appended.map((m) => m.id)).toEqual(["m2-v2"]);

		// 公共前缀为 0（第 1 条也变了）→ 必须回落全量 snapshot
		const f4 = emitter.buildFrame({
			conversationId: "c1",
			rev: 4,
			messages: [msg("m0-new"), m1],
			buildLightState: (incremental) => makeLightState(4, incremental),
		});
		expect(f4.type).toBe("snapshot");

		// 纯截断（appended 为空，保留公共前缀 m0-new）→ replaceTail: 1, appended: []
		const f5 = emitter.buildFrame({
			conversationId: "c1",
			rev: 5,
			messages: [f4.type === "snapshot" ? f4.state.messages[0]! : msg("x")],
			buildLightState: (incremental) => makeLightState(5, incremental),
		});
		expect(f5.type).toBe("snapshot_delta");
		if (f5.type !== "snapshot_delta") return;
		expect(f5.replaceTail).toBe(1);
		expect(f5.appended).toEqual([]);

		// 清空到 cur=[] → 公共前缀为 0，必须回落全量 snapshot
		const f6 = emitter.buildFrame({
			conversationId: "c1",
			rev: 6,
			messages: [],
			buildLightState: (incremental) => makeLightState(6, incremental),
		});
		expect(f6.type).toBe("snapshot");
	});
});
