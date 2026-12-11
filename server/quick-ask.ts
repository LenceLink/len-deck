import type { Express, Request, Response } from "express";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { runWithRawFetch } from "./raw-fetch.js";
import type { QuickAskMessage, QuickAskStreamEvent } from "./protocol.js";
import { isQuickAskModel, normalizeQuickAskSettings, type QuickAskSettings } from "./quick-ask-settings.js";
import { modelSessionId } from "./model-session.js";
import { filterEnabledModels, isProviderDisabled } from "./model-resolver.js";
import { wrapModelRuntimeWithProviderGuard } from "./model-provider-guard.js";
import {
	MAX_QUICK_ASK_ATTACHMENTS,
	MAX_QUICK_ASK_TOTAL_IMAGE_BYTES,
	QuickAskError,
	parseQuickAskAttachment,
	quickAskAttachmentText,
	parseQuickAskContextRequest,
	resolveQuickAskContext,
	QUICK_ASK_CONTEXT_TIMEOUT_MS,
	type QuickAskContextDependencies,
} from "./quick-ask-context.js";

export const MAX_QUICK_ASK_TEXT_LENGTH = 65_536;
export const MAX_QUICK_ASK_MESSAGES = 100;
export const QUICK_ASK_TIMEOUT_MS = 120_000;

type QuickAskAction = "ask" | "explain" | "translate";
type QuickAskRequest = { messages: QuickAskMessage[]; fallbackModel?: string; action?: QuickAskAction };
export function parseQuickAskRequest(body: unknown): QuickAskRequest {
	if (!body || typeof body !== "object" || Array.isArray(body)) throw new QuickAskError(400, "Expected an object");
	const value = body as Record<string, unknown>;
	if (Object.keys(value).some((key) => key !== "messages" && key !== "fallbackModel" && key !== "action"))
		throw new QuickAskError(400, "Unexpected request field");
	if (!Array.isArray(value.messages) || !value.messages.length) throw new QuickAskError(400, "messages is required");
	if (value.messages.length > MAX_QUICK_ASK_MESSAGES) throw new QuickAskError(413, "Too many messages");
	let length = 0;
	let attachmentCount = 0;
	let imageBytes = 0;
	const messages = value.messages.map((item): QuickAskMessage => {
		if (!item || typeof item !== "object" || Array.isArray(item)) throw new QuickAskError(400, "Invalid message");
		if (
			Object.keys(item).some((key) => key !== "role" && key !== "content" && key !== "attachments") ||
			(item.role !== "user" && item.role !== "assistant") ||
			typeof item.content !== "string" ||
			!item.content.trim()
		)
			throw new QuickAskError(400, "Messages require a user/assistant role and non-empty content");
		length += item.content.length;
		let attachments: QuickAskMessage["attachments"];
		if (item.attachments !== undefined) {
			if (item.role !== "user" || !Array.isArray(item.attachments))
				throw new QuickAskError(400, "Only user messages can contain an attachments array");
			attachmentCount += item.attachments.length;
			if (attachmentCount > MAX_QUICK_ASK_ATTACHMENTS)
				throw new QuickAskError(413, "Too many attachments (maximum 8 per topic)");
			const parsedAttachments: NonNullable<QuickAskMessage["attachments"]> =
				item.attachments.map(parseQuickAskAttachment);
			attachments = parsedAttachments;
			for (const attachment of parsedAttachments) {
				length += quickAskAttachmentText(attachment).length;
				if (attachment.image) imageBytes += Buffer.byteLength(attachment.image.data, "base64");
			}
			if (imageBytes > MAX_QUICK_ASK_TOTAL_IMAGE_BYTES)
				throw new QuickAskError(413, "Images exceed the total 6 MiB budget");
		}
		return { role: item.role, content: item.content, ...(attachments ? { attachments } : {}) };
	});
	if (length > MAX_QUICK_ASK_TEXT_LENGTH) throw new QuickAskError(413, "Messages are too long");
	if (
		messages[0].role !== "user" ||
		messages.at(-1)?.role !== "user" ||
		messages.some((message, index) => index > 0 && messages[index - 1].role === message.role)
	)
		throw new QuickAskError(400, "Messages must alternate user/assistant and end with a user question");
	if (value.fallbackModel !== undefined && !isQuickAskModel(value.fallbackModel))
		throw new QuickAskError(400, "fallbackModel must be provider/id");
	if (
		value.action !== undefined &&
		value.action !== "ask" &&
		value.action !== "explain" &&
		value.action !== "translate"
	)
		throw new QuickAskError(400, "Invalid action");
	return {
		messages,
		...(value.fallbackModel !== undefined ? { fallbackModel: value.fallbackModel as string } : {}),
		...(value.action !== undefined ? { action: value.action as QuickAskAction } : {}),
	};
}

