/**
 * 快照增量判定与发送状态机（session-core 域单源）。
 *
 * 背景：Pi / Universal / DSH 三套引擎此前各自手写 `snapshot` / `snapshot_delta` 的增量判定
 * 与 `emittedMessages` / `emittedConvId` / `emittedRev` / `emittedMutationSeq` 状态更新，
 * 导致 DSH 漏检会话切换且用 `emittedRev - 1` 错推 baseRev、Universal 漏发 externalWorking=false。
 *
 * 本域只依赖协议类型（`server/protocol.ts`），不 import 任何引擎实现或其它 domain：
 * - `isAppendOnlyMessages`：纯判定 helper，每 viewer 独立状态（如 `subscribeConversation`）也可复用；
 * - `SnapshotEmitter`：每个引擎会话持有一个实例，负责增量判定、状态推进与帧构造。
 */
import type { EngineChromeSnapshot, ServerMessage, UiMessage, UiState, UiTurnDiff } from "../../protocol.js";

/** 判定两份 turnDiffs 列表是否未发生变化（引用相等或逐项引用相等）。 */
function isSameTurnDiffs(prev: readonly UiTurnDiff[] | undefined, cur: readonly UiTurnDiff[] | undefined): boolean {
	if (prev === cur) return true;
	if (!Array.isArray(prev) || !Array.isArray(cur) || prev.length !== cur.length) return false;
	return prev.every((item, i) => item === cur[i]);
}

/**
 * 剥离快照中 `turnDiffs[].files[].patch` 正文，仅保留摘要字段与 `patchOmitted: true` 标记。
 * 完整 patch 通过 `get_turn_diff` 按需拉取，避免大对话全量快照被数百 KB~MB diff 拖慢。
 * 不修改原始数组与对象，也不对本就无 patch 的条目设标记。
 */
export function stripTurnDiffPatches(turnDiffs: UiTurnDiff[] | undefined): UiTurnDiff[] | undefined {
	if (!Array.isArray(turnDiffs) || turnDiffs.length === 0) return turnDiffs;
	let changed = false;
	const next = turnDiffs.map((td) => {
		if (!Array.isArray(td.files) || td.files.length === 0) return td;
		let filesChanged = false;
		const files = td.files.map((f) => {
			if (!f.patch) return f;
			filesChanged = true;
			return { ...f, patch: "", patchOmitted: true };
		});
		if (!filesChanged) return td;
		changed = true;
		return { ...td, files };
	});
	return changed ? next : turnDiffs;
}

/** 帧构造返回类型：仅可能是全量 `snapshot` 或增量 `snapshot_delta`。 */
export type SnapshotFrame = Extract<ServerMessage, { type: "snapshot" | "snapshot_delta" }>;

/** `snapshot_delta` 允许原地替换末尾消息的最大条数；超出说明靠前历史发生变化，回落全量 `snapshot`。 */
export const MAX_SNAPSHOT_DELTA_REPLACE_TAIL = 4;

/**
 * 判定新消息列表是否只是在旧列表末尾追加（逐项引用相等且长度不减）。
 * `prev` 为 null 表示尚未发过任何帧，不能走增量。
 */
export function isAppendOnlyMessages(prev: readonly UiMessage[] | null, cur: readonly UiMessage[]): boolean {
	return prev !== null && prev.length <= cur.length && prev.every((m, i) => m === cur[i]);
}

/**
 * 计算 `prev -> cur` 是否可通过 `snapshot_delta`（纯追加或替换末尾少量消息）表达。
 * - `replaceTail === 0`：纯追加（允许 `prev` 为空数组，保持既有契约）；
 * - `0 < replaceTail <= maxReplaceTail`：要求至少保留 1 条公共前缀，避免把整段会话替换伪装成增量；
 * - 其余情况返回 `null`，由调用方回落全量 `snapshot`。
 */
export function computeMessagesDelta(
	prev: readonly UiMessage[] | null,
	cur: readonly UiMessage[],
	maxReplaceTail = MAX_SNAPSHOT_DELTA_REPLACE_TAIL,
): { replaceTail: number; appended: UiMessage[] } | null {
	if (prev === null) return null;
	const minLen = Math.min(prev.length, cur.length);
	let common = 0;
	while (common < minLen && prev[common] === cur[common]) {
		common += 1;
	}
	const replaceTail = prev.length - common;
	if (replaceTail === 0) {
		return { replaceTail: 0, appended: cur.slice(common) };
	}
	if (common === 0 || replaceTail > maxReplaceTail) return null;
	return { replaceTail, appended: cur.slice(common) };
}

/** `SnapshotEmitter.buildFrame` 的入参（由各引擎按自身状态提供）。 */
export interface SnapshotFrameOptions {
	/** 当前帧所属会话 ID；与上一帧不一致时强制全量。 */
	conversationId: string;
	/** 当前帧的 rev（单调递增，由引擎生成）。 */
	rev: number;
	/** 当前帧的完整消息列表。 */
	messages: UiMessage[];
	/** 强制全量快照（如 attachSink / rollback / 外部显式刷新）。 */
	forceFull?: boolean;
	/** 是否允许走增量（默认 true；如 universal 对端流式时传 false）。 */
	allowIncremental?: boolean;
	/** 消息原地变更序号；与上一帧不一致时强制全量（缺省不参与判定）。 */
	mutationSeq?: number;
	/** 是否处于流式生成中：流式进行中禁止退化为全量 snapshot（仅发 snapshot_delta，终态时自动全量对齐）。 */
	streaming?: boolean;
	/** 构造轻量状态（不含 messages；rev 由引擎闭包写入）；incremental 表示是否为增量帧。 */
	buildLightState: (incremental: boolean) => Omit<UiState, "messages" | "rev"> & { rev: number };
	/** 仅在全量帧时调用，构造随 snapshot 下发的引擎首屏元数据。 */
	buildEngineChrome?: () => EngineChromeSnapshot | undefined;
}

