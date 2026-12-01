import { afterEach, describe, expect, it, vi } from "vitest";
import { detectVisionCapability, ModelAdminService } from "../../server/model-admin.js";

describe("视觉模型能力推断 (detectVisionCapability)", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("支持常见顶层与嵌套视觉元数据字段", () => {
		expect(detectVisionCapability("custom-1", { modalities: ["text", "image"] })).toBe(true);
		expect(detectVisionCapability("custom-2", { input_modalities: ["text", "image"] })).toBe(true);
		expect(detectVisionCapability("custom-3", { inputModalities: ["text", "image"] })).toBe(true);
		expect(detectVisionCapability("custom-4", { supported_input_modalities: ["text", "image"] })).toBe(true);
		expect(detectVisionCapability("custom-5", { input: ["text", "image"] })).toBe(true);
		expect(detectVisionCapability("custom-6", { supports_vision: true })).toBe(true);
		expect(detectVisionCapability("custom-7", { supportsVision: true })).toBe(true);
		expect(detectVisionCapability("custom-7b", { supports_images: true })).toBe(true);
		expect(detectVisionCapability("custom-7c", { supportsImages: true })).toBe(true);
		expect(detectVisionCapability("custom-8", { vision: true })).toBe(true);
		expect(detectVisionCapability("custom-9", { multimodal: true })).toBe(true);
		expect(detectVisionCapability("openrouter-style", { architecture: { input_modalities: ["text", "image"] } })).toBe(
			true,
		);
		expect(detectVisionCapability("modelsdev-style", { modalities: { input: ["text", "image"] } })).toBe(true);
		expect(detectVisionCapability("caps-style", { capabilities: { vision: true } })).toBe(true);
		expect(detectVisionCapability("features-style", { features: { vision: true } })).toBe(true);
	});

	it("显式否定或纯文本模态声明优先于名称兜底", () => {
		expect(detectVisionCapability("gpt-4o", { vision: false })).toBe(false);
		expect(detectVisionCapability("claude-3-7-sonnet", { supports_vision: false })).toBe(false);
		expect(detectVisionCapability("cn:deepseek-v4-flash", { supports_images: false })).toBe(false);
		expect(detectVisionCapability("gemini-2.5-pro", { capabilities: { vision: false } })).toBe(false);
		expect(detectVisionCapability("gpt-4o", { input: ["text"] })).toBe(false);
		expect(detectVisionCapability("deepseek-v4-flash", { architecture: { input_modalities: ["text"] } })).toBe(false);
	});

	it("无视觉元数据时结合模型 ID 与显示名称兜底识别", () => {
		expect(detectVisionCapability("cn:deepseek-v4-flash")).toBe(true);
		expect(detectVisionCapability("cn:deepseek-v4-pro")).toBe(true);
		expect(detectVisionCapability("cn:deepseek-v4.1-flash")).toBe(true);
		expect(detectVisionCapability("cn:glm-4.6v")).toBe(true);
		expect(detectVisionCapability("cn:default-1.1", {}, "Claude-3.7-Sonnet")).toBe(true);
		expect(detectVisionCapability("cn:default-1.2", {}, "Claude-4.0-Sonnet")).toBe(true);
		expect(detectVisionCapability("gpt-4o-mini")).toBe(true);
		expect(detectVisionCapability("gemini-2.5-flash")).toBe(true);
		expect(detectVisionCapability("qwen2.5-vl-72b-instruct")).toBe(true);
		expect(detectVisionCapability("o3")).toBe(true);
		expect(detectVisionCapability("o4-mini")).toBe(true);
	});

	it("避免误伤纯文本、嵌入及早期非视觉推理模型", () => {
		expect(detectVisionCapability("cn:glm-4.6")).toBe(false);
		expect(detectVisionCapability("deepseek-v3")).toBe(false);
		expect(detectVisionCapability("deepseek-r1")).toBe(false);
		expect(detectVisionCapability("qwen-2.5-72b-instruct")).toBe(false);
		expect(detectVisionCapability("o1-mini")).toBe(false);
		expect(detectVisionCapability("o3-mini")).toBe(false);
		expect(detectVisionCapability("gemini-embedding-001")).toBe(false);
	});

	it("probeModelsEndpoint 在 OpenAI 与 Google 探测响应中正确写入 input: ['text', 'image']", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						data: [
							{ id: "cn:deepseek-v4-flash", name: "DeepSeek-V4-Flash", context_length: 1000000 },
							{ id: "cn:default-1.1", name: "Claude-3.7-Sonnet", context_length: 200000 },
							{ id: "cn:glm-4.6", name: "GLM-4.6", context_length: 168000 },
							{ id: "custom-or", architecture: { input_modalities: ["text", "image"] } },
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			),
		);

		const openaiModels = await ModelAdminService.probeModelsEndpoint("https://example.com/v1", "sk-test");
		const byId = new Map(openaiModels.map((m) => [m.id, m]));
		expect(byId.get("cn:deepseek-v4-flash")?.input).toEqual(["text", "image"]);
		expect(byId.get("cn:default-1.1")?.input).toEqual(["text", "image"]);
		expect(byId.get("cn:glm-4.6")?.input).toBeUndefined();
		expect(byId.get("custom-or")?.input).toEqual(["text", "image"]);

		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						models: [
							{ name: "models/gemini-2.5-pro", displayName: "Gemini 2.5 Pro", inputTokenLimit: 1048576 },
							{ name: "models/embedding-001", displayName: "Embedding 001", inputTokenLimit: 2048 },
						],
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			),
		);

		const googleModels = await ModelAdminService.probeModelsEndpoint(
			"https://generativelanguage.googleapis.com/v1beta",
			"gk-test",
			true,
			"google-generative-ai",
		);
		const gById = new Map(googleModels.map((m) => [m.id, m]));
		expect(gById.get("gemini-2.5-pro")?.input).toEqual(["text", "image"]);
		expect(gById.get("embedding-001")?.input).toBeUndefined();
	});

	it("probeModelsEndpoint 在 anthropic-messages 遇到 401 时自动回退为 Authorization: Bearer 重试", async () => {
		const calls: Array<{ url: string; headers: Record<string, string> }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				const headers = (init?.headers ?? {}) as Record<string, string>;
				calls.push({ url, headers: { ...headers } });
				if (url.endsWith("/models") && !url.endsWith("/v1/models")) {
					return new Response("404 page not found", { status: 404 });
				}
				if (headers["x-api-key"]) {
					return new Response(
						JSON.stringify({ error: { code: "invalid_api_key", message: "missing or invalid API key" } }),
						{ status: 401, headers: { "content-type": "application/json" } },
					);
				}
				if (headers.Authorization === "Bearer sk-ant-proxy") {
					return new Response(JSON.stringify({ data: [{ id: "cn:hy4flash", name: "Hy4 flash" }] }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				}
				return new Response("unexpected", { status: 500 });
			}),
		);

		const models = await ModelAdminService.probeModelsEndpoint(
			"https://proxy.example.com",
			"sk-ant-proxy",
			true,
			"anthropic-messages",
		);
		expect(models.map((m) => m.id)).toEqual(["cn:hy4flash"]);
		expect(calls).toHaveLength(3);
		expect(calls[0]?.url).toBe("https://proxy.example.com/models");
		expect(calls[0]?.headers["x-api-key"]).toBe("sk-ant-proxy");
		expect(calls[1]?.url).toBe("https://proxy.example.com/v1/models");
		expect(calls[1]?.headers["x-api-key"]).toBe("sk-ant-proxy");
		expect(calls[2]?.url).toBe("https://proxy.example.com/v1/models");
		expect(calls[2]?.headers["x-api-key"]).toBeUndefined();
		expect(calls[2]?.headers.Authorization).toBe("Bearer sk-ant-proxy");
	});
});
