import type { PromptAttachment, UiQuestion } from "../../protocol.js";
import type { QuestionResult } from "../../pending-question.js";
import type { AgentEventSink, AgentTurnUsage } from "../driver-base.js";
import { decodeInlineImage, describeCliAttachment } from "../../domains/attachments.js";
import { toAcpMcpServers } from "../engine-mcp.js";
import type {
	AcpContentBlock,
	AcpElicitationCreateParams,
	AcpElicitationResult,
	AcpPermissionOption,
	AcpPermissionOutcome,
	AcpPermissionRequestParams,
	AcpUsagePayload,
} from "./types.js";

export { toAcpMcpServers };

export interface BuildAcpPromptOptions {
	/** Prepended on the first turn of a session when non-empty. */
	systemPromptAppendix?: string;
	/** Whether the current turn already belongs to an existing session. */
	hasExistingSession?: boolean;
	/** Human-readable driver label for image validation errors. */
	driverLabel?: string;
}

/**
 * Builds ACP `session/prompt` content blocks from prompt text and Keel attachments.
 * Inline images are emitted as native ACP `image` blocks; non-image attachments are
 * appended to the leading text block via `describeCliAttachment`.
 */
export function buildAcpPromptContent(
	prompt: string,
	attachments: readonly PromptAttachment[] | undefined,
	options: BuildAcpPromptOptions = {},
): AcpContentBlock[] {
	const input =
		!options.hasExistingSession && options.systemPromptAppendix
			? `${options.systemPromptAppendix}\n\n${prompt}`
			: prompt;
	const textBlock: { type: "text"; text: string } = { type: "text", text: input };
	const content: AcpContentBlock[] = [textBlock];
	const label = options.driverLabel ?? "ACP";

	for (const attachment of attachments ?? []) {
		if (attachment.imageData && !attachment.fileData && !attachment.uploadPath) {
			const image = decodeInlineImage(attachment);
			if (!image) throw new Error(`Unsupported ${label} image format`);
			content.push({ type: "image", data: image.data, mimeType: image.mimeType });
			continue;
		}
		const note = describeCliAttachment(attachment);
		if (note) textBlock.text += `\n${note}`;
	}
	return content;
}

interface NormalizedOption {
	label: string;
	value: unknown;
	description?: string;
	preview?: string;
}

const CLAUDE_OPTION_META_KEY = "_claude/askUserQuestionOption";

function extractOptionPreview(option: any): string | undefined {
	const metaPreview = option?._meta?.[CLAUDE_OPTION_META_KEY]?.preview;
	if (typeof metaPreview === "string" && metaPreview) return metaPreview;
	if (typeof option?.preview === "string" && option.preview) return option.preview;
	return undefined;
}

function extractSchemaOptions(property: Record<string, any>): NormalizedOption[] {
	const choices = Array.isArray(property.oneOf)
		? property.oneOf
		: Array.isArray(property.anyOf)
			? property.anyOf
			: Array.isArray(property.items?.oneOf)
				? property.items.oneOf
				: Array.isArray(property.items?.anyOf)
					? property.items.anyOf
					: undefined;
	if (Array.isArray(choices)) {
		return choices
			.filter((option: any) => typeof option?.title === "string")
			.map((option: any) => {
				const preview = extractOptionPreview(option);
				return {
					label: option.title as string,
					value: option.const !== undefined ? option.const : option.title,
					...(typeof option.description === "string" ? { description: option.description } : {}),
					...(preview ? { preview } : {}),
				};
			});
	}
	const enumValues = Array.isArray(property.enum) ? property.enum : property.items?.enum;
	if (Array.isArray(enumValues)) {
		const enumNames: unknown[] = Array.isArray(property.enumNames)
			? property.enumNames
			: Array.isArray(property.items?.enumNames)
				? property.items.enumNames
				: [];
		return enumValues
			.filter((value: unknown) => value !== undefined && value !== null)
			.map((value: unknown, index: number) => ({
				label: typeof enumNames[index] === "string" ? (enumNames[index] as string) : String(value),
				value,
			}));
	}
	return [];
}

const CODEX_OTHER_OPTION_LABEL = "None of the above";
const CODEX_OTHER_OPTION_DESC = "Provide a different answer in the note field.";

