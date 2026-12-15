import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { describe, expect, it, vi } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const mainSource = read("desktop/main.ts");

describe("desktop/main.ts sidecar 生命周期", () => {
	const killBegin = mainSource.indexOf("function killServerProcessTree");
	const killEnd = mainSource.indexOf("function exitOnStartupFailure", killBegin);
	const killCode = stripTypeScriptTypes(mainSource.slice(killBegin, killEnd));

	function runKill(platform: NodeJS.Platform, proc: { pid?: number; kill: () => void }, taskkillError?: Error) {
		const calls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = [];
		const execFile = vi.fn(
			(cmd: string, args: string[], opts: Record<string, unknown>, callback: (error: Error | null) => void) => {
				calls.push({ cmd, args, opts });
				callback(taskkillError ?? null);
			},
		);
		runInNewContext(`${killCode}\nkillServerProcessTree(proc);`, {
			process: { platform },
			execFile,
			proc,
		});
		return calls;
	}

	it("Windows 用 taskkill /PID <pid> /T /F，失败时退回 proc.kill()", () => {
		const kill = vi.fn();
		const calls = runKill("win32", { pid: 1234, kill }, new Error("denied"));
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			cmd: "taskkill",
			args: ["/PID", "1234", "/T", "/F"],
			opts: { windowsHide: true },
		});
		expect(kill).toHaveBeenCalledTimes(1);

		const killOk = vi.fn();
		runKill("win32", { pid: 1234, kill: killOk });
		expect(killOk).not.toHaveBeenCalled();
	});

	it("POSIX 走 SIGTERM", () => {
		const kill = vi.fn();
		const calls = runKill("linux", { pid: 1234, kill });
		expect(calls).toHaveLength(0);
		expect(kill).toHaveBeenCalledWith("SIGTERM");
	});

	it("startServerSidecar 入口清残留、健康检查失败先停 sidecar 再抛错", () => {
		const begin = mainSource.indexOf("async function startServerSidecar");
		const end = mainSource.indexOf("/** 启动失败计数", begin);
		const block = mainSource.slice(begin, end);
		expect(block).toContain("if (serverProc) await stopServerSidecarQuietly();");
		expect(block).toMatch(/catch \(error\) \{[\s\S]*?await stopServerSidecarQuietly\(\);[\s\S]*?throw error;/);
	});

	it("will-quit 与 exitOnStartupFailure 复用统一的进程树终止逻辑", () => {
		const exitBegin = mainSource.indexOf("function exitOnStartupFailure");
		const exitEnd = mainSource.indexOf('console.log("[desktop] main started', exitBegin);
		expect(mainSource.slice(exitBegin, exitEnd)).toContain("killServerProcessTree(proc)");

		const quitBegin = mainSource.indexOf('app.on("will-quit"');
		const quitEnd = mainSource.indexOf("function assertTrustedDesktopRequest", quitBegin);
		const quitBlock = mainSource.slice(quitBegin, quitEnd);
		expect(quitBlock).toContain("killServerProcessTree(proc)");
		expect(quitBlock).not.toContain("serverProc?.kill()");
	});

	it("provisionKernelService 先停本地 sidecar 让出端口，再 resolvePort", () => {
		const begin = mainSource.indexOf("async function provisionKernelService");
		const end = mainSource.indexOf("async function waitForKernelHealth", begin);
		const block = mainSource.slice(begin, end);
		const stopIdx = block.indexOf("if (options.stopEphemeral)");
		const portIdx = block.indexOf("await resolvePort(");
		expect(stopIdx).toBeGreaterThan(-1);
		expect(portIdx).toBeGreaterThan(stopIdx);
		expect(block.slice(stopIdx, portIdx)).toContain("await stopServerSidecarQuietly();");
	});
});

describe("desktop/browser-host.ts saveGrantedFile 临时文件清理", () => {
	it("writeFile/rename 失败也在 finally 里删除 .tmp", () => {
		const source = read("desktop/browser-host.ts");
		const begin = source.indexOf("private async saveGrantedFile");
		const end = source.indexOf("trustedContents()", begin);
		const block = source.slice(begin, end);
		expect(block).toMatch(
			/try \{[\s\S]*await writeFile\(temp,[\s\S]*await rename\(temp, path\);[\s\S]*\} finally \{[\s\S]*await rm\(temp, \{ force: true \}\)\.catch\(\(\) => \{\}\);/,
		);
	});
});
