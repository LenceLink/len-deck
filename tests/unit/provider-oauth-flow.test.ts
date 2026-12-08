import { describe, expect, it, vi } from "vitest";
import { ProviderOAuthFlowManager } from "../../server/provider-oauth-flow.js";

function makeHost() {
	const emitted: any[] = [];
	let disposed = false;
	const login = vi.fn(async (provider: string, mode: string, interaction: any) => {
		if (provider === "prompt-provider") {
			const value = await interaction.prompt({ type: "text", message: "Enter code", placeholder: "code" });
			emitted.push({ type: "login-value", value, mode });
		}
		if (provider === "slow-provider") {
			await new Promise<void>((resolve, reject) => {
				interaction.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		}
		return undefined;
	});
	const runtime = {
		getProvider: (id: string) =>
			["ok-provider", "prompt-provider", "slow-provider"].includes(id) ? { auth: { oauth: true } } : undefined,
		login,
	};
	const host = {
		modelRuntime: () => runtime,
		emit: (msg: any) => emitted.push(msg),
		isDisposed: () => disposed,
		onLoginSuccess: vi.fn(async () => {}),
	};
	return { host, emitted, login, setDisposed: (v: boolean) => (disposed = v) };
}

describe("ProviderOAuthFlowManager", () => {
	it("不支持 OAuth 的 provider 返回 null 并提示", () => {
		const { host, emitted } = makeHost();
		const manager = new ProviderOAuthFlowManager(host as any);
		expect(manager.start("unknown")).toBeNull();
		expect(emitted).toContainEqual(expect.objectContaining({ type: "notice", level: "error" }));
	});

	it("启动成功会发出 started，并在 login 完成后发出 result ok", async () => {
		const { host, emitted, login } = makeHost();
		const manager = new ProviderOAuthFlowManager(host as any);
		const id = manager.start("ok-provider");
		expect(id).toBeTruthy();
		expect(emitted).toContainEqual(expect.objectContaining({ type: "provider_oauth_started", flowId: id }));
		await vi.waitFor(() => expect(login).toHaveBeenCalled());
		await vi.waitFor(() =>
			expect(emitted).toContainEqual(expect.objectContaining({ type: "provider_oauth_result", flowId: id, ok: true })),
		);
	});

	it("同一 provider 复用同一个 flow id，不重复 login", () => {
		const { host, login } = makeHost();
		const manager = new ProviderOAuthFlowManager(host as any);
		const a = manager.start("ok-provider");
		const b = manager.start("ok-provider");
		expect(a).toBe(b);
		expect(login).toHaveBeenCalledTimes(1);
	});

	it("prompt 通过 reply 回填，list 能看到 prompt", async () => {
		const { host, emitted, login } = makeHost();
		const manager = new ProviderOAuthFlowManager(host as any);
		const flowId = manager.start("prompt-provider")!;
		await vi.waitFor(() =>
			expect(emitted.some((m) => m.type === "provider_oauth_prompt" && m.flowId === flowId)).toBe(true),
		);
		manager.list();
		const promptEvent = emitted.find((m) => m.type === "provider_oauth_prompt");
		expect(promptEvent.prompt).toEqual({ type: "text", message: "Enter code", placeholder: "code" });
		manager.reply(flowId, promptEvent.promptId, "123456");
		await vi.waitFor(() => expect(login).toHaveBeenCalled());
		await vi.waitFor(() => expect(emitted).toContainEqual({ type: "login-value", value: "123456", mode: "oauth" }));
	});

	it("cancel 会中止 flow，并发出 cancelled 结果", async () => {
		const { host, emitted } = makeHost();
		const manager = new ProviderOAuthFlowManager(host as any);
		const flowId = manager.start("slow-provider")!;
		manager.cancel(flowId);
		await vi.waitFor(() =>
			expect(emitted).toContainEqual(
				expect.objectContaining({ type: "provider_oauth_result", flowId, ok: false, cancelled: true }),
			),
		);
	});

	it("dispose 后不再启动新 flow", () => {
		const { host } = makeHost();
		const manager = new ProviderOAuthFlowManager(host as any);
		manager.dispose();
		expect(manager.start("ok-provider")).toBeNull();
	});
});
