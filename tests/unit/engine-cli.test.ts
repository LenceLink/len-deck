import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENGINE_CATALOG, isBuiltinEngineId, isNativeCliEngineId } from "../../server/engine-catalog.js";
import { probeGlobalPackage } from "../../server/global-loader.js";
import { findNativeCliExecutable } from "../../server/native-cli-discovery.js";
import { probeEngineCliVersion, readNpmShimTargets, resolveEngineCliLaunch } from "../../server/engine-cli.js";

vi.mock("../../server/global-loader.js", () => ({ probeGlobalPackage: vi.fn() }));
vi.mock("../../server/native-cli-discovery.js", () => ({ findNativeCliExecutable: vi.fn() }));
let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pi-engine-cli-"));
	vi.mocked(findNativeCliExecutable).mockReset().mockReturnValue(undefined);
	vi.mocked(probeGlobalPackage).mockReset().mockReturnValue({ installed: false });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const cliEngines = ["pi", "claude", "codex"] as const;
describe("shared engine CLI discovery", () => {
	it.each(cliEngines)("uses %s's declared npm bin when PATH and conventional launchers are absent", (id) => {
		const meta = ENGINE_CATALOG[id];
		const script = join(root, "bin", "entry.js");
		mkdirSync(join(root, "bin"));
		writeFileSync(script, "// CLI fixture");
		writeFileSync(join(root, "package.json"), JSON.stringify({ bin: { [meta.cliCommand]: "bin/entry.js" } }));
		vi.mocked(probeGlobalPackage).mockReturnValue({ installed: true, packagePath: root, version: "1.2.3" });
		expect(resolveEngineCliLaunch(id, { args: ["literal argument", "a&b"], refresh: true })).toEqual({
			file: process.execPath,
			args: [script, "literal argument", "a&b"],
		});
		expect(probeGlobalPackage).toHaveBeenCalledWith(meta.packageName, { refresh: true });
	});
	it("also accepts package.json's single string bin declaration", () => {
		const script = join(root, "entry.mjs");
		writeFileSync(script, "// CLI fixture");
		writeFileSync(join(root, "package.json"), JSON.stringify({ bin: "entry.mjs" }));
		vi.mocked(probeGlobalPackage).mockReturnValue({ installed: true, packagePath: root });
		expect(resolveEngineCliLaunch("pi")).toEqual({ file: process.execPath, args: [script] });
	});
	it("prefers the current CLI search result over another installed npm package", () => {
		vi.mocked(findNativeCliExecutable).mockReturnValue(process.execPath);
		expect(resolveEngineCliLaunch("claude", { args: ["literal value"] })).toEqual({
			file: process.execPath,
			args: ["literal value"],
		});
		expect(probeGlobalPackage).not.toHaveBeenCalled();
	});
	it("keeps an explicitly configured executable ahead of automatic discovery", () => {
		vi.mocked(findNativeCliExecutable).mockReturnValue(process.execPath);
		expect(resolveEngineCliLaunch("codex", { executablePath: process.execPath, args: ["--version"] })).toEqual({
			file: process.execPath,
			args: ["--version"],
		});
		expect(probeGlobalPackage).not.toHaveBeenCalled();
		if (process.platform === "win32")
			expect(findNativeCliExecutable).toHaveBeenCalledWith(
				process.execPath,
				expect.objectContaining({ autoDetect: false }),
			);
	});
	it.each([{}, { bin: {} }, { bin: { pi: "missing.js" } }])(
		"does not mistake a library or incomplete bin for an installed CLI: %j",
		(manifest) => {
			writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
			vi.mocked(probeGlobalPackage).mockReturnValue({ installed: true, packagePath: root });
			expect(() => resolveEngineCliLaunch("pi")).toThrow(/CLI executable not found/);
		},
	);
	it("reports an actionable missing CLI error", () => {
		expect(() => resolveEngineCliLaunch("codex")).toThrow(/npm i -g @openai\/codex/);
	});
	it("never invents an interactive durable CLI", async () => {
		expect(() => resolveEngineCliLaunch("durable")).toThrow(/no standalone CLI/);
		expect(await probeEngineCliVersion("durable")).toMatchObject({
			available: false,
			error: expect.stringContaining("no standalone CLI"),
		});
		expect(findNativeCliExecutable).not.toHaveBeenCalled();
		expect(probeGlobalPackage).not.toHaveBeenCalled();
	});
	it("uses DSH's declared dsh-tui npm bin when PATH is absent", () => {
		const script = join(root, "bin", "dsh-tui.js");
		mkdirSync(join(root, "bin"));
		writeFileSync(script, "// DSH TUI fixture");
		writeFileSync(join(root, "package.json"), JSON.stringify({ bin: { "dsh-tui": "bin/dsh-tui.js" } }));
		vi.mocked(probeGlobalPackage).mockReturnValue({ installed: true, packagePath: root, version: "0.2.0" });
		expect(resolveEngineCliLaunch("dsh", { refresh: true })).toEqual({
			file: process.execPath,
			args: [script],
		});
		expect(probeGlobalPackage).toHaveBeenCalledWith("@deepseek-harness-tui/dsh-tui", { refresh: true });
	});
	it("falls back to dst when dsh-tui is not found", () => {
		vi.mocked(findNativeCliExecutable).mockImplementation((cmd) => (cmd === "dst" ? process.execPath : undefined));
		expect(resolveEngineCliLaunch("dsh")).toEqual({ file: process.execPath, args: [] });
	});
	it("prefers cursor agent and falls back to cursor-agent when agent is not found", () => {
		vi.mocked(findNativeCliExecutable).mockImplementation((cmd) => (cmd === "agent" ? process.execPath : undefined));
		expect(resolveEngineCliLaunch("cursor-acp", { args: ["acp"] })).toEqual({
			file: process.execPath,
			args: ["acp"],
		});
		expect(vi.mocked(findNativeCliExecutable).mock.calls.map((call) => call[0])).toEqual(["agent"]);
		vi.mocked(findNativeCliExecutable).mockReset();
		vi.mocked(findNativeCliExecutable).mockImplementation((cmd) =>
			cmd === "cursor-agent" ? process.execPath : undefined,
		);
		expect(resolveEngineCliLaunch("cursor-acp")).toEqual({ file: process.execPath, args: [] });
		expect(vi.mocked(findNativeCliExecutable).mock.calls.map((call) => call[0])).toEqual(["agent", "cursor-agent"]);
		expect(probeGlobalPackage).not.toHaveBeenCalled();
	});
	it("probes cursor-acp version through cursor-agent fallback when agent is absent", async () => {
		const script = join(root, "cursor-cli.cjs");
		writeFileSync(script, 'console.log("0.46.0");');
		vi.mocked(findNativeCliExecutable).mockImplementation((cmd) => (cmd === "cursor-agent" ? script : undefined));
		expect(await probeEngineCliVersion("cursor-acp")).toEqual({ available: true, version: "0.46.0" });
	});
	it("launches Antigravity's native binary without an npm package or forced noninteractive mode", () => {
		vi.mocked(findNativeCliExecutable).mockReturnValue(process.execPath);
		expect(resolveEngineCliLaunch("agy")).toEqual({ file: process.execPath, args: [] });
		expect(findNativeCliExecutable).toHaveBeenCalledWith("agy", expect.objectContaining({ autoDetect: true }));
		expect(probeGlobalPackage).not.toHaveBeenCalled();
	});
	it("offers the official CLI installer when Antigravity is missing instead of probing a fictitious npm package", () => {
		expect(() => resolveEngineCliLaunch("agy")).toThrow(
			/https:\/\/antigravity\.google\/docs\/getting-started\?tab=cli/,
		);
		expect(probeGlobalPackage).not.toHaveBeenCalled();
	});
	it("probes versions using the very same resolved command and literal argv", async () => {
		vi.mocked(findNativeCliExecutable).mockReturnValue(process.execPath);
		const result = await probeEngineCliVersion("pi");
		expect(result).toEqual({ available: true, version: process.version });
	});
	it("reads version directly from matching package.json without spawning the CLI script", async () => {
		const bundleDir = join(root, "bundle");
		const entry = join(bundleDir, "qodercli.js");
		mkdirSync(bundleDir, { recursive: true });
		// 如果被真正执行，脚本会抛错退出；能返回版本即证明零子进程直读 package.json
		writeFileSync(entry, "process.exit(99);");
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ name: "@qoder-ai/qodercli", version: "1.2.1", bin: { qodercli: "bundle/qodercli.js" } }),
		);
		vi.mocked(findNativeCliExecutable).mockReturnValue(entry);
		const result = await probeEngineCliVersion("qoder-acp");
		expect(result).toEqual({ available: true, version: "1.2.1" });
	});
	it("caches --version output by executable mtimeMs when no matching package.json exists", async () => {
		const countFile = join(root, "runs.txt");
		const script = join(root, "custom-cli.cjs");
		writeFileSync(
			script,
			`const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(countFile)}, "1\\n"); console.log("9.9.9");`,
		);
		vi.mocked(findNativeCliExecutable).mockImplementation((cmd) => (cmd === "agy" ? script : undefined));
		expect(await probeEngineCliVersion("agy")).toEqual({ available: true, version: "9.9.9" });
		expect(await probeEngineCliVersion("agy")).toEqual({ available: true, version: "9.9.9" });
		// 未传 refresh 且文件 mtime 未变，只执行一次子进程
		expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(1);
		// refresh=true 强制重新探测
		expect(await probeEngineCliVersion("agy", undefined, true)).toEqual({ available: true, version: "9.9.9" });
		expect(readFileSync(countFile, "utf8").trim().split("\n")).toHaveLength(2);
	});
	it("uses own catalog keys rather than prototype properties", () => {
		for (const value of ["toString", "__proto__", "unknown", null]) expect(isBuiltinEngineId(value)).toBe(false);
		for (const value of Object.keys(ENGINE_CATALOG)) {
			expect(isNativeCliEngineId(value)).toBe(true);
			// builtin 判定 = 有 npm 包：agy / agy-acp / agy-quick / durable 的 packageName 为 null，不算内置
			expect(isBuiltinEngineId(value)).toBe(ENGINE_CATALOG[value as keyof typeof ENGINE_CATALOG].packageName !== null);
		}
	});
});

