import { describe, expect, it, vi, afterEach } from "vitest";
import { preparePromptAttachmentsForSend } from "../../web/src/chat-upload";
import { goalMaterialsOf } from "../../web/src/composer-gate";
import type { ChatInputAttachment } from "../../web/src/components/chat-input/types";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("chat-upload client helper", () => {
	it("uploads File attachments via /api/chat-upload with X-Chat-Upload header and keeps small fileData inline", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					uploadPath: "/tmp/data/uploads/c1/123-demo.mp4",
					name: "demo.mp4",
					size: 300_000,
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);

		const bigFile = new File([new Uint8Array(1024)], "demo.mp4", { type: "video/mp4" });
		const attachments: ChatInputAttachment[] = [
			{ path: "", name: "demo.mp4", file: bigFile, size: 300_000, mimeType: "video/mp4" },
			{ path: "", name: "small.txt", fileData: "aGVsbG8=", size: 5, mimeType: "text/plain" },
			{ path: "", name: "already.bin", uploadPath: "/tmp/data/uploads/c1/existing.bin", size: 500_000 },
		];

		const prepared = await preparePromptAttachmentsForSend(attachments, { clientId: "c1" });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/api/chat-upload?clientId=c1&name=demo.mp4");
		const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string> | undefined;
		expect(headers?.["X-Chat-Upload"]).toBe("1");

		expect(prepared).toEqual([
			{
				path: "",
				uploadPath: "/tmp/data/uploads/c1/123-demo.mp4",
				mimeType: "video/mp4",
				name: "demo.mp4",
				size: 300_000,
			},
			{
				path: "",
				fileData: "aGVsbG8=",
				mimeType: "text/plain",
				name: "small.txt",
				size: 5,
			},
			{
				path: "",
				uploadPath: "/tmp/data/uploads/c1/existing.bin",
				mimeType: undefined,
				name: "already.bin",
				size: 500_000,
			},
		]);
	});

	it("invokes onUploaded for partial successes so retries skip already-uploaded files", async () => {
		let call = 0;
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			call += 1;
			if (call === 1) {
				return new Response(
					JSON.stringify({ uploadPath: "/tmp/data/uploads/c1/first.mp4", name: "first.mp4", size: 300_000 }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ error: "Network error" }), {
				status: 500,
				headers: { "Content-Type": "application/json" },
			});
		});

		const attachments: ChatInputAttachment[] = [
			{ path: "", name: "first.mp4", file: new File([new Uint8Array(16)], "first.mp4") },
			{ path: "", name: "second.mp4", file: new File([new Uint8Array(16)], "second.mp4") },
		];

		await expect(
			preparePromptAttachmentsForSend(attachments, {
				clientId: "c1",
				onUploaded: (idx, uploaded) => {
					attachments[idx]!.uploadPath = uploaded.uploadPath;
				},
			}),
		).rejects.toThrow("Network error");

		expect(attachments[0]?.uploadPath).toBe("/tmp/data/uploads/c1/first.mp4");
		expect(attachments[1]?.uploadPath).toBeUndefined();
	});

	it("throws ApiError when /api/chat-upload fails", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ error: "File too large" }), {
				status: 413,
				headers: { "Content-Type": "application/json" },
			}),
		);
		const bigFile = new File([new Uint8Array(16)], "huge.mp4", { type: "video/mp4" });
		await expect(
			preparePromptAttachmentsForSend([{ path: "", name: "huge.mp4", file: bigFile }], { clientId: "c1" }),
		).rejects.toThrow("File too large");
	});

	it("includes uploadPath in goalMaterialsOf", () => {
		const res = goalMaterialsOf([
			{ path: "", uploadPath: "/tmp/data/uploads/c1/video.mp4", name: "video.mp4" },
			{ path: "src/app.ts", name: "app.ts" },
		]);
		expect(res.materials).toEqual(["/tmp/data/uploads/c1/video.mp4", "src/app.ts"]);
		expect(res.unusable).toEqual([]);
	});
});
