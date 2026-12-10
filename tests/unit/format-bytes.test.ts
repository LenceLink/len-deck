import { describe, expect, it } from "vitest";
import { formatBytes, formatBytesIec, formatSize } from "../../web/src/format-bytes.js";

describe("format-bytes", () => {
	it("formatSize: 格式化 B / KB / MB", () => {
		expect(formatSize(undefined)).toBe("");
		expect(formatSize(null)).toBe("");
		expect(formatSize(500)).toBe("500 B");
		expect(formatSize(1024)).toBe("1 KB");
		expect(formatSize(2048)).toBe("2 KB");
		expect(formatSize(1024 * 1024)).toBe("1.0 MB");
		expect(formatSize(1024 * 1024 * 2.5)).toBe("2.5 MB");
	});

	it("formatBytes: 格式化带小数的 KB / MB / GB", () => {
		expect(formatBytes(undefined)).toBe("");
		expect(formatBytes(null)).toBe("");
		expect(formatBytes(500)).toBe("500 B");
		expect(formatBytes(1536)).toBe("1.5 KB");
		expect(formatBytes(1024 * 1024 * 1.5)).toBe("1.5 MB");
		expect(formatBytes(1024 * 1024 * 1024 * 2)).toBe("2.0 GB");
	});

	it("formatBytes: 0 / 1023 / 1024 边界", () => {
		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(1023)).toBe("1023 B");
		expect(formatBytes(1024)).toBe("1.0 KB");
	});

	it("formatBytes: 非有限值返回空串", () => {
		expect(formatBytes(Number.NaN)).toBe("");
		expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("");
		expect(formatBytes(Number.NEGATIVE_INFINITY)).toBe("");
	});

	it("formatBytesIec: 0 / 1023 / 1024 边界与 IEC 单位", () => {
		expect(formatBytesIec(0)).toBe("0 B");
		expect(formatBytesIec(1023)).toBe("1023 B");
		expect(formatBytesIec(1024)).toBe("1 KiB");
		expect(formatBytesIec(1024 * 1024)).toBe("1 MiB");
		expect(formatBytesIec(1024 * 1024 * 1024)).toBe("1 GiB");
		expect(formatBytesIec(1536)).toBe("1.5 KiB");
	});

	it("formatBytesIec: 非有限值或非正数回退 0 B", () => {
		expect(formatBytesIec(Number.NaN)).toBe("0 B");
		expect(formatBytesIec(Number.POSITIVE_INFINITY)).toBe("0 B");
		expect(formatBytesIec(-1)).toBe("0 B");
		expect(formatBytesIec(null)).toBe("0 B");
		expect(formatBytesIec(undefined)).toBe("0 B");
	});
});