function isCodexNoteProperty(property: unknown): property is Record<string, any> {
	return Boolean(property && typeof property === "object" && (property as any)._meta?.codex?.role === "user_note");
}

function isClaudeCustomProperty(id: string, properties: Record<string, any>): boolean {
	if (!id.endsWith("_custom")) return false;
	const baseId = id.slice(0, -"_custom".length);
	return Boolean(baseId && baseId in properties);
}

function isCodexSyntheticOtherOption(property: Record<string, any>, option: NormalizedOption): boolean {
	return (
		property?._meta?.codex?.isOther === true &&
		option.label === CODEX_OTHER_OPTION_LABEL &&
		option.value === CODEX_OTHER_OPTION_LABEL &&
		option.description === CODEX_OTHER_OPTION_DESC
	);
}

function findCompanionNoteKey(questionId: string, properties: Record<string, any>): string | undefined {
	for (const [key, prop] of Object.entries(properties)) {
		if (isCodexNoteProperty(prop) && prop._meta?.codex?.questionId === questionId) return key;
	}
	const customKey = `${questionId}_custom`;
	if (customKey in properties) return customKey;
	const otherKey = `${questionId}_other`;
	if (otherKey in properties) return otherKey;
	return undefined;
}

/**
 * Converts an ACP `elicitation/create` JSON Schema (`requestedSchema`) into Keel `UiQuestion[]`.
 * Supports `oneOf`/`anyOf`, `enum`/`enumNames`, `items.oneOf`/`items.anyOf`/`items.enum` (multi-select),
 * option `preview` metadata (Claude), freeform string properties, companion `<id>_other` (Agy) /
 * `<id>_custom` (Claude) / Codex `_note` freeform fields, and strips Codex's synthetic
 * "None of the above" fallback choice when Keel's freeform input handles it.
 */
export function questionsFromAcpElicitation(schema: Record<string, any>, message?: string): UiQuestion[] {
	const properties = schema?.properties;
	if (!properties || typeof properties !== "object") return [];
	const entries = Object.entries(properties as Record<string, any>).filter(
		([id, value]) =>
			!id.endsWith("_other") &&
			!isClaudeCustomProperty(id, properties) &&
			Boolean(value && typeof value === "object") &&
			!isCodexNoteProperty(value),
	);
	const single = entries.length === 1;
	const trimmedMessage = typeof message === "string" ? message.trim() : "";
	const questions: UiQuestion[] = [];
	for (const [id, value] of entries) {
		const options = extractSchemaOptions(value).filter((option) => !isCodexSyntheticOtherOption(value, option));
		const multiSelect =
			value.type === "array" ||
			Array.isArray(value.items?.oneOf) ||
			Array.isArray(value.items?.anyOf) ||
			Array.isArray(value.items?.enum);
		const isClaudeShape = `${id}_custom` in properties;
		const title = typeof value.title === "string" && value.title.trim() ? value.title.trim() : "";
		const description =
			typeof value.description === "string" && value.description.trim() ? value.description.trim() : "";
		let questionText: string;
		let header: string | undefined;
		let detail: string | undefined;
		if (isClaudeShape) {
			if (single && !description && trimmedMessage) {
				questionText = trimmedMessage;
				header = title || undefined;
			} else if (description) {
				questionText = description;
				header = title || undefined;
			} else {
				questionText = title || trimmedMessage || id;
			}
		} else {
			questionText = title || (single && trimmedMessage ? trimmedMessage : id);
			detail = description || undefined;
		}
		questions.push({
			id,
			question: questionText,
			...(header ? { header } : {}),
			...(detail ? { detail } : {}),
			options: options.map(({ label, description: optDesc, preview }) => ({
				label,
				...(optDesc ? { description: optDesc } : {}),
				...(preview ? { preview } : {}),
			})),
			...(multiSelect ? { multiSelect: true } : {}),
		});
	}
	return questions;
}

