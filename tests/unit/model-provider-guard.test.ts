import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ModelRuntime,
	createAgentSessionFromServices,
	createAgentSessionServices,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { resolveProviderCredential } from "../../server/model-resolver.js";
import {
	ProviderDisabledError,
	assertModelProviderEnabled,
	wrapModelRuntimeWithProviderGuard,
} from "../../server/model-provider-guard.js";

/** 造一个只带 models.json 的 agentDir：wbapi-ant 已关闭，wbapi-oi 仍启用。 */
function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-provider-guard-"));
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify(
			{
				providers: {
					"wbapi-ant": {
						enabled: false,
						api: "anthropic-messages",
						baseUrl: "https://ant.example.com",
						apiKey: "sk-ant-keep",
						models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }],
					},
					"wbapi-oi": {
						api: "openai-responses",
						baseUrl: "https://oi.example.com/v1",
						apiKey: "sk-oi-keep",
						models: [{ id: "gpt-5", name: "GPT-5" }],
					},
				},
			},
			null,
			2,
		),
	);
	return dir;
}

/** 假 runtime：记录真实被调用的次数，用来验证拦截发生在「连出去」之前。 */
function makeFakeRuntime(agentDir?: string) {
	const calls: string[] = [];
	const runtime = {
		...(agentDir ? { modelsPath: join(agentDir, "models.json") } : {}),
		streamSimple(model: { provider: string; id: string }) {
			calls.push(`streamSimple:${model.provider}/${model.id}`);
			return { result: async () => ({ ok: true }) };
		},
		completeSimple(model: { provider: string; id: string }) {
			calls.push(`completeSimple:${model.provider}/${model.id}`);
			return Promise.resolve({ ok: true });
		},
		refresh() {
			calls.push("refresh");
			return Promise.resolve();
		},
	};
	return { runtime, calls };
}

