import { describe, expect, it, vi } from "vitest";
import { resumeDshSdkSession } from "../../server/dsh/dsh-agent-service.js";

describe("resumeDshSdkSession", () => {
	it("正常调用 session/resume 成功时直接返回", async () => {
		const _request = vi.fn().mockResolvedValue({});
		await expect(resumeDshSdkSession({ _request }, "chat-6b0fce12-779")).resolves.toBeUndefined();
		expect(_request).toHaveBeenCalledWith("session/resume", { sessionId: "chat-6b0fce12-779" });
	});

	it("SDK 报错 already open or opening 时幂等放行不抛错", async () => {
		const _request = vi
			.fn()
			.mockRejectedValue(new Error("SDK session is already open or opening: chat-6b0fce12-779"));
		await expect(resumeDshSdkSession({ _request }, "chat-6b0fce12-779")).resolves.toBeUndefined();
	});

	it("其他错误照常抛出", async () => {
		const _request = vi.fn().mockRejectedValue(new Error("Persisted session not found"));
		await expect(resumeDshSdkSession({ _request }, "chat-6b0fce12-779")).rejects.toThrow(
			"Persisted session not found",
		);
	});
});
