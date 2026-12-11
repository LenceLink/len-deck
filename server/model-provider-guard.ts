/**
 * 「已关闭服务商的模型一律不许连出去」的唯一拦截点。
 *
 * 背景：模型管理里的开关只是本项目的列表过滤（`models.json` 里 `enabled: false`），
 * pi SDK 与各引擎 CLI 都不认这个字段——`getModel()` 仍能解析出模型，凭据也还在
 * （关闭只保留配置、不清凭据），于是**旧会话里选中的模型照旧能真连出去跑通**。
 *
 * 所以拦截必须下沉到「真正发请求」的出口，而不是只过滤列表：
 * - pi 引擎：`ModelRuntime.stream / streamSimple / complete / completeSimple / streamDeferred / generateImages`
 * - dsh / durable / claude-code / codex-acp / native-cli：启动或发请求前 `assertModelProviderEnabled()`
 *
 * 例外：模型设置页（`server/model-admin.ts` 的「测试连接 / 刷新模型列表 / 保存配置」）走
 * `probeModelsEndpoint` 直连 HTTP，不经过本模块——关闭状态仍要能测试、能改配置。
 */
import { dirname } from "node:path";
import { isProviderDisabled } from "./model-resolver.js";

/** 拦截时抛出的错误：带上服务商 ID，便于 UI/日志定位（文案双语，直接给人看）。 */
export class ProviderDisabledError extends Error {
	readonly code = "provider_disabled";
	readonly providerId: string;

	constructor(providerId: string) {
		super(
			`服务商「${providerId}」已在模型设置中关闭，它的模型不允许连接。请换一个模型，或在模型管理里重新启用该服务商。` +
				` / Provider "${providerId}" is disabled in Model Settings, so its models cannot be used. Switch to another model or re-enable the provider.`,
		);
		this.name = "ProviderDisabledError";
		this.providerId = providerId;
	}
}

/** 关闭即抛错：用于各引擎真正建立连接前的最后一道闸（判定口径与列表过滤同一单源）。 */
export function assertModelProviderEnabled(providerId: string | undefined, agentDir?: string): void {
	const pid = (providerId ?? "").trim();
	if (!pid) return;
	if (isProviderDisabled(pid, agentDir)) throw new ProviderDisabledError(pid);
}

/** 从 runtime 实例的 `models.json` 路径反推 agentDir（SDK 内部创建的 runtime 只能这样取）。 */
export function agentDirOfModelRuntime(runtime: object): string | undefined {
	const modelsPath = (runtime as { modelsPath?: unknown }).modelsPath;
	if (typeof modelsPath !== "string" || !modelsPath.trim()) return undefined;
	return dirname(modelsPath);
}

const GUARD_MARK = Symbol.for("pi-web-ui.model-provider-guard");

/** 需要拦截的请求出口：凡是会真连出去的方法都包一层（`complete*` 内部转调 `stream*`，重复判定无害）。 */
const GUARDED_METHODS = [
	"stream",
	"streamSimple",
	"complete",
	"completeSimple",
	"streamDeferred",
	"fetchDeferred",
	"generateImages",
	"classify",
] as const;

/**
 * 给一个 `ModelRuntime` 实例挂上「已关闭服务商不许连接」的闸。幂等，可重复调用。
 *
 * 判定每次请求现读 models.json（用户可能在会话进行中开关服务商，不能缓存结果）。
 * 若别的包装层（如 bili 代理）盖在了闸外面，再次调用会把闸重新包到最外层——
 * 这样拦截始终是同步的第一步，不会先把请求探测发出去。
 */
export function wrapModelRuntimeWithProviderGuard(runtime: unknown, agentDir?: string): void {
	if (!runtime || typeof runtime !== "object") return;
	const dir = agentDir?.trim() || agentDirOfModelRuntime(runtime);
	const target = runtime as Record<string, unknown>;
	for (const name of GUARDED_METHODS) {
		const current = target[name];
		if (typeof current !== "function") continue;
		if ((current as { [GUARD_MARK]?: true })[GUARD_MARK]) continue;
		const fn = current as (...args: unknown[]) => unknown;
		const guarded = function guarded(this: unknown, ...args: unknown[]) {
			const model = args[0] as { provider?: unknown } | undefined;
			if (model && typeof model === "object" && typeof model.provider === "string") {
				assertModelProviderEnabled(model.provider, dir);
			}
			return fn.apply(this, args);
		};
		Object.defineProperty(guarded, GUARD_MARK, { value: true, enumerable: false });
		target[name] = guarded;
	}
}
