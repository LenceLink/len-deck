import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { createElement } from "react";
import { PiSessionCatalog, piSessionCatalog } from "../../server/domains/session-catalog.js";
import * as sessionListScan from "../../server/session-list-scan.js";
import { useSessionListRequests } from "../../web/src/use-session-list-requests.js";

const dirs: string[] = [];
const prevEnv = process.env.PI_CODING_AGENT_SESSION_DIR;

function mkDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "piwui-43-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	piSessionCatalog.clear();
	vi.restoreAllMocks();
	if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
	else process.env.PI_CODING_AGENT_SESSION_DIR = prevEnv;
	while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("4.3a SessionCatalog 单源与 4.3b list_sessions force", () => {
	it("废除 30s TTL 后，新落盘的会话无需等待或手动清缓存即可立即出现在目录结果中", async () => {
		const dir = mkDir();
		process.env.PI_CODING_AGENT_SESSION_DIR = dir;
		const writeSess = (id: string, at: number) => {
			const fp = join(dir, `${id}.jsonl`);
			writeFileSync(
				fp,
				[
					JSON.stringify({ type: "session", id, cwd: dir, timestamp: new Date(at).toISOString() }),
					JSON.stringify({ type: "message", message: { role: "user", timestamp: at, content: `hi ${id}` } }),
				].join("\n"),
			);
			utimesSync(fp, new Date(at), new Date(at));
		};

		const catalog = new PiSessionCatalog();
		const base = Date.now() - 10_000;
		writeSess("s1", base);
		const first = await catalog.loadInfos({ cwd: dir });
		expect(first.infos.map((i) => i.id)).toEqual(["s1"]);

		// 立即新增第二条，不调 clear / invalidate，再次查询应立刻看到
		writeSess("s2", base + 2000);
		const second = await catalog.loadInfos({ cwd: dir });
		expect(second.infos.map((i) => i.id)).toEqual(["s2", "s1"]);
	});

	it("force=true 绕过内存 fileCache 重新扫描磁盘", async () => {
		const dir = mkDir();
		process.env.PI_CODING_AGENT_SESSION_DIR = dir;
		const fp = join(dir, "s1.jsonl");
		const base = Date.now() - 10_000;
		writeFileSync(
			fp,
			[
				JSON.stringify({ type: "session", id: "s1", cwd: dir, timestamp: new Date(base).toISOString() }),
				JSON.stringify({ type: "message", message: { role: "user", timestamp: base, content: "hello" } }),
			].join("\n"),
		);
		utimesSync(fp, new Date(base), new Date(base));

		const catalog = new PiSessionCatalog();
		const scanSpy = vi.spyOn(sessionListScan, "scanSessionListInfo");
		await catalog.loadInfos({ cwd: dir });
		expect(scanSpy).toHaveBeenCalledTimes(1);

		// 普通查询命中内存 fileCache（mtime + size 未变），不再重扫
		await catalog.loadInfos({ cwd: dir });
		expect(scanSpy).toHaveBeenCalledTimes(1);

		// force: true 绕过内存 fileCache 强制重扫
		await catalog.loadInfos({ cwd: dir, force: true });
		expect(scanSpy).toHaveBeenCalledTimes(2);
	});

	it("前端 useSessionListRequests 在 force=true 时绕过 20s 去重直接发送", () => {
		const sent: unknown[] = [];
		let requestFn!: ReturnType<typeof useSessionListRequests>["request"];
		function Harness() {
			const { request } = useSessionListRequests({
				ready: true,
				status: "open",
				cwd: "/w/a",
				sessions: [],
				projectSessions: {},
				send: (msg) => {
					sent.push(msg);
					return true;
				},
			});
			requestFn = request;
			return null;
		}
		const container = document.createElement("div");
		const root = createRoot(container);
		act(() => {
			root.render(createElement(Harness));
		});
		try {
			expect(requestFn({ type: "list_sessions", path: "/w/b", limit: 20 })).toBe(true);
			// 普通重复请求被 20s 去重拦住
			expect(requestFn({ type: "list_sessions", path: "/w/b", limit: 20 })).toBe(true);
			expect(sent).toHaveLength(1);

			// force: true 绕过去重立即发出
			expect(requestFn({ type: "list_sessions", path: "/w/b", limit: 20, force: true })).toBe(true);
			expect(sent).toHaveLength(2);
			expect(sent[1]).toEqual({ type: "list_sessions", path: "/w/b", limit: 20, force: true });
		} finally {
			act(() => {
				root.unmount();
			});
		}
	});
});
