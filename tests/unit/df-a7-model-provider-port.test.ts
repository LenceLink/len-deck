/**
 * DF-A7 · ModelProviderSession 端口化守卫。
 *
 * 覆盖：
 * 1. createStandardModelProviderPort 默认透传到 modelAdmin（含 testConnection / setProviderEnabled 映射与语言参数）；
 * 2. 三引擎差异钩子覆写、可选方法挂载、enrichModels 语言差异；
 * 3. 三引擎 get models() WeakMap 惰性缓存与旧扁平薄壳静态/原型零残留。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ClientSession } from "../../server/agent-service.js";
import type { ModelProviderPort } from "../../server/contracts/session-slices.js";
import {
	createStandardModelProviderPort,
	type StandardModelProviderPortOptions,
} from "../../server/domains/session-core/index.js";
import { DshClientSession } from "../../server/dsh/dsh-agent-service.js";
import type { ModelAdminService } from "../../server/model-admin.js";
import { UniversalSession } from "../../server/universal/universal-session.js";

function makeAdmin() {
	return {
		setProviderApiKey: vi.fn(async () => {}),
		clearProviderApiKey: vi.fn(async () => {}),
		startProviderOAuth: vi.fn(() => "flow-1"),
		replyProviderOAuth: vi.fn(),
		cancelProviderOAuth: vi.fn(),
		listProviderOAuthFlows: vi.fn(),
		logoutProviderOAuth: vi.fn(async () => {}),
		listModelsConfig: vi.fn(async () => {}),
		reloadModelsConfig: vi.fn(async () => {}),
		saveModelConfig: vi.fn(async () => {}),
		setProviderEnabled: vi.fn(async () => {}),
		deleteModelConfig: vi.fn(async () => {}),
		listProviders: vi.fn(async () => {}),
		listProviderKeys: vi.fn(),
		addProviderKey: vi.fn(async () => {}),
		activateProviderKey: vi.fn(async () => true),
		removeProviderKey: vi.fn(async () => {}),
		fetchModelsList: vi.fn(async () => {}),
		testConnection: vi.fn(async () => {}),
		refreshProviderModels: vi.fn(async () => {}),
		refreshBuiltinModels: vi.fn(async () => {}),
		appendBuiltinModel: vi.fn(async () => {}),
		cloneProvider: vi.fn(async () => {}),
		enrichModels: vi.fn(async (..._args: unknown[]) => {}),
		abortEnrichModels: vi.fn(),
	};
}

type FakeAdmin = ReturnType<typeof makeAdmin>;

function makeBaseOptions(admin: FakeAdmin, overrides: Partial<StandardModelProviderPortOptions> = {}) {
	const listModels = vi.fn(async () => {});
	const setModel = vi.fn(async () => {});
	const setThinking = vi.fn();
	const installPiAgent = vi.fn(async () => {});
	const options: StandardModelProviderPortOptions = {
		getModelAdmin: () => admin as unknown as ModelAdminService,
		listModels,
		setModel,
		setThinking,
		installPiAgent,
		...overrides,
	};
	return { options, listModels, setModel, setThinking, installPiAgent };
}

describe("createStandardModelProviderPort · 默认透传 modelAdmin", () => {
	it("核心方法与全部模型/供应商方法按参数映射转发到 modelAdmin", async () => {
		const admin = makeAdmin();
		const getLang = () => "zh";
		const setDefaultModel = vi.fn(async () => {});
		const clearDefaultModel = vi.fn();
		const { options, listModels, setModel, setThinking, installPiAgent } = makeBaseOptions(admin, {
			getLang,
			setDefaultModel,
			clearDefaultModel,
		});
		const port = createStandardModelProviderPort(options);

		await port.listModels();
		await port.setModel("m-1");
		await port.setDefaultModel?.("m-2");
		port.clearDefaultModel?.();
		port.setThinking("high");
		await port.installPiAgent();
		expect(listModels).toHaveBeenCalledTimes(1);
		expect(setModel).toHaveBeenCalledWith("m-1");
		expect(setDefaultModel).toHaveBeenCalledWith("m-2");
		expect(clearDefaultModel).toHaveBeenCalledTimes(1);
		expect(setThinking).toHaveBeenCalledWith("high");
		expect(installPiAgent).toHaveBeenCalledTimes(1);

		await port.setProviderApiKey("p1", "k1");
		await port.clearProviderApiKey("p1");
		port.startProviderOAuth("p1");
		port.replyProviderOAuth("f1", "pr1", "v1");
		port.cancelProviderOAuth("f1");
		port.listProviderOAuthFlows();
		await port.logoutProviderOAuth("p1");
		await port.listModelsConfig();
		await port.reloadModelsConfig();
		await port.saveModelConfig("pid", { models: [] });
		await port.setModelProviderEnabled("pid", false);
		await port.deleteModelConfig("pid");
		await port.listProviders();
		port.listProviderKeys();
		await port.addProviderKey("p1", "k2", "备用");
		await port.activateProviderKey("p1", "备用");
		await port.removeProviderKey("p1", "备用");
		await port.fetchModelsList(1, "https://api.test", "k", true, "openai", "pid");
		await port.testModelConnection?.(2, "https://api.test", "k", false, "anthropic", "pid2");
		await port.refreshProviderModels("pid", 3);
		await port.refreshBuiltinModels(4);
		await port.appendBuiltinModel("pid", { id: "m" }, 5);
		await port.cloneProvider("pid", 6);
		await port.enrichModels(7, ["a"], { a: "hint" });
		port.abortEnrichModels(7);

		expect(admin.setProviderApiKey).toHaveBeenCalledWith("p1", "k1");
		expect(admin.clearProviderApiKey).toHaveBeenCalledWith("p1");
		expect(admin.startProviderOAuth).toHaveBeenCalledWith("p1");
		expect(admin.replyProviderOAuth).toHaveBeenCalledWith("f1", "pr1", "v1");
		expect(admin.cancelProviderOAuth).toHaveBeenCalledWith("f1");
		expect(admin.listProviderOAuthFlows).toHaveBeenCalledTimes(1);
		expect(admin.logoutProviderOAuth).toHaveBeenCalledWith("p1");
		expect(admin.listModelsConfig).toHaveBeenCalledTimes(1);
		expect(admin.reloadModelsConfig).toHaveBeenCalledTimes(1);
		expect(admin.saveModelConfig).toHaveBeenCalledWith("pid", { models: [] });
		expect(admin.setProviderEnabled).toHaveBeenCalledWith("pid", false);
		expect(admin.deleteModelConfig).toHaveBeenCalledWith("pid");
		expect(admin.listProviders).toHaveBeenCalledTimes(1);
		expect(admin.listProviderKeys).toHaveBeenCalledTimes(1);
		expect(admin.addProviderKey).toHaveBeenCalledWith("p1", "k2", "备用");
		expect(admin.activateProviderKey).toHaveBeenCalledWith("p1", "备用");
		expect(admin.removeProviderKey).toHaveBeenCalledWith("p1", "备用");
		expect(admin.fetchModelsList).toHaveBeenCalledWith(1, "https://api.test", "k", true, "openai", getLang, "pid");
		expect(admin.testConnection).toHaveBeenCalledWith(2, "https://api.test", "k", false, "anthropic", getLang, "pid2");
		expect(admin.refreshProviderModels).toHaveBeenCalledWith("pid", 3, getLang);
		expect(admin.refreshBuiltinModels).toHaveBeenCalledWith(4);
		expect(admin.appendBuiltinModel).toHaveBeenCalledWith("pid", { id: "m" }, 5);
		expect(admin.cloneProvider).toHaveBeenCalledWith("pid", 6);
		expect(admin.enrichModels).toHaveBeenCalledWith(7, ["a"], { a: "hint" });
		expect(admin.enrichModels.mock.calls[0]).toHaveLength(3);
		expect(admin.abortEnrichModels).toHaveBeenCalledWith(7);
	});

	it("enrichUseLang=true 时 enrichModels 传 getLang（Pi 原行为）", async () => {
		const admin = makeAdmin();
		const getLang = () => "en";
		const { options } = makeBaseOptions(admin, { getLang, enrichUseLang: true });
		const port = createStandardModelProviderPort(options);
		await port.enrichModels(9, ["x"], { x: "y" });
		expect(admin.enrichModels).toHaveBeenCalledWith(9, ["x"], { x: "y" }, getLang);
	});
});

describe("createStandardModelProviderPort · 覆写钩子与可选方法挂载", () => {
	it("传入钩子时优先走钩子，不调用 modelAdmin 对应方法", async () => {
		const admin = makeAdmin();
		const hooks = {
			setProviderApiKey: vi.fn(async () => {}),
			clearProviderApiKey: vi.fn(async () => {}),
			saveModelConfig: vi.fn(async () => {}),
			setModelProviderEnabled: vi.fn(async () => {}),
			deleteModelConfig: vi.fn(async () => {}),
			addProviderKey: vi.fn(async () => {}),
			activateProviderKey: vi.fn(async () => {}),
			removeProviderKey: vi.fn(async () => {}),
		};
		const { options } = makeBaseOptions(admin, hooks);
		const port = createStandardModelProviderPort(options);

		await port.setProviderApiKey("p", "k");
		await port.clearProviderApiKey("p");
		await port.saveModelConfig("pid", { a: 1 });
		await port.setModelProviderEnabled("pid", true);
		await port.deleteModelConfig("pid");
		await port.addProviderKey("p", "k", "n");
		await port.activateProviderKey("p", "n");
		await port.removeProviderKey("p", "n");

		expect(hooks.setProviderApiKey).toHaveBeenCalledWith("p", "k");
		expect(hooks.clearProviderApiKey).toHaveBeenCalledWith("p");
		expect(hooks.saveModelConfig).toHaveBeenCalledWith("pid", { a: 1 });
		expect(hooks.setModelProviderEnabled).toHaveBeenCalledWith("pid", true);
		expect(hooks.deleteModelConfig).toHaveBeenCalledWith("pid");
		expect(hooks.addProviderKey).toHaveBeenCalledWith("p", "k", "n");
		expect(hooks.activateProviderKey).toHaveBeenCalledWith("p", "n");
		expect(hooks.removeProviderKey).toHaveBeenCalledWith("p", "n");
		expect(admin.setProviderApiKey).not.toHaveBeenCalled();
		expect(admin.clearProviderApiKey).not.toHaveBeenCalled();
		expect(admin.saveModelConfig).not.toHaveBeenCalled();
		expect(admin.setProviderEnabled).not.toHaveBeenCalled();
		expect(admin.deleteModelConfig).not.toHaveBeenCalled();
		expect(admin.addProviderKey).not.toHaveBeenCalled();
		expect(admin.activateProviderKey).not.toHaveBeenCalled();
		expect(admin.removeProviderKey).not.toHaveBeenCalled();
	});

	it("setDefaultModel / clearDefaultModel 仅在传入时挂载", () => {
		const admin = makeAdmin();
		const { options } = makeBaseOptions(admin);
		const port = createStandardModelProviderPort(options);
		expect(port.setDefaultModel).toBeUndefined();
		expect(port.clearDefaultModel).toBeUndefined();
		expect(typeof port.testModelConnection).toBe("function");
	});
});

describe("三引擎 models 端口 · WeakMap 缓存、差异保留与旧薄壳零残留", () => {
	const ENGINE_CASES = [
		{ name: "ClientSession", proto: ClientSession.prototype },
		{ name: "DshClientSession", proto: DshClientSession.prototype },
		{ name: "UniversalSession", proto: UniversalSession.prototype },
	] as const;

	const REMOVED_FLAT_METHODS = [
		"installPiAgent",
		"setProviderApiKey",
		"clearProviderApiKey",
		"startProviderOAuth",
		"replyProviderOAuth",
		"cancelProviderOAuth",
		"listProviderOAuthFlows",
		"logoutProviderOAuth",
		"listModelsConfig",
		"reloadModelsConfig",
		"saveModelConfig",
		"setModelProviderEnabled",
		"deleteModelConfig",
		"listProviders",
		"listProviderKeys",
		"addProviderKey",
		"activateProviderKey",
		"removeProviderKey",
		"fetchModelsList",
		"testModelConnection",
		"refreshProviderModels",
		"refreshBuiltinModels",
		"appendBuiltinModel",
		"cloneProvider",
		"enrichModels",
		"abortEnrichModels",
	] as const;

	it("三引擎 get models() 返回 WeakMap 缓存的同一端口实例", () => {
		for (const { name, proto } of ENGINE_CASES) {
			const desc = Object.getOwnPropertyDescriptor(proto, "models");
			expect(typeof desc?.get, `${name} 必须提供 models getter`).toBe("function");
			const instance = Object.create(proto) as { models: ModelProviderPort };
			const first = instance.models;
			expect(first, `${name}.models 必须惰性缓存同一实例`).toBe(instance.models);
			expect(typeof first.listModels).toBe("function");
			expect(typeof first.enrichModels).toBe("function");
		}
	});

	it("Pi 在 enrichModels 传 getLang，DSH/Universal 不传（原差异 100% 保留）", async () => {
		const cases = [
			{ name: "ClientSession", proto: ClientSession.prototype, expectLang: true },
			{ name: "DshClientSession", proto: DshClientSession.prototype, expectLang: false },
			{ name: "UniversalSession", proto: UniversalSession.prototype, expectLang: false },
		] as const;
		for (const { name, proto, expectLang } of cases) {
			const admin = makeAdmin();
			const instance = Object.create(proto) as {
				models: ModelProviderPort;
				modelAdmin: FakeAdmin;
				getLang: () => string;
			};
			Object.defineProperty(instance, "modelAdmin", { value: admin, configurable: true });
			Object.defineProperty(instance, "getLang", { value: () => "zh", configurable: true });
			await instance.models.enrichModels(11, ["m"], undefined);
			const call = admin.enrichModels.mock.calls[0] as unknown[];
			expect(call.length, `${name}.models.enrichModels 参数个数`).toBe(expectLang ? 4 : 3);
			if (expectLang) {
				expect((call[3] as () => string)()).toBe("zh");
			}
		}
	});

	it("旧 provider/config/key/oauth/enrich 扁平方法不再存在于三引擎原型", () => {
		for (const { name, proto } of ENGINE_CASES) {
			for (const method of REMOVED_FLAT_METHODS) {
				expect(
					Object.getOwnPropertyDescriptor(proto, method),
					`${name}.${method} 不应再作为顶层扁平方法存在`,
				).toBeUndefined();
			}
		}
	});

	it("三引擎源码静态守卫：通过 createStandardModelProviderPort 暴露 models，且零旧薄壳定义", () => {
		const files = [
			"server/agent-service.ts",
			"server/dsh/dsh-agent-service.ts",
			"server/universal/universal-session.ts",
		];
		for (const rel of files) {
			const src = readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");
			expect(src, `${rel} 必须提供 get models(): ModelProviderPort`).toMatch(/\bget models\(\): ModelProviderPort \{/);
			expect(src, `${rel} 必须通过 createStandardModelProviderPort 装配 models 端口`).toContain(
				"createStandardModelProviderPort({",
			);
			for (const method of REMOVED_FLAT_METHODS) {
				expect(src, `${rel} 不应再定义顶层薄壳 ${method}`).not.toMatch(
					new RegExp(`^\\t(?:async\\s+)?${method}\\s*\\(`, "m"),
				);
			}
		}
	});
});
