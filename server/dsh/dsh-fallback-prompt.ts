/**
 * DSH 引擎在服务端提示词尚未拉到时的兜底提示词分段构造。
 * 纯函数：只吃调用方传入的最小上下文，不依赖 DshClientSession 实例，
 * 以便单测与复用方在不做会话的情况下验证拼装结果。
 */

export interface DshFallbackPromptInput {
	/** 工作目录，仅用于 persona 前缀 */
	cwd: string;
	/** "replace" 时 persona 整体替换为自定义提示词，否则自定义段落另行追加 */
	promptMode: "append" | "replace";
	/** 用户自定义系统提示词 */
	customSystemPrompt: string;
	/** Marker 服务给出的追加指引文本（调用方已 trim） */
	markerGuidance: string;
}

export interface PromptSection {
	name: string;
	text: string;
	chars: number;
}

/** 构造兜底提示词分段；分段名与正式提示词保持一致，便于 promptSourceDefaults 对齐 */
export function buildDshFallbackPromptSections(input: DshFallbackPromptInput): PromptSection[] {
	const identity = "You are a helpful AI assistant.";
	const custom = input.customSystemPrompt.trim();
	const markerGuidance = input.markerGuidance.trim();
	const effectiveCustom = [custom, markerGuidance].filter(Boolean).join("\n\n");
	const sections: PromptSection[] = [{ name: "harness:identity", text: identity, chars: identity.length }];
	if (input.promptMode === "replace") {
		const persona = effectiveCustom || `You are a helpful AI assistant. Your working directory is ${input.cwd}.`;
		sections.push({ name: "deployment:persona-prefix", text: persona, chars: persona.length });
	} else {
		const persona = `You are a helpful AI assistant. Your working directory is ${input.cwd}.`;
		sections.push({ name: "deployment:persona-prefix", text: persona, chars: persona.length });
		if (effectiveCustom) {
			sections.push({ name: "pi-webui:custom-prompt", text: effectiveCustom, chars: effectiveCustom.length });
		}
	}
	return sections;
}

/** 兜底系统提示词全文：非空分段以空行拼接 */
export function buildDshFallbackSystemPrompt(input: DshFallbackPromptInput): string {
	return buildDshFallbackPromptSections(input)
		.map((s) => s.text)
		.filter(Boolean)
		.join("\n\n");
}

/** 兜底的 promptSourceDefaults：分段名 → 文本 */
export function buildDshFallbackPromptSourceDefaults(input: DshFallbackPromptInput): Record<string, string> {
	const defs: Record<string, string> = {};
	for (const s of buildDshFallbackPromptSections(input)) {
		defs[s.name] = s.text;
	}
	return defs;
}
