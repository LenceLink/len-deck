/**
 * 路径比较纯工具：不持有状态、不触碰文件系统。
 */
import { resolve } from "node:path";

/**
 * 跨平台路径相等判定：先 `resolve` 归一，Windows 下再忽略大小写；空值视为不相等。
 */
export function samePath(a?: string | null, b?: string | null): boolean {
	if (!a || !b) return false;
	const fold = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
	return fold(a) === fold(b);
}

/** 证据路径归一：统一分隔符、去前导 `./` 与尾部斜杠（子代理证据对账口径）。 */
export function normalizeEvidencePath(path: string): string {
	const s = path.replace(/\\/g, "/").trim().replace(/^\.\//, "");
	return s.length > 1 ? s.replace(/\/+$/, "") : s;
}

/**
 * 证据对账的宽松路径匹配：归一化后小写，相等或互为路径后缀即视为同一文件
 * （子代理声明的相对路径 vs 转录里的绝对路径）。
 */
export function samePathSuffix(a: string, b: string): boolean {
	const x = normalizeEvidencePath(a).toLowerCase();
	const y = normalizeEvidencePath(b).toLowerCase();
	if (!x || !y) return false;
	if (x === y) return true;
	return x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}
