import type { QuestionAnswer, UiQuestion, UiQuestionOption } from "../../protocol.js";
import type { AgyRawStep } from "./agy-state-mapper.js";

/** Antigravity 原生待交互记录（供 AgyNativeDriver 与 agy-live-bridge 共享） */
export interface AgyPendingInteractionMeta {
	cascadeId: string;
	trajectoryId?: string;
	stepIndex?: number;
	stepKey: string;
	kind: "approval" | "question";
	interactionType?: string;
	proposedCommandLine?: string;
	absolutePathUri?: string;
	/** requestedInteraction 原始载荷（用于 deploy 等需要回传字段的精准应答） */
	interactionPayload?: Record<string, unknown>;
	questionIds?: string[];
	questionOptionIds?: Array<Array<{ id: string; label: string }>>;
	turnSeq?: number;
}

export const AGY_REQUESTED_INTERACTION_TYPES = [
	"askQuestion",
	"elicitation",
	"runCommand",
	"filePermission",
	"mcp",
	"permission",
	"approvalInteraction",
	"sendCommandInput",
	"openBrowserUrl",
	"readUrlContent",
	"browserAction",
	"clickBrowserPixel",
	"captureBrowserScreenshot",
	"executeBrowserJavascript",
	"openBrowserSetup",
	"confirmBrowserSetup",
	"runExtensionCode",
	"deploy",
] as const;

export function readAgyRecord(value: unknown): Record<string, unknown> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

/** 提取 step.requestedInteraction 中命中的交互类型键与载荷 */
export function extractRequestedInteractionEntry(step: Record<string, unknown>): {
	type: string;
	payload: Record<string, unknown>;
} | null {
	const req = readAgyRecord(step.requestedInteraction);
	if (!req) return null;
	for (const key of AGY_REQUESTED_INTERACTION_TYPES) {
		const payload = readAgyRecord(req[key]);
		if (payload) return { type: key, payload };
	}
	for (const [key, val] of Object.entries(req)) {
		const payload = readAgyRecord(val);
		if (payload) return { type: key, payload };
	}
	return null;
}

/** 为 waitingStep 计算稳定去重键（优先工具调用 id，其次元数据标识，最后退回类型+下标） */
export function resolveAgyWaitingStepKey(step: Record<string, unknown>, index: number): string {
	const meta = readAgyRecord(step.metadata);
	const toolCall = readAgyRecord(meta?.toolCall);
	const candidates: unknown[] = [
		toolCall?.id,
		meta?.toolCallId,
		step.id,
		step.stepId,
		meta?.createdAt,
		meta?.timestamp,
	];
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
		if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate);
	}
	const type = typeof step.type === "string" && step.type ? step.type : "step";
	return `${type}#${index}`;
}

/** 判定 waitingStep 属于交互式提问还是工具审批 */
export function classifyAgyWaitingStep(step: Record<string, unknown>): "question" | "approval" {
	const reqEntry = extractRequestedInteractionEntry(step);
	if (reqEntry) {
		if (reqEntry.type === "askQuestion" || reqEntry.type === "elicitation") return "question";
		return "approval";
	}
	const type = typeof step.type === "string" ? step.type.toUpperCase() : "";
	if (/QUESTION|ASK_USER|ELICIT/.test(type)) return "question";
	if (/APPROVAL|PERMISSION|CONFIRM/.test(type)) return "approval";
	if (
		readAgyRecord(step.userQuestion) ||
		readAgyRecord(step.askUser) ||
		readAgyRecord(step.question) ||
		Array.isArray(step.questions)
	) {
		return "question";
	}
	return "approval";
}

