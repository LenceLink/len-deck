/**
 * 提示词模板 token / 估算的纯常量与纯函数（前后端共用单源）。
 * 仅允许放无副作用、无 Node 依赖的声明：前端静态首屏可直接打包，后端 server/prompt-composer.ts 重导出保持既有入口不变。
 */

/**
 * 内置默认提示词配置的来源顺序（= 设置面板的行顺序 = DEFAULT_PROMPT_TEMPLATE 的拼装顺序）。
 * 与出厂默认一致：人格 → 项目上下文 → 工具 → 行内标记引导 → 技能 → 工作目录 → 追加段 → 插件开发指南（默认停用）。
 */
export const PROMPT_TOKENS = ["soul", "context", "tools", "markers", "skills", "cwd", "append", "plugin_dev"] as const;

export const READONLY_PROMPT_SOURCES = ["tools", "markers", "plugin_dev", "context", "skills", "cwd"] as const;

export type PromptToken = (typeof PROMPT_TOKENS)[number];

export const DEFAULT_PROMPT_DISABLED: string[] = ["plugin_dev"];

export function isReadonlyPromptSource(token: string): boolean {
	return (READONLY_PROMPT_SOURCES as readonly string[]).includes(token);
}

/**
 * 已下线的历史来源：
 * - `{{terminal}}`（终端工具引导）、`{{persona}}`（Windows 约束）；
 * - `{{guidelines}}`（行为准则：工具 promptGuidelines 汇总）、`{{pi_docs}}`（pi 文档指引）。
 * 老模板/老预设里残留这些 token 时渲染为空——不留字面量，也不复活该段文本。
 *
 * `{{persona}}` 下线理由：Windows / 远程工作区约束由宿主在 append 段无条件注入（`WINDOWS_PERSONA`），
 * 再挂一个可开关 token 只会让同一段文字注入两遍；设置面板也不该让用户去「启用」平台安全约束。
 * `{{guidelines}}` / `{{pi_docs}}` 下线理由：内置默认提示词配置不再输出这两段（产品决定），
 * 留空渲染以抵消存量模板里的引用，避免 `{{guidelines}}` 字面量直接漏进提示词。
 */
export const LEGACY_PROMPT_TOKENS: readonly string[] = ["terminal", "persona", "guidelines", "pi_docs"];

export function isLegacyPromptToken(token: string): boolean {
	return LEGACY_PROMPT_TOKENS.includes(token);
}

/** 是否仍是当前在册的来源（存量设置里的已下线来源用这个判定剔除）。 */
export function isPromptToken(token: string): boolean {
	return (PROMPT_TOKENS as readonly string[]).includes(token);
}

export const DEFAULT_PROMPT_TEMPLATE = PROMPT_TOKENS.map((t) => `{{${t}}}`).join("\n\n");

/** 模板 token 匹配正则（`server/prompt-composer.ts` 渲染时复用同一份，避免两处写法漂移）。 */
export const TOKEN_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

export function collectTemplateTokens(template: string): string[] {
	const out: string[] = [];
	for (const m of template.matchAll(TOKEN_RE)) {
		if (!out.includes(m[1])) out.push(m[1]);
	}
	return out;
}

export function effectiveTemplate(template: string): string {
	const t = (template ?? "").trim();
	return t || DEFAULT_PROMPT_TEMPLATE;
}

export function overrideOf(overrides: Record<string, string> | undefined, token: string): string {
	const v = overrides?.[token];
	return v && v.trim() ? v : "";
}

const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/gu;

export function estimatePromptTokens(text: string): number {
	if (!text) return 0;
	const cjk = text.match(CJK_RE)?.length ?? 0;
	return Math.ceil(cjk + (text.length - cjk) / 4);
}