/** Maps a Keel `QuestionResult` back into an ACP `elicitation/create` `content` object. */
export function acpElicitationContent(
	questions: readonly UiQuestion[],
	schema: Record<string, any>,
	result: QuestionResult,
): Record<string, unknown> {
	if (result === null || (typeof result === "object" && !Array.isArray(result))) return {};
	const content: Record<string, unknown> = {};
	const properties = (schema?.properties ?? {}) as Record<string, any>;
	for (const question of questions) {
		const answer = result.find((item) => item.id === question.id);
		if (!answer) continue;
		const property = properties[question.id];
		const options = property && typeof property === "object" ? extractSchemaOptions(property) : [];
		const selected = answer.selected
			.map((label) => options.find((option) => option.label === label)?.value)
			.filter((value: unknown) => value !== undefined);
		const custom = answer.custom?.trim() ?? "";
		if (selected.length > 0) {
			content[question.id] = question.multiSelect ? selected : selected[0];
		} else if (options.length === 0 && custom) {
			content[question.id] = custom;
			continue;
		} else if (
			custom &&
			property &&
			typeof property === "object" &&
			options.some((option) => isCodexSyntheticOtherOption(property, option))
		) {
			content[question.id] = CODEX_OTHER_OPTION_LABEL;
		}
		if (custom) {
			const noteKey = findCompanionNoteKey(question.id, properties);
			if (noteKey) {
				content[noteKey] = custom;
			} else if (options.length > 0) {
				content[`${question.id}_other`] = custom;
			} else if (!(question.id in content)) {
				content[question.id] = custom;
			}
		}
	}
	return content;
}

/** Formats Keel questionnaire answers as a plain-text follow-up reply for async elicitations. */
export function formatAcpQuestionAnswersText(questions: readonly UiQuestion[], result: QuestionResult): string {
	if (result === null || (typeof result === "object" && !Array.isArray(result))) return "";
	const blocks: string[] = [];
	for (const question of questions) {
		const answer = result.find((item) => item.id === question.id);
		if (!answer) continue;
		const parts = answer.selected.filter((label) => typeof label === "string" && label.trim().length > 0);
		if (answer.custom?.trim()) parts.push(answer.custom.trim());
		if (parts.length === 0) continue;
		blocks.push(`> ${question.question}\n\n${parts.join("\n\n")}`);
	}
	return blocks.join("\n\n");
}

/** Collects user answers for an ACP `elicitation/create` request via `sink.onAskUserQuestions`. */
export async function askAcpElicitationQuestions(
	params: AcpElicitationCreateParams,
	sink: AgentEventSink,
	controller: AbortController,
): Promise<{ questions: UiQuestion[]; schema: Record<string, any>; result: QuestionResult }> {
	const schema = params.requestedSchema ?? {};
	const questions = questionsFromAcpElicitation(schema, params.message);
	let result: QuestionResult = null;
	if (typeof sink.onAskUserQuestions === "function" && questions.length > 0 && !controller.signal.aborted) {
		result = await new Promise<QuestionResult>((resolve) => {
			const done = (value: QuestionResult) => {
				controller.signal.removeEventListener("abort", abort);
				resolve(value);
			};
			const abort = () => done(null);
			controller.signal.addEventListener("abort", abort, { once: true });
			void sink.onAskUserQuestions!(questions, controller.signal).then(done, () => done(null));
		});
	}
	return { questions, schema, result };
}

/** Runs an ACP `elicitation/create` server request through `sink.onAskUserQuestions`. */
export async function handleAcpElicitationRequest(
	params: AcpElicitationCreateParams,
	sink: AgentEventSink,
	controller: AbortController,
): Promise<AcpElicitationResult> {
	const { questions, schema, result } = await askAcpElicitationQuestions(params, sink, controller);
	if (result === null || (typeof result === "object" && !Array.isArray(result))) {
		return { action: "cancel" };
	}
	return { action: "accept", content: acpElicitationContent(questions, schema, result) };
}

/** Extracts a tool name from an ACP `tool_call` or `tool_call_update` payload. */
export function extractAcpToolName(update: Record<string, any>): string {
	if (typeof update.name === "string" && update.name) return update.name;
	if (typeof update.title === "string" && update.title) return update.title;
	if (typeof update.kind === "string" && update.kind) return update.kind;
	return "tool";
}

/** Extracts tool arguments from an ACP `tool_call` or `tool_call_update` payload. */
export function extractAcpToolArgs(update: Record<string, any>): Record<string, unknown> {
	if (update.args && typeof update.args === "object" && !Array.isArray(update.args)) {
		return update.args as Record<string, unknown>;
	}
	if (update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput)) {
		return update.rawInput as Record<string, unknown>;
	}
	return {};
}