interface Dependencies {
	getSettings: () => Partial<QuickAskSettings>;
	getRuntime: (signal: AbortSignal) => Promise<ModelRuntime>;
	timeoutMs?: number;
	context?: QuickAskContextDependencies;
	contextTimeoutMs?: number;
	listAgyAcpModels?: (signal: AbortSignal) => Promise<Array<{ provider: string; id: string; label: string }>>;
	completeWithAgyAcp?: (
		request: QuickAskRequest,
		settings: QuickAskSettings,
		spec: string,
		signal: AbortSignal,
		emit?: (event: QuickAskStreamEvent) => void,
	) => Promise<{ text: string; thinking?: string; model: string; usage?: Record<string, unknown> }>;
}

async function complete(
	request: QuickAskRequest,
	settings: QuickAskSettings,
	runtime: ModelRuntime,
	signal: AbortSignal,
	emit?: (event: QuickAskStreamEvent) => void,
	deps?: Dependencies,
) {
	signal.throwIfAborted();
	const spec = settings.quickAskModel ?? request.fallbackModel;
	const slash = spec?.indexOf("/") ?? -1;
	const specProvider = slash > 0 ? spec!.slice(0, slash) : "";
	const isAgySpec = specProvider === "agy-acp" || specProvider === "agy";
	if (isAgySpec && deps?.completeWithAgyAcp) {
		return deps.completeWithAgyAcp(request, settings, spec!, signal, emit);
	}
	let model =
		spec && !(specProvider && isProviderDisabled(specProvider))
			? runtime.getModel(spec.slice(0, slash), spec.slice(slash + 1))
			: undefined;
	if (!model && !settings.quickAskModel) {
		if (deps?.completeWithAgyAcp) {
			return deps.completeWithAgyAcp(request, settings, spec ?? "agy-acp/default", signal, emit);
		}
		model = filterEnabledModels(await runtime.getAvailable(undefined, { signal }))[0];
	}
	signal.throwIfAborted();
	if (!model)
		throw new QuickAskError(
			400,
			settings.quickAskModel ? `Model not found: ${settings.quickAskModel}` : "No available model",
		);
	if (
		request.messages.some((message) => message.attachments?.some((attachment) => attachment.image)) &&
		!model.input?.includes("image")
	)
		throw new QuickAskError(
			400,
			`Model ${model.provider}/${model.id} does not support image references; choose an image-capable model`,
		);
	type Messages = Parameters<ModelRuntime["completeSimple"]>[1]["messages"];
	const messages: Messages = request.messages.map((message) =>
		message.role === "user"
			? {
					role: "user",
					content: [
						{ type: "text", text: message.content },
						...(message.attachments ?? []).flatMap(
							(
								attachment,
							): Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> => [
								{ type: "text", text: quickAskAttachmentText(attachment) },
								...(attachment.image ? [{ type: "image" as const, ...attachment.image }] : []),
							],
						),
					],
					timestamp: Date.now(),
				}
			: {
					role: "assistant",
					content: [{ type: "text", text: message.content }],
					timestamp: Date.now(),
					api: model.api,
					provider: model.provider,
					model: model.id,
					stopReason: "stop",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
	);
	const context = {
		messages,
		...(settings.quickAskSystemPrompt ? { systemPrompt: settings.quickAskSystemPrompt } : {}),
	};
	const options = {
		...(settings.quickAskThinking !== "off" ? { reasoning: settings.quickAskThinking } : {}),
		signal,
		maxTokens: 4096,
		// Keep one provider session per popup topic: relay gateways reject requests without it.
		sessionId: modelSessionId(request.messages[0]?.content),
	};
	let result: Awaited<ReturnType<ModelRuntime["completeSimple"]>> | undefined;
	if (emit) {
		emit({ type: "start", model: `${model.provider}/${model.id}` });
		let lastTextIndex: number | undefined;
		await runWithRawFetch(async () => {
			for await (const event of runtime.streamSimple(model, context, options)) {
				signal.throwIfAborted();
				if (event.type === "text_delta") {
					if (lastTextIndex !== undefined && lastTextIndex !== event.contentIndex) emit({ type: "delta", text: "\n" });
					lastTextIndex = event.contentIndex;
					emit({ type: "delta", text: event.delta });
				} else if (event.type === "done") {
					result = event.message;
				} else if (event.type === "error") {
					throw new QuickAskError(502, event.error.errorMessage || "Model completion failed");
				}
			}
		});
		if (!result) throw new QuickAskError(502, "Model stream ended before completion");
	} else {
		result = await runWithRawFetch(() => runtime.completeSimple(model, context, options));
	}
	signal.throwIfAborted();
	if (result.stopReason === "error" || result.stopReason === "aborted")
		throw new QuickAskError(502, result.errorMessage || "Model completion failed");
	const text = result.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
	if (!text) throw new QuickAskError(502, "Model returned no answer");
	return { text, model: `${model.provider}/${model.id}` };
}

async function respondWithCancellation(
	req: Request,
	res: Response,
	deps: Pick<Dependencies, "timeoutMs">,
	operation: (signal: AbortSignal, emit?: (event: QuickAskStreamEvent) => void) => Promise<unknown>,
	streaming = false,
): Promise<void> {
	const controller = new AbortController();
	const onDisconnect = () => {
		if (!res.writableEnded) controller.abort(new QuickAskError(499, "Request cancelled"));
	};
	req.once("aborted", onDisconnect);
	res.once("close", onDisconnect);
	let rejectAbort!: (error: unknown) => void;
	const interrupted = new Promise<never>((_resolve, reject) => {
		rejectAbort = reject;
	});
	const onAbort = () => rejectAbort(controller.signal.reason);
	controller.signal.addEventListener("abort", onAbort, { once: true });
	const timer = setTimeout(
		() => controller.abort(new QuickAskError(504, "Quick ask timed out")),
		deps.timeoutMs ?? QUICK_ASK_TIMEOUT_MS,
	);
	timer.unref();
	const emit = streaming
		? (event: QuickAskStreamEvent) => {
				controller.signal.throwIfAborted();
				if (res.destroyed || res.writableEnded) return;
				if (!res.headersSent) {
					res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
					res.setHeader("Cache-Control", "no-store, no-transform");
					res.setHeader("X-Accel-Buffering", "no");
					res.flushHeaders();
				}
				res.write(`${JSON.stringify(event)}\n`);
			}
		: undefined;
	try {
		const result = await Promise.race([operation(controller.signal, emit), interrupted]);
		if (!res.destroyed && !res.writableEnded) {
			if (emit) res.end();
			else res.json(result);
		}
	} catch (error) {
		if (!res.destroyed && !res.writableEnded) {
			const message = error instanceof Error ? error.message : "Quick ask failed";
			if (res.headersSent)
				res.end(`${JSON.stringify({ type: "error", error: message } satisfies QuickAskStreamEvent)}\n`);
			else res.status(error instanceof QuickAskError ? error.status : 502).json({ error: message });
		}
	} finally {
		clearTimeout(timer);
		req.off("aborted", onDisconnect);
		res.off("close", onDisconnect);
		controller.signal.removeEventListener("abort", onAbort);
	}
}

/**
 * 同名模型去歧义：如 `cn:hy4flash` 与 `cn:hy4flash-free` 的 name 都叫「Hy4 flash」，
 * 仅显示 name 时下拉里会出现无法区分的重复项。对重名的 label 追加真实 id（还原
 * 「上游前缀 / -free 后缀」等差异）；若跨 provider 复用相同 id 仍重名，再补上 provider/id。
 * 唯一的 label 保持原样，避免列表被技术标识污染。
 */
function disambiguateModelLabels(
	models: Array<{ provider: string; id: string; label: string }>,
): Array<{ provider: string; id: string; label: string }> {
	const countByLabel = new Map<string, number>();
	for (const m of models) countByLabel.set(m.label, (countByLabel.get(m.label) ?? 0) + 1);
	// 第一层：同名 label 追加 id
	const staged = models.map((m) => ({
		model: m,
		display: (countByLabel.get(m.label) ?? 0) > 1 ? `${m.label} (${m.id})` : m.label,
	}));
	// 第二层：仍重名（跨 provider 同 id）时追加 provider/id 完整标识
	const countByDisplay = new Map<string, number>();
	for (const s of staged) countByDisplay.set(s.display, (countByDisplay.get(s.display) ?? 0) + 1);
	return staged.map(({ model: m, display }) => ({
		provider: m.provider,
		id: m.id,
		label: (countByDisplay.get(display) ?? 0) > 1 ? `${m.label} (${m.provider}/${m.id})` : display,
	}));
}

export function registerQuickAskRoutes(app: Express, deps: Dependencies): void {
	app.post("/api/quick-ask/context", async (req, res) => {
		let request: ReturnType<typeof parseQuickAskContextRequest>;
		try {
			request = parseQuickAskContextRequest(req.body);
		} catch (error) {
			res.status(error instanceof QuickAskError ? error.status : 400).json({ error: (error as Error).message });
			return;
		}
		await respondWithCancellation(
			req,
			res,
			{ timeoutMs: deps.contextTimeoutMs ?? QUICK_ASK_CONTEXT_TIMEOUT_MS },
			async (signal) => {
				if (!deps.context) throw new QuickAskError(503, "Reference snapshots are unavailable");
				const settings = normalizeQuickAskSettings(deps.getSettings());
				const scope =
					request.scope ??
					(request.source.kind === "conversation"
						? settings.quickAskConversationScope
						: request.source.kind === "directory"
							? settings.quickAskFolderScope
							: undefined);
				return { attachment: await resolveQuickAskContext({ ...request, scope }, deps.context, signal) };
			},
		);
	});
	app.get("/api/quick-ask/models", async (req, res) => {
		await respondWithCancellation(req, res, deps, async (signal) => {
			const acpModels = deps.listAgyAcpModels ? await deps.listAgyAcpModels(signal).catch(() => []) : [];
			signal.throwIfAborted();
			const runtime = await deps.getRuntime(signal);
			signal.throwIfAborted();
			const available = filterEnabledModels(await runtime.getAvailable(undefined, { signal }));
			signal.throwIfAborted();
			const runtimeModels = available.map((model) => ({
				provider: model.provider,
				id: model.id,
				label: model.name || model.id,
			}));
			return {
				models: disambiguateModelLabels([...acpModels, ...runtimeModels]),
			};
		});
	});
	app.post("/api/quick-ask/translate", async (req, res) => {
		const body = req.body as Record<string, unknown> | undefined;
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			res.status(400).json({ error: "Expected an object" });
			return;
		}
		const text = typeof body.text === "string" ? body.text.trim() : "";
		if (!text) {
			res.status(400).json({ error: "text is required" });
			return;
		}
		if (text.length > MAX_QUICK_ASK_TEXT_LENGTH) {
			res.status(413).json({ error: "Text is too long" });
			return;
		}
		const rawFallback = body.fallbackModel;
		const validFallback =
			rawFallback !== undefined && isQuickAskModel(rawFallback) ? (rawFallback as string) : undefined;
		await respondWithCancellation(
			req,
			res,
			deps,
			async (signal) => {
				const settings = normalizeQuickAskSettings(deps.getSettings());
				const effectiveModel = settings.quickAskTranslateModel ?? settings.quickAskModel;
				if (!effectiveModel && rawFallback !== undefined && !validFallback) {
					throw new QuickAskError(400, "fallbackModel must be provider/id");
				}
				const effectiveSettings: QuickAskSettings = {
					...settings,
					quickAskModel: effectiveModel,
					quickAskThinking: settings.quickAskTranslateThinking,
					quickAskSystemPrompt:
						"你是准确的技术翻译器。请将用户给出的模型思考摘要翻译为自然、简洁的简体中文。保留文件路径、代码标识符、命令、URL 和报错原文不变，只输出译文，不要附加解释。",
				};
				const request: QuickAskRequest = {
					messages: [{ role: "user", content: text }],
					...(validFallback !== undefined ? { fallbackModel: validFallback } : {}),
				};
				return await complete(request, effectiveSettings, await deps.getRuntime(signal), signal, undefined, deps);
			},
			false,
		);
	});
	app.post("/api/quick-ask", async (req, res) => {
		let request: QuickAskRequest;
		try {
			request = parseQuickAskRequest(req.body);
		} catch (error) {
			res.status(error instanceof QuickAskError ? error.status : 400).json({ error: (error as Error).message });
			return;
		}
		await respondWithCancellation(
			req,
			res,
			deps,
			async (signal, emit) => {
				const settings = normalizeQuickAskSettings(deps.getSettings());
				const effectiveSettings: QuickAskSettings =
					request.action === "translate"
						? {
								...settings,
								quickAskModel: settings.quickAskTranslateModel ?? settings.quickAskModel,
								quickAskThinking: settings.quickAskTranslateThinking,
							}
						: settings;
				const result = await complete(request, effectiveSettings, await deps.getRuntime(signal), signal, emit, deps);
				emit?.({ type: "done", ...result });
				return result;
			},
			req.accepts("application/x-ndjson") === "application/x-ndjson" &&
				req.get("Accept")?.includes("application/x-ndjson") === true,
		);
	});
}

export async function createQuickAskRuntime(agentDir: string, signal?: AbortSignal): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		signal,
	});
	// 已关闭服务商的模型一律不许连出去（随手问也走真实请求）。
	wrapModelRuntimeWithProviderGuard(runtime, agentDir);
	return runtime;
}
