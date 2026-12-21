/**
 * Universal 流式消息的 Hook 锚点归位辅助模块。
 *
 * 背景：agy 等引擎的 Hook（如 PreInvocation）通过 transcript.jsonl 异步落盘，
 * 往往滞后于 ACP 事件流（thinking / text / tool_call）的首帧到达。
 * 为避免阻塞流式吐字，实时流按 0ms 正常输出并记录每轮 invocation 的首块对象引用；
 * 当滞后落盘的 Hook 被异步补扫捕获时，据此原地 splice 插回所属步骤首块之前。
 */
import type { UiContentBlock } from "../protocol.js";
import type { DriverHookEvent } from "./driver-base.js";

/** 单轮模型调用（invocation）在 streamingMessage.content 中的首块锚点 */
export interface InvocationStreamAnchor {
	/** 该步骤首块到达时的本机时间戳（毫秒） */
	startedAt: number;
	/** 该步骤在 streamingMessage.content 中的首个块对象引用（避免多次 splice 后下标漂移） */
	anchorBlock: UiContentBlock;
}

/** 根据 Hook 事件名判定其相对步骤的时机 */
export function inferHookPhase(hookEvent: string): "before" | "after" {
	return /^(?:Pre|Before|UserPromptSubmit|SessionStart)/i.test(hookEvent.trim()) ? "before" : "after";
}

/** 单轮工具因果下界：用于防止滞后 Hook 回插越过已经发出/结束的工具调用块 */
export interface ToolCausalBoundary {
	/** 对应 toolCall 块对象引用 */
	block: UiContentBlock;
	/** 该工具调用启动时的本机时间戳（毫秒） */
	startedAt: number;
}

/**
 * 将观测到的 Hook 伪工具块按锚点插入 streamingMessage.content。
 *
 * @param minAfterBoundary 最近一次已完成或转后台的非 hook 工具边界，防止同秒/无时间戳 Hook 插回该工具之前。
 * @returns true 表示成功插入了新块；false 表示已存在同 callId（幂等跳过）。
 */
export function insertHookEventIntoStream(
	content: UiContentBlock[],
	anchors: ReadonlyArray<InvocationStreamAnchor>,
	hook: DriverHookEvent,
	awaitingNextAnchor: boolean,
	minAfterBoundary?: ToolCausalBoundary,
): boolean {
	// 幂等去重：同一 callId 只插入一次
	if (content.some((b) => b.type === "toolCall" && b.id === hook.callId)) {
		return false;
	}

	const args = { hook: hook.hookEvent };
	const hookBlock: UiContentBlock = {
		type: "toolCall",
		id: hook.callId,
		name: "hook",
		arguments: args,
		argumentsText: JSON.stringify(args, null, 2),
	};

	if (hook.phase === "after" || anchors.length === 0) {
		content.push(hookBlock);
		return true;
	}

	// 计算按秒级时间戳（transcript.jsonl 的 created_at 精度为秒）匹配的最早锚点
	const hasTs = typeof hook.timestamp === "number" && Number.isFinite(hook.timestamp);
	const hookSec = hasTs ? Math.floor(hook.timestamp! / 1000) : null;

	// 因果下界过滤：无时间戳（原生 agy）或 Hook 秒级时间不早于该工具启动秒数（同秒碰撞/其后发生）时，
	// 严禁插回已完成/已转后台的工具块之前；仅当 Hook 明确早于该工具启动秒数（跨多步历史迟到）时才放行回插。
	let eligibleAnchors: ReadonlyArray<InvocationStreamAnchor> = anchors;
	if (minAfterBoundary) {
		const minIdx = content.indexOf(minAfterBoundary.block);
		const boundarySec = Math.floor(minAfterBoundary.startedAt / 1000);
		if (minIdx >= 0 && (hookSec === null || hookSec >= boundarySec)) {
			eligibleAnchors = anchors.filter((a) => content.indexOf(a.anchorBlock) > minIdx);
		}
	}

	if (eligibleAnchors.length === 0) {
		content.push(hookBlock);
		return true;
	}

	let targetAnchor: InvocationStreamAnchor | undefined;
	if (awaitingNextAnchor) {
		// 正处于两轮步骤之间（下一轮首块尚未到达）：
		// 仅当 Hook 时间戳明确早于某个既有锚点（排除同秒误差，属于跨步滞后落盘的旧 Hook）时才回插；
		// 否则直接追加到末尾，自然排在即将到来的下一步首块之前。
		if (hookSec !== null) {
			targetAnchor = eligibleAnchors.find((a) => Math.floor(a.startedAt / 1000) >= hookSec);
			// 若所有已有锚点都晚于或同秒于该 Hook，但最后一个锚点已经过去超过 1s，说明这是新一步的 Hook，应尾插
			if (targetAnchor) {
				const latest = eligibleAnchors[eligibleAnchors.length - 1];
				const latestSec = Math.floor(latest.startedAt / 1000);
				if (hookSec >= latestSec && latestSec === Math.floor(targetAnchor.startedAt / 1000)) {
					targetAnchor = undefined;
				}
			}
		}
	} else if (hookSec !== null) {
		// 当前步骤已开始流式输出：优先归到 startedAtSec >= hookSec 的最早锚点；
		// 若因时钟抖动均早于 hookSec，则归到当前步（最后一个锚点）之前。
		targetAnchor =
			eligibleAnchors.find((a) => Math.floor(a.startedAt / 1000) >= hookSec) ??
			eligibleAnchors[eligibleAnchors.length - 1];
	} else {
		// 无时间戳时默认归到当前正在流式输出的步骤首块之前
		targetAnchor = eligibleAnchors[eligibleAnchors.length - 1];
	}

	if (targetAnchor) {
		const idx = content.indexOf(targetAnchor.anchorBlock);
		if (idx >= 0) {
			content.splice(idx, 0, hookBlock);
			return true;
		}
	}

	content.push(hookBlock);
	return true;
}