// 纯文本解析，不依赖 win32：CI 跑 ubuntu，Windows 分支本身不会被执行到。
describe("npm .cmd shim dialects", () => {
	const head =
		"@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n";
	const progBlock =
		'\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n\r\n';
	const entry = "node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js";

	// cmd-shim 9（npm 12）的逐字模板；pi 1.5.0 的 pi.cmd 长这样。
	it("accepts the cmd-shim 9 PATHEXT segment", () => {
		const shim = `${head}${progBlock}endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\\${entry}" %*\r\n`;
		expect(readNpmShimTargets(shim)).toEqual({ nodeTarget: entry, nativeTarget: undefined });
	});

	it("rejects a PATHEXT segment that wraps onto another line", () => {
		const shim = `${head}${progBlock}endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;%\r\ncalc.exe & "%_prog%" "%dp0%\\${entry}" %*\r\n`;
		expect(readNpmShimTargets(shim)).toEqual({ nodeTarget: undefined, nativeTarget: undefined });
	});

	it("still accepts the cmd-shim <= 8 form without the PATHEXT segment", () => {
		const shim = `${head}${progBlock}endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${entry}" %*\r\n`;
		expect(readNpmShimTargets(shim)).toEqual({ nodeTarget: entry, nativeTarget: undefined });
		expect(readNpmShimTargets(`${head}${progBlock}"%_prog%" "%dp0%\\${entry}" %*\r\n`).nodeTarget).toBe(entry);
	});

	it("rejects a shim whose invocation is followed by another command", () => {
		for (const invocation of [
			`"%_prog%" "%dp0%\\${entry}" --injected %*`,
			`"%_prog%" "%dp0%\\${entry}" %* & calc.exe`,
		]) {
			const shim = `${head}${progBlock}endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & ${invocation}\r\n`;
			const targets = readNpmShimTargets(shim);
			expect([targets.nodeTarget, targets.nativeTarget].filter(Boolean)).toHaveLength(0);
		}
	});

	it("keeps parsing native executable shims", () => {
		const shim = `${head}"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\claude.exe"   %*\r\n`;
		expect(readNpmShimTargets(shim)).toEqual({
			nodeTarget: undefined,
			nativeTarget: "node_modules\\@anthropic-ai\\claude-code\\claude.exe",
		});
	});
});
