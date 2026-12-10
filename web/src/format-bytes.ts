export function formatBytes(bytes?: number | null, decimals = 1): string {
	if (bytes === undefined || bytes === null || !Number.isFinite(bytes)) return "";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(decimals)} KB`;
	}
	if (bytes < 1024 * 1024 * 1024) {
		return `${(bytes / (1024 * 1024)).toFixed(decimals)} MB`;
	}
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(decimals)} GB`;
}

/**
 * IEC 单位（1024 进制）的字节展示：B / KiB / MiB / GiB。
 * 非有限值或 <=0 返回 "0 B"；整数结果不带小数（如 "2 MiB"），否则保留 1 位。
 */
export function formatBytesIec(bytes?: number | null): string {
	if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
	const units = ["B", "KiB", "MiB", "GiB"];
	let i = 0;
	let val = bytes;
	while (val >= 1024 && i < units.length - 1) {
		val /= 1024;
		i++;
	}
	return `${Number.isInteger(val) ? val : val.toFixed(1)} ${units[i]}`;
}

export function formatSize(bytes?: number | null): string {
	if (bytes === undefined || bytes === null || !Number.isFinite(bytes)) return "";
	if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${bytes} B`;
}
