import { describe, expect, it } from "vitest";
import { parseFileMutationArgs } from "../../web/src/file-diff.js";

describe("parseFileMutationArgs edit_file Edits array", () => {
	it("parses agy edit_file Edits: [{ Target, Replacement }] into diff hunks", () => {
		const args = JSON.stringify({
			Edits: [
				{
					Replacement: '\t\tsink.onToolEnd("call-1", { output: "ok-v1" });',
					Target: '\t\tsink.onToolResult("call-1", "read_file", "ok-v1", false);',
				},
				{
					Replacement: '\t\tsink.onToolEnd("call-1", { output: "ok-v2" });',
					Target: '\t\tsink.onToolResult("call-1", "read_file", "ok-v2", false);',
				},
			],
			Path: "/projects/pi-web-ui-update/tests/unit/universal-snapshot-delta.test.ts",
		});

		const res = parseFileMutationArgs("edit_file", args);
		expect(res).not.toBeNull();
		expect(res?.filePath).toBe("/projects/pi-web-ui-update/tests/unit/universal-snapshot-delta.test.ts");
		expect(res?.isStreamingPartial).toBe(false);
		expect(res?.hunks).toHaveLength(2);
		expect(res?.stats).toEqual({ additions: 2, deletions: 2 });
	});
});
