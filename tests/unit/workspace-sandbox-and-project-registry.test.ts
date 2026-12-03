import { describe, expect, it, vi } from "vitest";
import {
	buildRemovedProjectKeys,
	mergeProjectLists,
	pickFallbackCwdAfterProjectRemoval,
	resolveEngineProjectList,
} from "../../server/domains/project-registry.js";
import {
	createWorkspaceSandbox,
	destroyWorkspaceSandbox,
	removeHostWorktree,
	type WorkspaceSandboxHost,
} from "../../server/domains/workspace-sandbox.js";
import type { SandboxInfo, ServerMessage, WorktreeInfo } from "../../server/protocol.js";
import type { SandboxManager } from "../../server/sandbox-service.js";

describe("4.4 project-registry", () => {
	it("merges multi-engine project lists, keeps max lastUsed, and filters tombstones/dead sandboxes", () => {
		const sandboxesRoot = "/tmp/sandboxes";
		const liveSbx: SandboxInfo = {
			id: "sbx-1",
			name: "sbx-1",
			path: "/tmp/sandboxes/sbx-1",
			ephemeral: false,
			createdAt: 100,
		};
		const removedKeys = buildRemovedProjectKeys(["/work/deleted-repo"]);

		const merged = mergeProjectLists(
			[
				[
					{ path: "/work/app", lastUsed: 10 },
					{ path: "/work/deleted-repo", lastUsed: 999 },
					{ path: "/tmp/sandboxes/dead-sbx", lastUsed: 500 },
				],
				[
					{ path: "/work/app", lastUsed: 42 },
					{ path: "/tmp/sandboxes/sbx-1", lastUsed: 100, sandbox: liveSbx },
				],
			],
			{
				removedKeys,
				sandboxes: {
					sandboxesRoot,
					getByCwd: (p) => (p === liveSbx.path ? liveSbx : undefined),
				},
			},
		);

		expect(merged).toEqual([
			{ path: "/tmp/sandboxes/sbx-1", lastUsed: 100, sandbox: liveSbx },
			{ path: "/work/app", lastUsed: 42 },
		]);
	});

	it("does not re-inject tombstoned currentCwd in resolveEngineProjectList", () => {
		const list = resolveEngineProjectList({
			recentProjects: [{ path: "/work/app", lastUsed: 50 }],
			currentCwd: "/work/deleted",
			removedPaths: ["/work/deleted"],
			sandboxes: {
				sandboxesRoot: "/tmp/sandboxes",
				getByCwd: () => undefined,
				list: () => [],
			},
		});
		expect(list).toEqual([{ path: "/work/app", lastUsed: 50 }]);
	});

	it("picks fallback cwd excluding removed project", () => {
		const next = pickFallbackCwdAfterProjectRemoval("/work/a", [
			{ path: "/work/a", lastUsed: 100 },
			{ path: "/work/b", lastUsed: 80 },
		]);
		expect(next).toBe("/work/b");
	});
});

