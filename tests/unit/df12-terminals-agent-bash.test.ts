import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeCliConfig } from "../../server/protocol.js";
import { TerminalManager } from "../../server/terminals.js";

vi.mock("node-pty", () => ({ spawn: vi.fn() }));

describe("DF-12 终端 agentBash 配额边界", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.clearAllMocks();
	});

	it("create 不再从历史同名终端继承 agentBash 绕过终端上限", async () => {
		const { spawn } = await import("node-pty");
		vi.stubEnv("PI_MAX_TERMINALS", "2");
		const tm = new TerminalManager(() => {}, "/tmp");
		const terms = (tm as unknown as { terms: Map<string, unknown> }).terms;
		terms.set("user-1", { id: "user-1", agentBash: false });
		terms.set("user-2", { id: "user-2", agentBash: false });
		const history = (tm as unknown as { history: Map<string, unknown> }).history;
		history.set("reused", { id: "reused", agentBash: true });
		const result = tm.create("reused", "/tmp", 80, 24, "/tmp");
		expect(result).toBeNull();
		expect(spawn).not.toHaveBeenCalled();
	});

	it("createNativeCli 显式透传 opts.agentBash 给 ensureSpawnAllowed", async () => {
		const tm = new TerminalManager(() => {}, "/tmp");
		tm.nativeCliRuntime = {} as never;
		const spy = vi
			.spyOn(
				tm as unknown as { ensureSpawnAllowed: (id: string, agentBash?: boolean) => boolean },
				"ensureSpawnAllowed",
			)
			.mockReturnValue(false);
		const nativeCli: NativeCliConfig = { preset: "custom", executable: process.execPath, args: ["interactive.js"] };
		expect(await tm.createNativeCli("cli-a", "/tmp", 80, 24, "/tmp", "CLI", { nativeCli, agentBash: true })).toBeNull();
		expect(spy).toHaveBeenCalledWith("cli-a", true);
		expect(await tm.createNativeCli("cli-b", "/tmp", 80, 24, "/tmp", "CLI", { nativeCli })).toBeNull();
		expect(spy).toHaveBeenCalledWith("cli-b", false);
	});
});