function renderAcpToolContentItem(item: any): string {
	if (!item || typeof item !== "object") return "";
	if (typeof item.content?.text === "string") return item.content.text;
	if (typeof item.text === "string") return item.text;
	if (item.type === "diff" && typeof item.path === "string") {
		const newText = typeof item.newText === "string" ? item.newText : "";
		return newText ? `[diff ${item.path}]\n${newText}` : `[diff ${item.path}]`;
	}
	if (item.type === "resource" && typeof item.resource?.text === "string") {
		return item.resource.text;
	}
	return "";
}

/** Extracts tool output / error fields from an ACP `tool_call_update` payload. */
export function extractAcpToolOutput(
	update: Record<string, any>,
	driverLabel = "ACP",
): { output?: string; error?: string } {
	const content = Array.isArray(update.content)
		? update.content.map(renderAcpToolContentItem).filter(Boolean).join("\n")
		: "";
	const output = content || (update.rawOutput !== undefined ? JSON.stringify(update.rawOutput) : update.output);
	return {
		...(output !== undefined ? { output: typeof output === "string" ? output : JSON.stringify(output) } : {}),
		...(update.status === "failed" || update.error
			? {
					error: String(update.error?.message ?? update.error ?? `${driverLabel} ${extractAcpToolName(update)} failed`),
				}
			: {}),
	};
}

/** Converts ACP `session/prompt` usage + optional `usage_update` window size into `AgentTurnUsage`. */
export function parseAcpUsage(
	resultUsage: AcpUsagePayload | undefined,
	contextWindow?: number,
	options?: { inputExcludesCached?: boolean },
): AgentTurnUsage | undefined {
	if (!resultUsage && !contextWindow) return undefined;
	const u = resultUsage ?? {};
	const cached = Number(u.cachedReadTokens ?? 0);
	const rawInput = Number(u.inputTokens ?? 0);
	const inputTokens = options?.inputExcludesCached ? Math.max(0, rawInput) : Math.max(0, rawInput - cached);
	const usage: AgentTurnUsage = {
		inputTokens,
		cacheReadTokens: cached,
		...(u.cachedWriteTokens ? { cacheWriteTokens: Number(u.cachedWriteTokens) } : {}),
		outputTokens: Number(u.outputTokens ?? 0),
		...(typeof u.totalTokens === "number" ? { contextTokens: u.totalTokens } : {}),
		...(contextWindow ? { contextWindow } : {}),
	};
	return usage;
}

/** Selects the best matching ACP permission option for an approve/deny decision. */
export function pickAcpPermissionOption(
	options: readonly AcpPermissionOption[] | undefined,
	decision: "approve" | "edit" | "deny",
): string | undefined {
	if (!Array.isArray(options) || options.length === 0) return undefined;
	if (decision === "deny") {
		for (const kind of ["reject_once", "reject_always"]) {
			const match = options.find((opt) => opt.kind === kind && typeof opt.optionId === "string" && opt.optionId);
			if (match) return match.optionId;
		}
		return undefined;
	}
	// 允许类决策仅选 allow_once 或通用 allow，禁止选 allow_always 污染永久权限
	const allowOnce = options.find(
		(opt) => opt.kind === "allow_once" && typeof opt.optionId === "string" && opt.optionId,
	);
	if (allowOnce) return allowOnce.optionId;
	const genericAllow = options.find((opt) => {
		if (typeof opt.optionId !== "string" || !opt.optionId) return false;
		const key = String(opt.kind || opt.optionId || "");
		return !/reject|deny|allow_always/i.test(key) && /(?:^|_)allow(?:_|$)/i.test(key);
	});
	return genericAllow?.optionId;
}

/** Formats an ACP `session/request_permission` response from a host approval decision. */
export function formatAcpPermissionResponse(
	params: AcpPermissionRequestParams,
	decision: "approve" | "edit" | "deny" | "cancel",
): { outcome: AcpPermissionOutcome } {
	if (decision === "cancel") return { outcome: { outcome: "cancelled" } };
	const optionId = pickAcpPermissionOption(params.options, decision);
	if (!optionId) return { outcome: { outcome: "cancelled" } };
	return { outcome: { outcome: "selected", optionId } };
}