describe("4.4 workspace-sandbox", () => {
	it("emits error notice when engine does not support createWorkspaceSandbox", async () => {
		const emitted: ServerMessage[] = [];
		const host = {
			cwd: "/work/app",
			sandboxes: {} as SandboxManager,
			getLang: () => "zh" as const,
			emit: (m: ServerMessage) => emitted.push(m),
			setCwd: vi.fn(async () => {}),
			pushProjects: vi.fn(async () => {}),
			flushSnapshot: vi.fn(),
			removeProjectFromStore: vi.fn(),
		} satisfies WorkspaceSandboxHost;

		await createWorkspaceSandbox(host, { name: "test" }, "engine unsupported");
		expect(emitted).toHaveLength(1);
		expect(emitted[0]).toMatchObject({ type: "notice", level: "error" });
	});

	it("evacuates cwd, cleans sandbox conversations, removes store project on destroyWorkspaceSandbox", async () => {
		const sbx: SandboxInfo = {
			id: "sbx-1",
			name: "sbx-1",
			path: "/tmp/sandboxes/sbx-1",
			sourcePath: "/work/app",
			ephemeral: true,
			createdAt: 100,
		};
		let currentCwd = "/tmp/sandboxes/sbx-1/sub";
		const calls: string[] = [];
		const emitted: ServerMessage[] = [];

		const sandboxes = {
			sandboxesRoot: "/tmp/sandboxes",
			get: (id: string) => (id === "sbx-1" ? sbx : undefined),
			getByCwd: () => sbx,
			withLifecycle: async (_id: string, fn: (info: SandboxInfo, l: { destroy: () => Promise<void> }) => Promise<unknown>) =>
				fn(sbx, {
					destroy: async () => {
						calls.push("lifecycle.destroy");
					},
				}),
		} as unknown as SandboxManager;

		const host: WorkspaceSandboxHost = {
			get cwd() {
				return currentCwd;
			},
			sandboxes,
			getLang: () => "en",
			emit: (m) => emitted.push(m),
			setCwd: async (next) => {
				calls.push(`setCwd:${next}`);
				currentCwd = next;
			},
			pushProjects: async () => {
				calls.push("pushProjects");
			},
			flushSnapshot: () => {
				calls.push("flushSnapshot");
			},
			removeProjectFromStore: (p) => calls.push(`removeStore:${p}`),
			resolveSandboxFallbackCwd: async () => "/work/app",
			cleanupSandboxConversations: async (p) => {
				calls.push(`cleanupConvs:${p}`);
			},
		};

		await destroyWorkspaceSandbox(host, "sbx-1");
		expect(calls).toEqual([
			"setCwd:/work/app",
			"cleanupConvs:/tmp/sandboxes/sbx-1",
			"lifecycle.destroy",
			"removeStore:/tmp/sandboxes/sbx-1",
			"pushProjects",
			"flushSnapshot",
		]);
		expect(emitted.some((m) => m.type === "notice" && m.level === "info")).toBe(true);
	});

	it("switches back to mainPath before removing current worktree in removeHostWorktree", async () => {
		const calls: string[] = [];
		const wt: WorktreeInfo = {
			isLinkedWorktree: true,
			currentPath: "/work/repo-wt",
			branch: "feat",
			mainPath: "/work/repo",
			linkedWorktrees: [],
		};
		let currentCwd = "/work/repo-wt";
		const host: WorkspaceSandboxHost = {
			get cwd() {
				return currentCwd;
			},
			sandboxes: {} as SandboxManager,
			getLang: () => "zh",
			emit: (m) => calls.push(`emit:${m.type}`),
			setCwd: async (p) => {
				calls.push(`setCwd:${p}`);
				currentCwd = p;
			},
			pushProjects: async () => {},
			flushSnapshot: () => calls.push("flushSnapshot"),
			removeProjectFromStore: () => {},
			getWorktreeInfo: () => wt,
			setWorktreeInfo: () => calls.push("setWorktreeInfo"),
		};

		// 只验证切回主仓库动作与错误处理路径（真 git removeWorktree 在真实目录不存在时会报错并被优雅捕获）
		await removeHostWorktree(host, "/work/repo-wt", false);
		expect(calls[0]).toBe("setCwd:/work/repo");
		expect(calls).toContain("emit:notice");
	});

	it("switches back to mainPath when cwd is inside a subpath of removed worktree", async () => {
		const calls: string[] = [];
		const wt: WorktreeInfo = {
			isLinkedWorktree: true,
			currentPath: "/work/repo-wt",
			branch: "feat",
			mainPath: "/work/repo",
			linkedWorktrees: [],
		};
		let currentCwd = "/work/repo-wt/packages/app";
		const host: WorkspaceSandboxHost = {
			get cwd() {
				return currentCwd;
			},
			sandboxes: {} as SandboxManager,
			getLang: () => "zh",
			emit: (m) => calls.push(`emit:${m.type}`),
			setCwd: async (p) => {
				calls.push(`setCwd:${p}`);
				currentCwd = p;
			},
			pushProjects: async () => {},
			flushSnapshot: () => {},
			removeProjectFromStore: () => {},
			getWorktreeInfo: () => wt,
		};

		await removeHostWorktree(host, "/work/repo-wt", false);
		expect(calls[0]).toBe("setCwd:/work/repo");
	});

	it("keeps active sandboxes even when extraProjects exceeds limit", () => {
		const sbx: SandboxInfo = {
			id: "sbx-keep",
			name: "keep",
			path: "/tmp/sandboxes/sbx-keep",
			ephemeral: false,
			createdAt: 100,
		};
		const sandboxes = {
			sandboxesRoot: "/tmp/sandboxes",
			getByCwd: (p: string) => (p === sbx.path ? sbx : undefined),
			list: () => [sbx],
		};
		const extraProjects = Array.from({ length: 12 }, (_, i) => ({
			path: `/work/extra-${i}`,
			lastUsed: 200 + i,
		}));
		const resolved = resolveEngineProjectList({
			recentProjects: [{ path: "/work/a", lastUsed: 300 }],
			currentCwd: "/work/a",
			removedPaths: [],
			sandboxes,
			extraProjects,
			limit: 5,
		});
		expect(resolved.some((p) => p.path === sbx.path)).toBe(true);
	});
});