/** 从 waitingStep 中尽力还原审批所需的工具名、参数及 proto 交互元信息 */
export function extractAgyWaitingApproval(step: Record<string, unknown>): {
	toolName: string;
	params: Record<string, unknown>;
	interactionType?: string;
	proposedCommandLine?: string;
	absolutePathUri?: string;
	requestPayload?: Record<string, unknown>;
} {
	const meta = readAgyRecord(step.metadata);
	const toolCall = readAgyRecord(meta?.toolCall);
	const reqEntry = extractRequestedInteractionEntry(step);
	const runCmdSpec = reqEntry?.type === "runCommand" ? reqEntry.payload : readAgyRecord(step.runCommand);
	const filePermSpec = reqEntry?.type === "filePermission" ? reqEntry.payload : undefined;
	const proposedCommandLine =
		(typeof runCmdSpec?.proposedCommandLine === "string" && runCmdSpec.proposedCommandLine.trim()) ||
		(typeof runCmdSpec?.commandLine === "string" && runCmdSpec.commandLine.trim()) ||
		undefined;
	const absolutePathUri =
		(typeof filePermSpec?.absolutePathUri === "string" && filePermSpec.absolutePathUri.trim()) || undefined;
	const toolName =
		(typeof toolCall?.name === "string" && toolCall.name.trim()) ||
		(typeof meta?.toolName === "string" && meta.toolName.trim()) ||
		(typeof step.toolName === "string" && step.toolName.trim()) ||
		(reqEntry?.type === "runCommand"
			? "run_command"
			: reqEntry?.type === "filePermission"
				? "file_permission"
				: reqEntry?.type) ||
		(typeof step.type === "string" && step.type.trim()) ||
		"tool";
	const rawArgs =
		toolCall?.arguments ??
		toolCall?.argumentsJson ??
		meta?.arguments ??
		step.arguments ??
		step.params ??
		reqEntry?.payload;
	const direct = readAgyRecord(rawArgs);
	if (direct) {
		return {
			toolName,
			params: direct,
			...(reqEntry?.type ? { interactionType: reqEntry.type } : {}),
			...(reqEntry?.payload ? { requestPayload: reqEntry.payload } : {}),
			...(proposedCommandLine ? { proposedCommandLine } : {}),
			...(absolutePathUri ? { absolutePathUri } : {}),
		};
	}
	if (typeof rawArgs === "string" && rawArgs.trim()) {
		try {
			const parsed = JSON.parse(rawArgs) as unknown;
			const parsedRecord = readAgyRecord(parsed);
			if (parsedRecord) {
				return {
					toolName,
					params: parsedRecord,
					...(reqEntry?.type ? { interactionType: reqEntry.type } : {}),
					...(reqEntry?.payload ? { requestPayload: reqEntry.payload } : {}),
					...(proposedCommandLine ? { proposedCommandLine } : {}),
					...(absolutePathUri ? { absolutePathUri } : {}),
				};
			}
		} catch {
			return {
				toolName,
				params: { raw: rawArgs },
				...(reqEntry?.type ? { interactionType: reqEntry.type } : {}),
				...(reqEntry?.payload ? { requestPayload: reqEntry.payload } : {}),
				...(proposedCommandLine ? { proposedCommandLine } : {}),
				...(absolutePathUri ? { absolutePathUri } : {}),
			};
		}
	}
	return {
		toolName,
		params: {},
		...(reqEntry?.type ? { interactionType: reqEntry.type } : {}),
		...(reqEntry?.payload ? { requestPayload: reqEntry.payload } : {}),
		...(proposedCommandLine ? { proposedCommandLine } : {}),
		...(absolutePathUri ? { absolutePathUri } : {}),
	};
}

