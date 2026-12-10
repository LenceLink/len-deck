/**
 * 沙盒路径判定的纯叶子模块。
 *
 * 独立出来是为了打断 `sandbox-service.ts` <-> `sandbox-data.ts` 的运行时循环：
 * 常量与纯函数只依赖路径键归一化，不反向依赖任何沙盒服务实现。
 */
import { normalizePathKey } from "./client-state.js";

export const SANDBOX_IGNORED_DIRS = new Set([
	"node_modules",
	".venv",
	"venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
	".next",
	".nuxt",
	".svelte-kit",
	".turbo",
	".parcel-cache",
	"target",
	".gradle",
	".cache",
	"coverage",
	".nyc_output",
]);

function toComparablePath(p: string): string {
	return normalizePathKey(p).replace(/\\/g, "/").replace(/\/+$/, "");
}

export function isSameOrSubpath(childAbs: string, parentAbs: string): boolean {
	const c = toComparablePath(childAbs);
	const p = toComparablePath(parentAbs);
	return c === p || c.startsWith(p + "/");
}
