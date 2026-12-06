import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	filterEnabledModels,
	getDisabledProviderIds,
	isProviderDisabled,
	listCustomModelsFromConfig,
} from "../../server/model-resolver.js";
import { mergeProviderConfigEntry, ModelAdminService } from "../../server/model-admin.js";

describe("服务商启用/关闭开关", () => {
	it("models.json 中 enabled === false 的服务商应被过滤，但配置信息完整保留", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-provider-toggle-"));
		try {
			const initial = {
				providers: {
					"wbapi-oi": {
						name: "OpenAI Responses",
						api: "openai-responses",
						baseUrl: "https://example.com/v1",
						apiKey: "sk-secret-keep-me",
						authHeader: true,
						models: [{ id: "gpt-5", name: "GPT-5" }],
					},
					"anthropic-custom": {
						name: "Anthropic",
						api: "anthropic-messages",
						baseUrl: "https://api.anthropic.com",
						apiKey: "sk-ant-keep",
						models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }],
					},
				},
			};
			writeFileSync(join(dir, "models.json"), JSON.stringify(initial, null, 2));

			const emitted: any[] = [];
			const pushModels = vi.fn(async () => {});
			const refreshSettings = vi.fn(() => {});
			const admin = new ModelAdminService({
				agentDir: dir,
				emit: (m) => emitted.push(m),
				flushSnapshot: () => {},
				isDisposed: () => false,
				pushModels,
				refreshSettings,
			});

			// 1. 关闭 wbapi-oi
			await admin.setProviderEnabled("wbapi-oi", false);

			expect(pushModels).toHaveBeenCalledTimes(1);
			expect(refreshSettings).toHaveBeenCalledTimes(1);

			// 确认 models.json 中 apiKey/baseUrl/models 等信息均还在
			const saved = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
			expect(saved.providers["wbapi-oi"].enabled).toBe(false);
			expect(saved.providers["wbapi-oi"].apiKey).toBe("sk-secret-keep-me");
			expect(saved.providers["wbapi-oi"].baseUrl).toBe("https://example.com/v1");
			expect(saved.providers["wbapi-oi"].models).toHaveLength(1);

			// 确认模型列表过滤与单源判定生效
			expect(getDisabledProviderIds(dir)).toEqual(new Set(["wbapi-oi"]));
			expect(isProviderDisabled("wbapi-oi", dir)).toBe(true);
			expect(isProviderDisabled("anthropic-custom", dir)).toBe(false);

			const customModels = listCustomModelsFromConfig(dir);
			expect(customModels.map((m) => m.providerId)).toEqual(["anthropic-custom"]);

			const filtered = filterEnabledModels(
				[
					{ provider: "wbapi-oi", id: "wbapi-oi/gpt-5" },
					{ provider: "anthropic-custom", id: "anthropic-custom/claude-sonnet-4" },
				],
				dir,
			);
			expect(filtered.map((m) => m.provider)).toEqual(["anthropic-custom"]);

			// 确认 models_config 下发带回 enabled: false
			const lastConfigMsg = [...emitted].reverse().find((m) => m.type === "models_config");
			expect(lastConfigMsg?.providers.find((p: any) => p.providerId === "wbapi-oi")?.enabled).toBe(false);
			expect(lastConfigMsg?.providers.find((p: any) => p.providerId === "anthropic-custom")?.enabled).toBe(true);

			// 2. 重新启用 wbapi-oi
			await admin.setProviderEnabled("wbapi-oi", true);
			expect(isProviderDisabled("wbapi-oi", dir)).toBe(false);
			expect(listCustomModelsFromConfig(dir).map((m) => m.providerId)).toEqual(["wbapi-oi", "anthropic-custom"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("mergeProviderConfigEntry 正确写入或清除 enabled 字段", () => {
		const disabledEntry = mergeProviderConfigEntry(undefined, { providerId: "p1", enabled: false, models: [] }, [
			{ id: "m1" },
		]);
		expect(disabledEntry.enabled).toBe(false);

		const enabledEntry = mergeProviderConfigEntry(disabledEntry, { providerId: "p1", enabled: true, models: [] }, [
			{ id: "m1" },
		]);
		expect("enabled" in enabledEntry).toBe(false);
	});
});