/** 从 waitingStep 中尽力还原交互式提问的 UiQuestion[] 及选项 ID 映射 */
export function extractAgyWaitingQuestions(step: Record<string, unknown>): {
	questions: UiQuestion[];
	questionIds: string[];
	questionOptionIds: Array<Array<{ id: string; label: string }>>;
	interactionType?: string;
} {
	const reqEntry = extractRequestedInteractionEntry(step);
	const askSpec = reqEntry?.type === "askQuestion" ? reqEntry.payload : undefined;
	const elicitSpec = reqEntry?.type === "elicitation" ? reqEntry.payload : undefined;
	const container =
		askSpec ?? readAgyRecord(step.userQuestion) ?? readAgyRecord(step.askUser) ?? readAgyRecord(step.question);
	const rawList: unknown[] = Array.isArray(askSpec?.questions)
		? (askSpec?.questions as unknown[])
		: Array.isArray(step.questions)
			? step.questions
			: Array.isArray(container?.questions)
				? (container?.questions as unknown[])
				: elicitSpec
					? [elicitSpec]
					: container
						? [container]
						: [];
	const questions: UiQuestion[] = [];
	const questionIds: string[] = [];
	const questionOptionIds: Array<Array<{ id: string; label: string }>> = [];
	rawList.forEach((raw, index) => {
		const item = readAgyRecord(raw);
		if (!item) return;
		const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `q${index + 1}`;
		const question =
			(typeof item.question === "string" && item.question.trim()) ||
			(typeof item.prompt === "string" && item.prompt.trim()) ||
			(typeof item.message === "string" && item.message.trim()) ||
			(typeof item.title === "string" && item.title.trim()) ||
			id;
		const rawOptions = Array.isArray(item.options) ? item.options : Array.isArray(item.choices) ? item.choices : [];
		const options: UiQuestionOption[] = [];
		const optIds: Array<{ id: string; label: string }> = [];
		for (const rawOption of rawOptions) {
			const option = readAgyRecord(rawOption);
			if (!option) continue;
			const label =
				(typeof option.text === "string" && option.text.trim()) ||
				(typeof option.label === "string" && option.label.trim()) ||
				(typeof option.title === "string" && option.title.trim()) ||
				(typeof option.id === "string" && option.id.trim()) ||
				"";
			if (!label) continue;
			const optId = typeof option.id === "string" && option.id.trim() ? option.id.trim() : label;
			optIds.push({ id: optId, label });
			options.push({
				label,
				...(typeof option.description === "string" && option.description.trim()
					? { description: option.description.trim() }
					: {}),
				...(option.recommended === true ? { recommended: true } : {}),
			});
		}
		const detail =
			(typeof item.detail === "string" && item.detail.trim()) ||
			(typeof item.description === "string" && item.description.trim()) ||
			"";
		questionIds.push(id);
		questionOptionIds.push(optIds);
		questions.push({
			id,
			question,
			...(detail ? { detail } : {}),
			...(options.length > 0 ? { options } : {}),
			...(item.multiSelect === true || item.multi_select === true || item.isMultiSelect === true
				? { multiSelect: true }
				: {}),
		});
	});
	return {
		questions,
		questionIds,
		questionOptionIds,
		...(reqEntry?.type ? { interactionType: reqEntry.type } : {}),
	};
}

/** 合并 mainTrajectoryUpdate.waitingSteps 与投影中的待交互步骤 */
export function collectAgyWaitingCandidates(
	rawWaiting: unknown,
	projection?: {
		getStep(stepIndex: number): AgyRawStep | undefined;
		getWaitingSteps(): Array<{ stepIndex: number; step: AgyRawStep }>;
	},
): Array<{ step: Record<string, unknown>; stepIndex?: number }> {
	const waiting = Array.isArray(rawWaiting) ? rawWaiting : [];
	const candidates: Array<{ step: Record<string, unknown>; stepIndex?: number }> = [];
	waiting.forEach((rawItem, index) => {
		if (typeof rawItem === "number" && Number.isInteger(rawItem) && rawItem >= 0) {
			const mapped = projection?.getStep(rawItem);
			if (mapped) candidates.push({ step: mapped, stepIndex: rawItem });
			return;
		}
		const record = readAgyRecord(rawItem);
		if (!record) return;
		const nestedStep = readAgyRecord(record.step);
		const step = nestedStep ?? record;
		const explicitIdx =
			typeof record.stepIndex === "number" && Number.isInteger(record.stepIndex)
				? record.stepIndex
				: typeof step.stepIndex === "number" && Number.isInteger(step.stepIndex)
					? step.stepIndex
					: undefined;
		candidates.push({ step, stepIndex: explicitIdx ?? index });
	});
	if (projection) {
		for (const item of projection.getWaitingSteps()) {
			candidates.push({ step: item.step, stepIndex: item.stepIndex });
		}
	}
	return candidates;
}

