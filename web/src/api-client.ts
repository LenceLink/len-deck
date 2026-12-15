/**
 * 前端 HTTP 单源：URL 拼接（`appUrl` + 口令）、JSON 请求体、失败回执解读。
 *
 * 为什么要有它：`/api/*` 的调用一度在每个组件里现写一遍 `fetch(withToken(appUrl(...)))` ——
 * 同一段「拼 URL → 判 `res.ok` → 取 `error` 字段」重复了几十次，于是各家失败文案自成一个格式
 * （`500` / `HTTP 500` / `Request failed (500)`），改一处超时或口令逻辑要改几十处。
 *
 * 用法：
 * ```ts
 * const room = await requestJson<Room>(`/api/device-center/rooms/${id}`, { signal });
 * await requestJson(`/api/device-center/rooms/${id}/enable`, { body: { enabled: true } });
 * ```
 *
 * 领域错误用 `errorFor` 映射，调用方拿到的仍是自己的错误类型（`instanceof` 照旧可用）：
 * ```ts
 * await requestJson(path, { body, errorFor: (f) => new GroupRequestError(f.status, f.error, f.code) });
 * ```
 */
import { withToken } from "./auth-token";
import { appUrl } from "./base-url";

/** 服务端失败回执的统一形状（`/api/*` 出错时返回 `{ error, code?, detail?, message? }`）。 */
export interface ApiFailure {
	status: number;
	/** 服务端自己给的原因（`error`，其次 `message`）；没给就是空串，调用方可以换成自己的文案。 */
	serverError: string;
	/** 可直接展示的原因：`serverError`，缺失时回落 `HTTP <status>`。 */
	error: string;
	code: string;
	detail: string;
	/** 原始回执，供调用方读非标准字段。 */
	body: unknown;
}

export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly code = "",
		readonly detail = "",
		readonly body: unknown = null,
	) {
		super(message);
		this.name = "ApiError";
	}
}

export interface ApiRequestInit extends Omit<RequestInit, "body"> {
	/**
	 * 请求体。普通对象/数组按 JSON 发：传了即 `POST`（`method` 可覆盖），并自动补 `Content-Type`。
	 * 已经是线上格式的 `BodyInit`（`string` / `FormData` / `Blob` / `ArrayBuffer` / 视图 /
	 * `URLSearchParams` / `ReadableStream`）原样透传，不再 `JSON.stringify`、也不改写 `headers`——
	 * 否则 `FormData` 会变成 `"{}"`、字符串会被加引号。
	 */
	body?: unknown;
	/** 把失败回执映射成领域错误；不传则抛 `ApiError`。 */
	errorFor?: (failure: ApiFailure) => Error;
}

/**
 * 已经是线上格式的请求体：不能再 `JSON.stringify`。
 *
 * 判断用「内建类型 + 全局可用」双保险：SSR / 测试环境里 `FormData`、`ReadableStream` 可能不存在，
 * 直接 `instanceof` 会抛 `ReferenceError`。
 */
function isRawBody(body: unknown): body is BodyInit {
	if (typeof body === "string") return true;
	if (typeof FormData !== "undefined" && body instanceof FormData) return true;
	if (typeof Blob !== "undefined" && body instanceof Blob) return true;
	if (typeof ArrayBuffer !== "undefined") {
		if (body instanceof ArrayBuffer) return true;
		if (ArrayBuffer.isView(body)) return true;
	}
	if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return true;
	return typeof ReadableStream !== "undefined" && body instanceof ReadableStream;
}

/** 带口令的应用内绝对 URL（同源相对根）。 */
export function apiUrl(path: string): string {
	return withToken(appUrl(path));
}

/** 发请求但不解读结果：给需要 `blob`/`text`/流或自定义失败处理的调用方。 */
export function apiFetch(path: string, init: ApiRequestInit = {}): Promise<Response> {
	const { body, errorFor: _errorFor, headers, ...rest } = init;
	const options: RequestInit = { ...rest };
	if (headers) options.headers = headers;
	if (body !== undefined) {
		options.method = rest.method ?? "POST";
		if (isRawBody(body)) options.body = body;
		else {
			options.headers = { "Content-Type": "application/json", ...headers };
			options.body = JSON.stringify(body);
		}
	}
	// 没任何 option 时就发裸 URL：浏览器默认的 credentials 已经是同源。
	if (Object.keys(options).length === 0) return fetch(apiUrl(path));
	return fetch(apiUrl(path), { credentials: "same-origin", ...options });
}

/** 解析失败回执；回执不是 JSON 时按 `HTTP <status>` 兜底。 */
export async function readApiFailure(response: Response): Promise<ApiFailure> {
	const body: unknown = await response.json().catch(() => null);
	const record = (body ?? {}) as Record<string, unknown>;
	const text = (key: string) => (typeof record[key] === "string" && record[key] ? (record[key] as string) : "");
	const serverError = text("error") || text("message");
	return {
		status: response.status,
		serverError,
		error: serverError || `HTTP ${response.status}`,
		code: text("code"),
		detail: text("detail"),
		body,
	};
}

/** 回执摘要：把任意文本压成一行、限长，供「2xx 但正文不是 JSON」的报错带上一段可读上下文。 */
function summarizeBody(text: string, max = 120): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * `2xx` 的 JSON 回执；空 body（204/205 或 `trimmed === ""`）视为 `{}`。
 * 失败抛 `ApiError` 或 `errorFor` 映射的错误。
 *
 * 非空正文解析不出 JSON 时**不再静默返回 `{}`**：那会把网关/反代的 HTML 错误页
 * （`<html>502 Bad Gateway</html>`）伪装成「成功的空结果」，调用方只能拿着一个空对象继续跑，
 * 真正的故障被吞掉。这里统一抛 `ApiError`，文案里带状态码与正文摘要。
 */
export async function requestJson<T = unknown>(path: string, init: ApiRequestInit = {}): Promise<T> {
	const response = await apiFetch(path, init);
	if (!response.ok) {
		const failure = await readApiFailure(response);
		if (init.errorFor) throw init.errorFor(failure);
		throw new ApiError(failure.status, failure.error, failure.code, failure.detail, failure.body);
	}
	if (response.status === 204 || response.status === 205) return {} as T;
	const raw = await response.text();
	if (raw.trim() === "") return {} as T;
	try {
		return JSON.parse(raw) as T;
	} catch {
		throw new ApiError(
			response.status,
			`HTTP ${response.status}: invalid JSON response (${summarizeBody(raw) || "empty"})`,
			"INVALID_JSON",
			summarizeBody(raw, 500),
			raw,
		);
	}
}
