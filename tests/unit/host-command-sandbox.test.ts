/**
 * 宿主命令总线单域试点守卫（架构重构 10.2b）。
 *
 * 覆盖：
 *   1. 沙盒命令经 `HostCommandContext` 派发命中、非沙盒命令不认领（返回 false）；
 *   2. 工作区绑定类命令（create / reset / persist / promote）仍进工作区命令队列且串行；
 *   3. 失败路径：异常被捕获并翻译成中英双语 `emitNotice`，不冒泡成 unhandled rejection；
 *   4. 适配层不伪造能力（未接线 `send` 时保持 undefined），`enqueueWorkspaceCommand` 与会话同键串行。
 */
import { describe, expect, it, vi } from "vitest";
import type { ClientMessage } from "../../server/protocol.js";
import {
	handleSandboxMessage,
	SANDBOX_HOST_COMMAND_HANDLERS,
	type SandboxCommandSession,
} from "../../server/routes/dispatch/dispatch-sandbox.js";
import { buildHostCommandContext, dispatchHostCommand } from "../../server/routes/dispatch/host-command-bus.js";

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 会话假体：只实现沙盒切片与提示通道，其余能力按需覆盖。 */
function makeSession(overrides: Partial<SandboxCommandSession> = {}) {
	const emitNotice = vi.fn();
	const session = { emitNotice, ...overrides } as unknown as SandboxCommandSession;
	return { session, emitNotice };
}

describe("HostCommandContext 沙盒命令派发", () => {
	it("沙盒命令由总线认领，非沙盒命令返回 false", () => {
		const { session } = makeSession();
		const ctx = buildHostCommandContext(session);
		const sandboxCommands: ClientMessage[] = [
			{ type: "create_sandbox", name: "sbx" },
			{ type: "reset_sandbox", path: "/sandbox" },
			{ type: "persist_sandbox", path: "/sandbox" },
			{ type: "promote_sandbox", targetPath: "/target", path: "/sandbox" },
			{ type: "diff_sandbox", path: "/sandbox", requestId: "req-1" },
			{ type: "apply_sandbox_to_source", path: "/sandbox", expectedRevision: "rev-1" },
			{ type: "destroy_sandbox", path: "/sandbox" },
		];
		for (const msg of sandboxCommands) {
			expect(dispatchHostCommand(msg, ctx, SANDBOX_HOST_COMMAND_HANDLERS), `${msg.type} 应被沙盒域认领`).toBe(true);
		}

		// 同属文件域但非沙盒的命令必须交回下游，避免总线吞掉文件域分支。
		for (const msg of [
			{ type: "list_files", path: "/work" },
			{ type: "set_cwd", path: "/work" },
			{ type: "scm_status", reqId: 1 },
		] as ClientMessage[]) {
			expect(dispatchHostCommand(msg, ctx, SANDBOX_HOST_COMMAND_HANDLERS), `${msg.type} 不应被沙盒域认领`).toBe(false);
		}
	});

	it("create_sandbox 进工作区队列，透传选项并排在其他工作区命令之后", async () => {
		const order: string[] = [];
		const createSandbox = vi.fn(async (opts: { name?: string; sourcePath?: string; ephemeral?: boolean }) => {
			await delay(5);
			order.push(`create:${opts.name}`);
		});
		const { session } = makeSession({ createSandbox });
		const ctx = buildHostCommandContext(session);

		expect(
			handleSandboxMessage({ type: "create_sandbox", name: "sbx", sourcePath: "/src", ephemeral: true }, ctx),
		).toBe(true);
		// 队列未落定时后续工作区命令不得抢跑
		void ctx.enqueueWorkspaceCommand(async () => {
			order.push("after");
		});

		await vi.waitFor(() => expect(order).toEqual(["create:sbx", "after"]));
		expect(createSandbox).toHaveBeenCalledWith({ name: "sbx", sourcePath: "/src", ephemeral: true });
	});

	it("reset / persist / promote 同样入队并按原参数调用", async () => {
		const resetSandbox = vi.fn(async () => {});
		const persistSandbox = vi.fn(async () => {});
		const promoteSandbox = vi.fn(async () => {});
		const { session } = makeSession({ resetSandbox, persistSandbox, promoteSandbox });
		const ctx = buildHostCommandContext(session);

		expect(handleSandboxMessage({ type: "reset_sandbox", path: "/sbx-a" }, ctx)).toBe(true);
		expect(handleSandboxMessage({ type: "persist_sandbox", path: "/sbx-b" }, ctx)).toBe(true);
		expect(
			handleSandboxMessage(
				{ type: "promote_sandbox", targetPath: "/target", path: "/sbx-c", switchToTarget: true },
				ctx,
			),
		).toBe(true);

		await vi.waitFor(() => expect(promoteSandbox).toHaveBeenCalled());
		expect(resetSandbox).toHaveBeenCalledWith("/sbx-a");
		expect(persistSandbox).toHaveBeenCalledWith("/sbx-b");
		expect(promoteSandbox).toHaveBeenCalledWith("/target", "/sbx-c", true);
	});

	it("diff / apply / destroy 不入队，按原参数直接派发", () => {
		const diffSandbox = vi.fn();
		const applySandboxToSource = vi.fn();
		const destroySandbox = vi.fn();
		const { session } = makeSession({ diffSandbox, applySandboxToSource, destroySandbox });
		const ctx = buildHostCommandContext(session);

		expect(handleSandboxMessage({ type: "diff_sandbox", path: "/sbx", requestId: "req-9" }, ctx)).toBe(true);
		expect(
			handleSandboxMessage({ type: "apply_sandbox_to_source", path: "/sbx", expectedRevision: "rev-9" }, ctx),
		).toBe(true);
		expect(handleSandboxMessage({ type: "destroy_sandbox", path: "/sbx" }, ctx)).toBe(true);

		expect(diffSandbox).toHaveBeenCalledWith("/sbx", "req-9");
		expect(applySandboxToSource).toHaveBeenCalledWith("/sbx", "rev-9");
		expect(destroySandbox).toHaveBeenCalledWith("/sbx");
	});

	it("create_sandbox 失败时捕获异常并 emitNotice 中英双语提示", async () => {
		const createSandbox = vi.fn(async () => {
			throw new Error("disk full");
		});
		const { session, emitNotice } = makeSession({ createSandbox });
		const ctx = buildHostCommandContext(session);

		expect(handleSandboxMessage({ type: "create_sandbox", name: "sbx" }, ctx)).toBe(true);

		await vi.waitFor(() => expect(emitNotice).toHaveBeenCalled());
		expect(emitNotice).toHaveBeenCalledWith("error", "创建沙盒失败：disk full", "Failed to create sandbox: disk full");
	});

	it("未接线 send 时不伪造回包通道，emitNotice 委托会话", () => {
		const { session, emitNotice } = makeSession();
		const ctx = buildHostCommandContext(session);
		expect(ctx.send).toBeUndefined();
		expect(ctx.session).toBe(session);

		ctx.emitNotice("warning", "中文", "English");
		expect(emitNotice).toHaveBeenCalledWith("warning", "中文", "English");

		const send = vi.fn();
		expect(buildHostCommandContext(session, { send }).send).toBe(send);
	});
});
