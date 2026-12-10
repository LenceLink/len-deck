/**
 * 排除数组的普通对象判定：配置 / JSON 对象语义（数组是合法 JSON，但不是对象配置）。
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 不排除数组的对象判定：只做 `object` 类型收窄，数组由调用方按自身语义处理。
 */
export function isRecordObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export interface ExtractStringFieldOptions {
	/** 返回 trim 后的值（默认返回原值，只用 trim 判空）。 */
	trimResult?: boolean;
	/**
	 * 字段取值语义：
	 * - `skipInvalid`（默认）：跳过非字符串/空串，继续尝试后续字段；
	 * - `firstPresent`：首个非 null/undefined 字段生效，若它不是非空字符串则直接返回 null（不继续尝试）。
	 */
	mode?: "skipInvalid" | "firstPresent";
}

/**
 * 从对象参数中按字段名依次提取字符串（审批规则与 turn-diff 共用的入参提取原语）。
 */
export function extractStringField(
	params: unknown,
	keys: readonly string[],
	options: ExtractStringFieldOptions = {},
): string | null {
	if (!params || typeof params !== "object") return null;
	const obj = params as Record<string, unknown>;
	if (options.mode === "firstPresent") {
		for (const key of keys) {
			const value = obj[key];
			if (value === undefined || value === null) continue;
			if (typeof value !== "string") return null;
			const trimmed = value.trim();
			if (!trimmed) return null;
			return options.trimResult ? trimmed : value;
		}
		return null;
	}
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "string" && value.trim()) return options.trimResult ? value.trim() : value;
	}
	return null;
}

export function stripJsonComments(src: string): string {
	let out = "";
	let inString = false;
	let i = 0;
	while (i < src.length) {
		const c = src[i];
		const next = src[i + 1];
		if (inString) {
			out += c;
			if (c === "\\") {
				out += next ?? "";
				i += 2;
				continue;
			}
			if (c === '"') inString = false;
			i++;
			continue;
		}
		if (c === '"') {
			inString = true;
			out += c;
			i++;
			continue;
		}
		if (c === "/" && next === "/") {
			while (i < src.length && src[i] !== "\n") i++;
			continue;
		}
		if (c === "/" && next === "*") {
			i += 2;
			while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
			i += 2;
			continue;
		}
		out += c;
		i++;
	}
	return out;
}

export function parseJsonWithComments<T = unknown>(src: string): T {
	return JSON.parse(stripJsonComments(src)) as T;
}