/** 三引擎共享的快照增量状态机（每引擎会话持有一个实例）。 */
export class SnapshotEmitter {
	private emittedMessages: UiMessage[] | null = null;
	private emittedConvId: string | null = null;
	private emittedRev = 0;
	private emittedMutationSeq = 0;
	private emittedTurnDiffs: UiTurnDiff[] | undefined = undefined;

	/**
	 * 判定是否增量并推进内部状态，返回可直接发送的 `snapshot` / `snapshot_delta` 帧。
	 * 先调用外部回调完成帧构造，成功后再提交内部状态，避免回调抛错污染下一次 `baseRev`。
	 */
	buildFrame(opts: SnapshotFrameOptions): SnapshotFrame {
		const baseRev = this.emittedRev;
		const prev = this.emittedMessages;
		const seqMatch = opts.mutationSeq === undefined || this.emittedMutationSeq === opts.mutationSeq;
		const delta =
			!opts.forceFull &&
			opts.allowIncremental !== false &&
			seqMatch &&
			prev !== null &&
			baseRev > 0 &&
			this.emittedConvId === opts.conversationId
				? computeMessagesDelta(prev, opts.messages)
				: null;
		const canStayDeltaInStream =
			opts.streaming === true &&
			opts.allowIncremental !== false &&
			!opts.forceFull &&
			seqMatch &&
			prev !== null &&
			baseRev > 0 &&
			this.emittedConvId === opts.conversationId;
		let frame: SnapshotFrame;
		let nextTurnDiffs: UiTurnDiff[] | undefined;
		let commitMessages = true;
		if (delta !== null && prev !== null) {
			const lightState = opts.buildLightState(true);
			nextTurnDiffs = lightState.turnDiffs;
			let deltaState = lightState;
			// turnDiffs 增量帧未变化时省略下发，由前端沿用上一帧（与 draft 同契约）；变化时仅下发摘要（剥离 patch）
			if (nextTurnDiffs !== undefined && isSameTurnDiffs(this.emittedTurnDiffs, nextTurnDiffs)) {
				const { turnDiffs: _omit, ...rest } = lightState;
				deltaState = rest;
			} else if (nextTurnDiffs !== undefined) {
				deltaState = { ...lightState, turnDiffs: stripTurnDiffPatches(nextTurnDiffs) };
			}
			frame = {
				type: "snapshot_delta",
				conversationId: opts.conversationId,
				rev: opts.rev,
				baseRev,
				...(delta.replaceTail > 0 ? { replaceTail: delta.replaceTail } : {}),
				appended: delta.appended,
				state: deltaState,
			};
		} else if (canStayDeltaInStream) {
			// 流式期间避免每轮节流退化为数 MB 全量 snapshot：仅下发轻量状态增量，保留上次已同步的 messages 基线待终态再对齐
			commitMessages = false;
			const lightState = opts.buildLightState(true);
			nextTurnDiffs = lightState.turnDiffs;
			let deltaState = lightState;
			if (nextTurnDiffs !== undefined && isSameTurnDiffs(this.emittedTurnDiffs, nextTurnDiffs)) {
				const { turnDiffs: _omit, ...rest } = lightState;
				deltaState = rest;
			} else if (nextTurnDiffs !== undefined) {
				deltaState = { ...lightState, turnDiffs: stripTurnDiffPatches(nextTurnDiffs) };
			}
			frame = {
				type: "snapshot_delta",
				conversationId: opts.conversationId,
				rev: opts.rev,
				baseRev,
				appended: [],
				state: deltaState,
			};
		} else {
			const lightState = opts.buildLightState(false);
			nextTurnDiffs = lightState.turnDiffs;
			const strippedTurnDiffs = stripTurnDiffPatches(nextTurnDiffs);
			const fullState =
				strippedTurnDiffs === nextTurnDiffs ? lightState : { ...lightState, turnDiffs: strippedTurnDiffs };
			const engineChrome = opts.buildEngineChrome?.();
			frame = {
				type: "snapshot",
				state: { ...fullState, messages: opts.messages },
				...(engineChrome ? { engineChrome } : {}),
			};
		}
		if (commitMessages) {
			this.emittedMessages = opts.messages;
			if (opts.mutationSeq !== undefined) this.emittedMutationSeq = opts.mutationSeq;
		}
		this.emittedConvId = opts.conversationId;
		this.emittedRev = opts.rev;
		this.emittedTurnDiffs = nextTurnDiffs;
		return frame;
	}

	/** 清空已发射状态（如 Pi rollback 后强制下一帧全量）。 */
	reset(): void {
		this.emittedMessages = null;
		this.emittedConvId = null;
		this.emittedRev = 0;
		this.emittedMutationSeq = 0;
		this.emittedTurnDiffs = undefined;
	}
}
