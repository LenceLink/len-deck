import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	stripJsonComments,
	readModelsJson,
	readAuthJson,
	readProviderKeysJson,
	resolveProviderCredential,
	listCustomModelsFromConfig,
	isProtocolSupportedByEngine,
	saveModelThinkingLevelToSettings,
	getModelThinkingLevelFromSettings,
	flushModelThinkingLevelWrites,
} from "../../server/model-resolver.js";
import { ClaudeCodeDriver } from "../../server/universal/drivers/claude-code.js";
import { ModelAdminService, resolveCatalogThinkingLevels } from "../../server/model-admin.js";

describe("model-resolver", () => {
	let testAgentDir: string;

	beforeEach(() => {
		testAgentDir = mkdtempSync(join(tmpdir(), "pi-model-resolver-test-"));
	});

	afterEach(() => {
		try {
			rmSync(testAgentDir, { recursive: true, force: true });
		} catch {}
	});

	describe("stripJsonComments", () => {
		it("剥离单行与多行注释，同时保留字符串字面量中的 URL //", () => {
			const json = `
			{
				// 这是单行注释
				"baseUrl": "https://api.anthropic.com/v1", /* 这是行内多行注释 */
				"models": [
					/*
					 多行注释块
					*/
					"claude-3-7-sonnet"
				]
			}
			`;
			const clean = stripJsonComments(json);
			const parsed = JSON.parse(clean);
			expect(parsed.baseUrl).toBe("https://api.anthropic.com/v1");
			expect(parsed.models).toEqual(["claude-3-7-sonnet"]);
		});

		it("容忍字符串内的转义引号", () => {
			const json = `{"quote": "Hello \\"World\\"", // comment\n "key": "val"}`;
			const clean = stripJsonComments(json);
			const parsed = JSON.parse(clean);
			expect(parsed.quote).toBe('Hello "World"');
			expect(parsed.key).toBe("val");
		});
	});

	describe("readModelsJson & readAuthJson & readProviderKeysJson", () => {
		it("当文件不存在时优雅返回空对象", () => {
			expect(readModelsJson(testAgentDir)).toEqual({ providers: {} });
			expect(readAuthJson(testAgentDir)).toEqual({});
			expect(readProviderKeysJson(testAgentDir)).toEqual({});
		});

		it("正确读取并解析带注释的 models.json", () => {
			const content = `{
				// 配置自定义代理
				"providers": {
					"my-proxy": {
						"baseUrl": "https://proxy.example.com",
						"apiKey": "sk-proxy-123",
						"api": "anthropic-messages",
						"models": [
							{ "id": "claude-3-7-sonnet", "name": "Claude 3.7 (Proxy)" }
						]
					}
				}
			}`;
			writeFileSync(join(testAgentDir, "models.json"), content, "utf8");
			const res = readModelsJson(testAgentDir);
			expect(res.providers["my-proxy"]).toBeDefined();
			expect(res.providers["my-proxy"].baseUrl).toBe("https://proxy.example.com");
		});
	});

	describe("resolveProviderCredential", () => {
		it("优先级 1：优先采用 models.json 中的 apiKey 与 baseUrl", () => {
			writeFileSync(
				join(testAgentDir, "models.json"),
				JSON.stringify({
					providers: {
						"custom-claude": {
							baseUrl: "https://my-proxy.com/anthropic",
							apiKey: "sk-models-json-key",
						},
					},
				}),
				"utf8",
			);
			writeFileSync(
				join(testAgentDir, "auth.json"),
				JSON.stringify({
					"custom-claude": { type: "api_key", key: "sk-auth-json-key" },
				}),
				"utf8",
			);

			const cred = resolveProviderCredential(testAgentDir, "custom-claude");
			expect(cred.baseUrl).toBe("https://my-proxy.com/anthropic");
			expect(cred.apiKey).toBe("sk-models-json-key");
		});

		it("优先级 2：若 models.json 无 apiKey，回落到 provider-keys.json 激活密钥", () => {
			writeFileSync(
				join(testAgentDir, "models.json"),
				JSON.stringify({
					providers: {
						anthropic: {
							baseUrl: "https://custom.anthropic.com",
						},
					},
				}),
				"utf8",
			);
			writeFileSync(
				join(testAgentDir, "provider-keys.json"),
				JSON.stringify({
					anthropic: {
						activeKeyName: "第二把钥匙",
						keys: [
							{ name: "默认", apiKey: "sk-key-1" },
							{ name: "第二把钥匙", apiKey: "sk-key-2" },
						],
					},
				}),
				"utf8",
			);

			const cred = resolveProviderCredential(testAgentDir, "anthropic");
			expect(cred.baseUrl).toBe("https://custom.anthropic.com");
			expect(cred.apiKey).toBe("sk-key-2");
		});

		it("优先级 3：若无多密钥，回落到 auth.json", () => {
			writeFileSync(
				join(testAgentDir, "auth.json"),
				JSON.stringify({
					anthropic: { type: "api_key", key: "sk-ant-from-auth" },
					deepseek: { type: "api_key", key: "sk-ds-from-auth" },
				}),
				"utf8",
			);

			const antCred = resolveProviderCredential(testAgentDir, "anthropic");
			expect(antCred.apiKey).toBe("sk-ant-from-auth");

			const dsCred = resolveProviderCredential(testAgentDir, "deepseek");
			expect(dsCred.apiKey).toBe("sk-ds-from-auth");
		});

		it("优先级 4：环境变量兜底", () => {
			const prevEnv = process.env.ANTHROPIC_API_KEY;
			const prevBase = process.env.ANTHROPIC_BASE_URL;
			try {
				process.env.ANTHROPIC_API_KEY = "sk-env-ant-key";
				process.env.ANTHROPIC_BASE_URL = "https://env.anthropic.com";

				const cred = resolveProviderCredential(testAgentDir, "anthropic");
				expect(cred.apiKey).toBe("sk-env-ant-key");
				expect(cred.baseUrl).toBe("https://env.anthropic.com");
			} finally {
				if (prevEnv !== undefined) process.env.ANTHROPIC_API_KEY = prevEnv;
				else delete process.env.ANTHROPIC_API_KEY;
				if (prevBase !== undefined) process.env.ANTHROPIC_BASE_URL = prevBase;
				else delete process.env.ANTHROPIC_BASE_URL;
			}
		});
	});

	describe("listCustomModelsFromConfig", () => {
		it("列出 models.json 中定义的全部自定义模型条目", () => {
			writeFileSync(
				join(testAgentDir, "models.json"),
				JSON.stringify({
					providers: {
						"one-api": {
							name: "聚合网关",
							api: "anthropic-messages",
							models: [
								{ id: "claude-3-7-sonnet", name: "Sonnet 3.7 网关版" },
								{ id: "claude-3-5-haiku", name: "Haiku 3.5 网关版" },
							],
						},
					},
				}),
				"utf8",
			);

			const models = listCustomModelsFromConfig(testAgentDir);
			expect(models.length).toBe(2);
			expect(models[0]).toMatchObject({
				providerId: "one-api",
				providerName: "聚合网关",
				modelId: "claude-3-7-sonnet",
				name: "Sonnet 3.7 网关版",
			});
		});
	});

	describe("ClaudeCodeDriver 动态扩展模型与凭据桥接", () => {
		it("自动合并官方模型与 models.json 中的自定义代理模型", async () => {
			writeFileSync(
				join(testAgentDir, "models.json"),
				JSON.stringify({
					providers: {
						ccproxy: {
							name: "CC 代理站",
							baseUrl: "https://proxy.example.com",
							apiKey: "sk-proxy-test",
							models: [{ id: "claude-3-7-sonnet", name: "Sonnet 3.7" }],
						},
					},
				}),
				"utf8",
			);

			const driver = new ClaudeCodeDriver(process.cwd(), {
				agentDir: testAgentDir,
			});

			const models = await driver.listModels();
			expect(models.length).toBe(5);
			expect(models.some((m) => m.id === "ccproxy/claude-3-7-sonnet")).toBe(true);
			expect(models.find((m) => m.id === "ccproxy/claude-3-7-sonnet")?.name).toBe("Sonnet 3.7");
		});
	});

	describe("isProtocolSupportedByEngine 的 codex 分支", () => {
		it("只放行 openai-responses，其余协议一律拒绝", () => {
			expect(isProtocolSupportedByEngine("codex", "openai-responses", "wbapi-oi", "cn:fast-model")).toBe(true);
			expect(isProtocolSupportedByEngine("codex", "openai-completions", "wbapi-oi", "cn:fast-model")).toBe(false);
			expect(isProtocolSupportedByEngine("codex", "anthropic-messages", "wbapi-ant", "cn:fast-model")).toBe(false);
			// 未写 api 时按 providerId 推断，不能因为兜底推断成 completions 而误放行。
			expect(isProtocolSupportedByEngine("codex", undefined, "my-proxy", "cn:fast-model")).toBe(false);
		});

		it("不影响其他引擎的判定", () => {
			expect(isProtocolSupportedByEngine("pi", "anthropic-messages")).toBe(true);
			expect(isProtocolSupportedByEngine("claude", "anthropic-messages")).toBe(true);
			expect(isProtocolSupportedByEngine("claude", "openai-completions")).toBe(false);
			expect(isProtocolSupportedByEngine("dsh", "openai-completions")).toBe(true);
		});
	});

	describe("ModelAdminService 无 modelRuntime 运行兼容性", () => {
		it("在非 Pi 引擎下正常枚举服务商状态与配置", async () => {
			writeFileSync(
				join(testAgentDir, "auth.json"),
				JSON.stringify({
					anthropic: { type: "api_key", key: "sk-ant-test" },
				}),
				"utf8",
			);

			let receivedProviders: any[] = [];
			const admin = new ModelAdminService({
				agentDir: testAgentDir,
				emit: (msg) => {
					if (msg.type === "providers_status") {
						receivedProviders = msg.providers;
					}
				},
				flushSnapshot: () => {},
				isDisposed: () => false,
				pushModels: async () => {},
			});

			await admin.listProviders();
			expect(receivedProviders.length).toBeGreaterThan(0);
			const ant = receivedProviders.find((p) => p.id === "anthropic");
			expect(ant).toBeDefined();
			expect(ant?.configured).toBe(true);
			expect(ant?.source).toBe("stored");

			admin.dispose();
		});
	});

	describe("思考档位异步落盘与 pending 内存缓存", () => {
		it("保存后无需等待磁盘即可读到新档位，落盘后保留其他配置", async () => {
			const file = join(testAgentDir, "settings.json");
			writeFileSync(
				file,
				JSON.stringify({ defaultProvider: "keep", modelThinkingLevels: { "old/model": "low" } }),
				"utf8",
			);
			const saving = saveModelThinkingLevelToSettings("new/model", "high", testAgentDir);
			expect(getModelThinkingLevelFromSettings("new/model", testAgentDir)).toBe("high");
			await saving;
			const disk = JSON.parse(readFileSync(file, "utf8")) as {
				defaultProvider?: string;
				modelThinkingLevels?: Record<string, string>;
			};
			expect(disk.defaultProvider).toBe("keep");
			expect(disk.modelThinkingLevels).toEqual({ "old/model": "low", "new/model": "high" });
		});

		it("并发/连续保存不同模型按串行链合并，不互相覆盖", async () => {
			const file = join(testAgentDir, "settings.json");
			const saves = [
				saveModelThinkingLevelToSettings("m1", "low", testAgentDir),
				saveModelThinkingLevelToSettings("m2", "high", testAgentDir),
				saveModelThinkingLevelToSettings("m1", "medium", testAgentDir),
			];
			expect(getModelThinkingLevelFromSettings("m1", testAgentDir)).toBe("medium");
			await Promise.all(saves);
			const disk = JSON.parse(readFileSync(file, "utf8")) as { modelThinkingLevels?: Record<string, string> };
			expect(disk.modelThinkingLevels).toEqual({ m1: "medium", m2: "high" });
		});

		it("settings.json 损坏时同步拒绝且不污染 pending 缓存", () => {
			const file = join(testAgentDir, "settings.json");
			const broken = "{ broken";
			writeFileSync(file, broken, "utf8");
			expect(() => saveModelThinkingLevelToSettings("m1", "low", testAgentDir)).toThrow(/拒绝覆盖/);
			expect(getModelThinkingLevelFromSettings("m1", testAgentDir)).toBeUndefined();
			expect(readFileSync(file, "utf8")).toBe(broken);
		});

		it("flushModelThinkingLevelWrites 等待所有排队写入落盘", async () => {
			const file = join(testAgentDir, "settings.json");
			void saveModelThinkingLevelToSettings("m1", "low", testAgentDir);
			await flushModelThinkingLevelWrites();
			const disk = JSON.parse(readFileSync(file, "utf8")) as { modelThinkingLevels?: Record<string, string> };
			expect(disk.modelThinkingLevels).toEqual({ m1: "low" });
		});
	});

	describe("resolveCatalogThinkingLevels", () => {
		it("应从 agentDir/models.json 读取 thinkingLevelMap 并按真实支持档位过滤", () => {
			writeFileSync(
				join(testAgentDir, "models.json"),
				JSON.stringify({
					providers: {
						"wbapi-ant": {
							baseUrl: "https://example.com",
							api: "anthropic-messages",
							models: [
								{
									id: "cn:deepseek-v4.1-flash",
									reasoning: true,
									thinkingLevelMap: {
										off: null,
										minimal: null,
										low: "low",
										medium: null,
										high: "high",
										xhigh: null,
										max: "max",
									},
								},
								{
									id: "cn:plain-model",
									reasoning: true,
								},
							],
						},
					},
				}),
				"utf8",
			);

			const fallback = ["off", "low", "medium", "high", "xhigh", "max"];
			expect(resolveCatalogThinkingLevels("wbapi-ant/cn:deepseek-v4.1-flash", fallback, testAgentDir)).toEqual([
				"low",
				"high",
				"max",
			]);
			expect(resolveCatalogThinkingLevels("wbapi-ant/cn:plain-model", fallback, testAgentDir)).toEqual(fallback);
		});
	});
});
