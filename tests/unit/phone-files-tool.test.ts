import { describe, expect, it } from "vitest";
import { DEFAULT_APPROVAL_RULES } from "../../server/approval-default-rules.js";
import {
	PHONE_FILES_APPROVAL_GROUPS,
	PHONE_FILES_CONTROL_OPS,
	PHONE_FILES_OPS,
	PHONE_FILES_READ_OPS,
} from "../../server/phone-files-tool.js";
import { checkDangerousToolCall } from "../../server/tool-approval.js";

const CWD = process.cwd();

function phoneFilesCheck(op: string) {
	return checkDangerousToolCall(
		"phone_files",
		{ op, root: "content://tree/primary%3ADownload", path: "/notes.txt", content: "hello" },
		CWD,
		[],
		DEFAULT_APPROVAL_RULES,
	);
}

describe("phone_files op 分级", () => {
	it("读写两档覆盖全部 op 且互不重叠", () => {
		const all = new Set([...PHONE_FILES_READ_OPS, ...PHONE_FILES_CONTROL_OPS]);
		expect([...all].sort()).toEqual([...PHONE_FILES_OPS].sort());
		expect(new Set(PHONE_FILES_READ_OPS).size).toBe(PHONE_FILES_READ_OPS.length);
		expect(new Set(PHONE_FILES_CONTROL_OPS).size).toBe(PHONE_FILES_CONTROL_OPS.length);
		for (const op of PHONE_FILES_READ_OPS) expect(PHONE_FILES_CONTROL_OPS).not.toContain(op);
	});

	it("审批分档恰好覆盖修改档，且不碰只读档", () => {
		const grouped = PHONE_FILES_APPROVAL_GROUPS.flatMap((g) => [...g.ops]);
		expect([...grouped].sort()).toEqual([...PHONE_FILES_CONTROL_OPS].sort());
		for (const op of PHONE_FILES_READ_OPS) expect(grouped).not.toContain(op);
		expect(new Set(PHONE_FILES_APPROVAL_GROUPS.map((g) => g.id)).size).toBe(PHONE_FILES_APPROVAL_GROUPS.length);
	});
});

describe("phone_files 逐操作审批", () => {
	it("只读档不触发审批", () => {
		for (const op of PHONE_FILES_READ_OPS) {
			expect(phoneFilesCheck(op).dangerous, op).toBe(false);
		}
	});

	it("修改档每个 op 都命中对应审批分档", () => {
		for (const group of PHONE_FILES_APPROVAL_GROUPS) {
			for (const op of group.ops) {
				const res = phoneFilesCheck(op);
				expect(res.dangerous, op).toBe(true);
				expect(res.denied, op).toBe(false);
				expect(res.category?.id, op).toBe(group.id);
			}
		}
	});

	it("每个分档都有可独立开关的内置规则", () => {
		for (const group of PHONE_FILES_APPROVAL_GROUPS) {
			const rule = DEFAULT_APPROVAL_RULES.find((r) => r.categoryId === group.id);
			expect(rule, group.id).toBeDefined();
			expect(rule?.builtin, group.id).toBe(true);
			expect(rule?.action, group.id).toBe("ask");
			expect(rule?.enabled, group.id).toBe(true);
			expect(rule?.tools, group.id).toEqual(["phone_files"]);
		}
	});

	it("改大小写或加空白都躲不过分档匹配", () => {
		expect(phoneFilesCheck("WRITE").dangerous).toBe(true);
		expect(phoneFilesCheck("  delete  ").dangerous).toBe(true);
	});

	it("分档规则停用后该档放行", () => {
		const withoutDelete = DEFAULT_APPROVAL_RULES.map((r) =>
			r.categoryId === "phone-files.delete" ? { ...r, enabled: false } : r,
		);
		const res = checkDangerousToolCall(
			"phone_files",
			{ op: "delete", root: "content://tree/primary%3ADownload", path: "/notes.txt" },
			CWD,
			[],
			withoutDelete,
		);
		expect(res.dangerous).toBe(false);
		const stillAsking = checkDangerousToolCall(
			"phone_files",
			{ op: "write", root: "content://tree/primary%3ADownload", path: "/notes.txt", content: "hi" },
			CWD,
			[],
			withoutDelete,
		);
		expect(stillAsking.dangerous).toBe(true);
	});
});
