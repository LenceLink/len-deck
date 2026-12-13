import { normalizePreviewPath, samePreviewPath } from "../../file-preview-path";
import { isRemoteWorkspaceUri, parseRemoteWorkspaceUri } from "../../remote-ssh-client";
import { isAbsoluteWire, parentWireOf } from "./right-panel-utils";

export interface RevealTarget {
	/** 右侧文件列表应切换到的目录 wire path（工作区根为空字符串 `""`） */
	dirPath: string;
	/** 目标文件在目录列表中的期望 wire path */
	entryPath: string;
	/** 文件名（用于隐藏文件判定、兜底匹配与提示文案） */
	baseName: string;
	/** 是否为点开头的隐藏文件 */
	isHidden: boolean;
}

/** 去掉末尾多余斜杠（保留 `/` 与 `C:/` 盘符根） */
function trimTrailingSlash(p: string): string {
	if (p === "/" || /^[A-Za-z]:\/$/.test(p)) return p;
	return p.replace(/\/+$/, "");
}

/**
 * 将文件预览路径解析为右侧文件列表的定位目标：
 * - 若文件位于当前工作区内，转为相对路径（与默认文件列表视角一致）
 * - 若文件位于工作区外，保留绝对 wire path（服务端 `listFiles` 原生支持）
 */
export function resolveRevealTarget(rawFilePath: string, cwd: string): RevealTarget | null {
	const trimmed = String(rawFilePath ?? "").trim();
	if (!trimmed) return null;

	let norm = trimTrailingSlash(trimmed.replace(/\\/g, "/"));
	if (!norm || norm === "/" || /^[A-Za-z]:\/?$/.test(norm)) return null;

	// 相对路径去掉前导 `./`
	if (!isAbsoluteWire(norm)) {
		norm = norm.replace(/^(?:\.\/)+/, "");
		if (!norm) return null;
	}

	const slashIdx = norm.lastIndexOf("/");
	const baseName = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;
	if (!baseName || baseName === "." || baseName === "..") return null;

	// 远程工作区：若文件绝对路径落在 remotePath 下，同样转为相对路径
	if (isRemoteWorkspaceUri(cwd)) {
		const parsed = parseRemoteWorkspaceUri(cwd);
		const remoteRoot = parsed ? trimTrailingSlash(parsed.remotePath.replace(/\\/g, "/")) : "";
		if (remoteRoot && isAbsoluteWire(norm)) {
			const prefix = remoteRoot === "/" ? "/" : `${remoteRoot}/`;
			if (norm.startsWith(prefix)) {
				const rel = norm.slice(prefix.length);
				if (rel) {
					return {
						dirPath: parentWireOf(rel),
						entryPath: rel,
						baseName,
						isHidden: baseName.startsWith("."),
					};
				}
			}
		}
		return {
			dirPath: parentWireOf(norm),
			entryPath: norm,
			baseName,
			isHidden: baseName.startsWith("."),
		};
	}

	// 本地工作区：若绝对路径位于当前 cwd 下，优先转为工作区相对路径
	if (isAbsoluteWire(norm) && cwd) {
		const normFile = normalizePreviewPath(norm);
		const normCwd = trimTrailingSlash(normalizePreviewPath(cwd));
		if (normFile && normCwd) {
			const prefix = normCwd === "/" || /^[a-z]:\/$/.test(normCwd) ? normCwd : `${normCwd}/`;
			if (normFile.startsWith(prefix) && normFile.length > prefix.length) {
				const rel = normFile.slice(prefix.length);
				return {
					dirPath: parentWireOf(rel),
					entryPath: rel,
					baseName,
					isHidden: baseName.startsWith("."),
				};
			}
		}
	}

	return {
		dirPath: parentWireOf(norm),
		entryPath: norm,
		baseName,
		isHidden: baseName.startsWith("."),
	};
}

/** 在目录条目列表中匹配待定位的目标路径（先按完整路径比对，再按文件名兜底） */
export function findRevealEntryPath(
	entries: ReadonlyArray<{ path: string; name: string }>,
	target: Pick<RevealTarget, "entryPath" | "baseName">,
): string | null {
	const exact = entries.find((entry) => samePreviewPath(entry.path, target.entryPath));
	if (exact) return exact.path;
	const byName = entries.find((entry) => entry.name === target.baseName);
	return byName ? byName.path : null;
}