describe("已关闭服务商的模型一律不许连接", () => {
	it("assertModelProviderEnabled：关闭的抛双语错误，启用的/未知的放行", () => {
		const dir = makeAgentDir();
		try {
			expect(() => assertModelProviderEnabled("wbapi-ant", dir)).toThrow(ProviderDisabledError);
			expect(() => assertModelProviderEnabled("wbapi-ant", dir)).toThrow(/已在模型设置中关闭/);
			expect(() => assertModelProviderEnabled("wbapi-oi", dir)).not.toThrow();
			expect(() => assertModelProviderEnabled("不存在的服务商", dir)).not.toThrow();
			expect(() => assertModelProviderEnabled(undefined, dir)).not.toThrow();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("runtime 拦截：关闭服务商的请求在发出去之前就报错，启用的照常通过", async () => {
		const dir = makeAgentDir();
		try {
			const { runtime, calls } = makeFakeRuntime(dir);
			wrapModelRuntimeWithProviderGuard(runtime);

			expect(() => runtime.streamSimple({ provider: "wbapi-ant", id: "claude-sonnet-4" })).toThrow(
				ProviderDisabledError,
			);
			expect(() => runtime.completeSimple({ provider: "wbapi-ant", id: "claude-sonnet-4" })).toThrow(
				ProviderDisabledError,
			);
			// 关键：没有真的连出去（原方法一次都没被调到）
			expect(calls).toEqual([]);

			runtime.streamSimple({ provider: "wbapi-oi", id: "gpt-5" });
			await runtime.completeSimple({ provider: "wbapi-oi", id: "gpt-5" });
			expect(calls).toEqual(["streamSimple:wbapi-oi/gpt-5", "completeSimple:wbapi-oi/gpt-5"]);

			// 非请求方法（刷新列表等）不受影响
			await runtime.refresh();
			expect(calls).toContain("refresh");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("重复包装幂等：不会把原方法套两层", () => {
		const dir = makeAgentDir();
		try {
			const { runtime, calls } = makeFakeRuntime(dir);
			wrapModelRuntimeWithProviderGuard(runtime, dir);
			wrapModelRuntimeWithProviderGuard(runtime, dir);
			runtime.streamSimple({ provider: "wbapi-oi", id: "gpt-5" });
			expect(calls).toEqual(["streamSimple:wbapi-oi/gpt-5"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("显式 agentDir 优先于 runtime 推导出的目录", () => {
		const disabledDir = makeAgentDir();
		const otherDir = mkdtempSync(join(tmpdir(), "pi-provider-guard-other-"));
		try {
			// runtime 的 modelsPath 指向一个没有关闭项的空目录
			writeFileSync(join(otherDir, "models.json"), JSON.stringify({ providers: {} }, null, 2));
			const { runtime } = makeFakeRuntime(otherDir);
			wrapModelRuntimeWithProviderGuard(runtime, disabledDir);
			expect(() => runtime.streamSimple({ provider: "wbapi-ant", id: "claude-sonnet-4" })).toThrow(
				ProviderDisabledError,
			);
		} finally {
			rmSync(disabledDir, { recursive: true, force: true });
			rmSync(otherDir, { recursive: true, force: true });
		}
	});

	it("模型设置页仍能读到关闭服务商的凭据（关闭只挡连接，不挡配置）", () => {
		const dir = makeAgentDir();
		try {
			const cred = resolveProviderCredential(dir, "wbapi-ant");
			expect(cred.apiKey).toBe("sk-ant-keep");
			expect(cred.baseUrl).toBe("https://ant.example.com");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("真 SDK runtime：getModel 仍能解析（列表/配置照旧），但请求被拦在发出去之前", async () => {
		const dir = makeAgentDir();
		try {
			writeFileSync(join(dir, "auth.json"), JSON.stringify({}));
			const runtime = await ModelRuntime.create({
				authPath: join(dir, "auth.json"),
				modelsPath: join(dir, "models.json"),
			});
			// 旧会话就是靠 getModel 把已关闭服务商的模型恢复回来的，这里不能拦。
			const model = runtime.getModel("wbapi-ant", "claude-sonnet-4");
			expect(model?.provider).toBe("wbapi-ant");

			wrapModelRuntimeWithProviderGuard(runtime);
			const context = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] };
			// 同步抛：请求根本不会落到 fetch（baseUrl 指向不存在的端口，真发出去就是另一类报错）。
			expect(() => runtime.streamSimple(model as never, context as never, {})).toThrow(ProviderDisabledError);
			// 同步抛（`completeSimple` 内部转调 `streamSimple`，同样是同步抛）：请求不会落到 fetch。
			expect(() => runtime.completeSimple(model as never, context as never, {})).toThrow(ProviderDisabledError);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("真会话：旧会话拿已关闭服务商的模型发消息，得到错误气泡而不是真连出去", async () => {
		const agentDir = makeAgentDir();
		const cwd = mkdtempSync(join(tmpdir(), "pi-provider-guard-cwd-"));
		try {
			// baseUrl 指向不存在的端口：真发出去就是连接错误，命中不了下面的提示。
			writeFileSync(
				join(agentDir, "models.json"),
				JSON.stringify({
					providers: {
						"wbapi-ant": {
							enabled: false,
							api: "anthropic-messages",
							baseUrl: "http://127.0.0.1:9",
							apiKey: "sk-ant-keep",
							models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }],
						},
					},
				}),
			);
			writeFileSync(join(agentDir, "auth.json"), JSON.stringify({}));
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				resourceLoaderOptions: { skillsOverride: (res) => ({ ...res, skills: [] }) },
			});
			wrapModelRuntimeWithProviderGuard(services.modelRuntime, agentDir);
			// 旧会话就是靠 getModel 把模型恢复回来的。
			const model = services.modelRuntime.getModel("wbapi-ant", "claude-sonnet-4");
			const created = await createAgentSessionFromServices({
				services,
				sessionManager: SessionManager.inMemory(cwd),
				model: model as never,
			});
			await created.session.sendUserMessage("hi");
			const last = created.session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "message")
				.at(-1) as { message?: { stopReason?: string; errorMessage?: string } } | undefined;
			expect(last?.message?.stopReason).toBe("error");
			expect(last?.message?.errorMessage).toContain("已在模型设置中关闭");
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
			rmSync(cwd, { recursive: true, force: true });
		}
	}, 120_000);
});