/** 构造符合 CascadeUserInteraction proto 的工具审批应答体 */
export function buildAgyApprovalInteractionPayload(
	entry: AgyPendingInteractionMeta,
	trajectoryId: string,
	decision: "approve" | "edit" | "deny",
	editedParams?: Record<string, unknown>,
): Record<string, unknown> {
	const stepIndex = entry.stepIndex ?? 0;
	const confirm = decision !== "deny";
	const base: Record<string, unknown> = { trajectoryId, stepIndex };
	if (entry.interactionType === "runCommand") {
		const editedCmd =
			typeof editedParams?.commandLine === "string"
				? editedParams.commandLine
				: typeof editedParams?.CommandLine === "string"
					? editedParams.CommandLine
					: undefined;
		base.runCommand = {
			confirm,
			...(entry.proposedCommandLine ? { proposedCommandLine: entry.proposedCommandLine } : {}),
			...(editedCmd
				? { submittedCommandLine: editedCmd }
				: entry.proposedCommandLine
					? { submittedCommandLine: entry.proposedCommandLine }
					: {}),
		};
	} else if (entry.interactionType === "filePermission") {
		base.filePermission = {
			allow: confirm,
			...(entry.absolutePathUri ? { absolutePathUri: entry.absolutePathUri } : {}),
		};
	} else if (entry.interactionType === "mcp") {
		base.mcp = { confirm };
	} else if (entry.interactionType === "permission") {
		base.permission = { allow: confirm };
	} else if (entry.interactionType === "deploy") {
		const payload = entry.interactionPayload;
		const deployTarget = editedParams?.deployTarget ?? payload?.deployTarget ?? payload?.deploy_target;
		const subdomain = editedParams?.subdomain ?? payload?.subdomain;
		base.deploy = {
			cancel: !confirm,
			...(deployTarget !== undefined ? { deployTarget } : {}),
			...(typeof subdomain === "string" && subdomain ? { subdomain } : {}),
		};
	} else if (
		entry.interactionType === "openBrowserUrl" ||
		entry.interactionType === "browserAction" ||
		entry.interactionType === "readUrlContent" ||
		entry.interactionType === "clickBrowserPixel" ||
		entry.interactionType === "captureBrowserScreenshot" ||
		entry.interactionType === "executeBrowserJavascript" ||
		entry.interactionType === "openBrowserSetup" ||
		entry.interactionType === "confirmBrowserSetup" ||
		entry.interactionType === "sendCommandInput" ||
		entry.interactionType === "runExtensionCode"
	) {
		base[entry.interactionType] = { confirm };
	} else {
		base.approvalInteraction = { confirm };
	}
	return base;
}

/** 构造符合 CascadeUserInteraction proto 的交互提问应答体 */
export function buildAgyQuestionInteractionPayload(
	entry: AgyPendingInteractionMeta,
	trajectoryId: string,
	answers: QuestionAnswer[],
	cancelled?: boolean,
): Record<string, unknown> {
	const stepIndex = entry.stepIndex ?? 0;
	const qIds = entry.questionIds ?? [];
	const qOptMaps = entry.questionOptionIds ?? [];
	if (entry.interactionType === "elicitation") {
		const content: Record<string, unknown> = {};
		qIds.forEach((qId, idx) => {
			const ans = answers.find((a) => a.id === qId) ?? answers[idx];
			const rawSelected = Array.isArray(ans?.selected) ? ans.selected : [];
			const values = [...rawSelected];
			if (typeof ans?.custom === "string" && ans.custom.trim()) values.push(ans.custom.trim());
			if (values.length === 1) content[qId] = values[0];
			else if (values.length > 1) content[qId] = values;
		});
		return {
			trajectoryId,
			stepIndex,
			elicitation: {
				action: cancelled ? "cancel" : "accept",
				...(Object.keys(content).length > 0 ? { contentJson: JSON.stringify(content) } : {}),
			},
		};
	}
	const responses = qIds.map((qId, idx) => {
		const ans = answers.find((a) => a.id === qId) ?? answers[idx];
		const rawSelected = Array.isArray(ans?.selected) ? ans.selected : [];
		const optMap = qOptMaps[idx] ?? [];
		const selectedOptionIds: string[] = [];
		const unmatched: string[] = [];
		for (const item of rawSelected) {
			const matched = optMap.find((o) => o.id === item || o.label === item);
			if (matched) selectedOptionIds.push(matched.id);
			else if (item) unmatched.push(item);
		}
		const writeInParts = [...unmatched];
		if (typeof ans?.custom === "string" && ans.custom.trim()) {
			writeInParts.push(ans.custom.trim());
		}
		const writeInResponse = writeInParts.join("\n").trim();
		return {
			selectedOptionIds,
			...(writeInResponse ? { writeInResponse } : {}),
			skipped: !ans || (selectedOptionIds.length === 0 && !writeInResponse),
		};
	});
	return {
		trajectoryId,
		stepIndex,
		askQuestion: cancelled ? { cancelled: true } : { cancelled: false, responses },
	};
}
