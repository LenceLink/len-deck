import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, posix, resolve, win32 } from "node:path";
import { ENGINE_CATALOG, type NativeCliEngineId } from "./engine-catalog.js";
import { probeGlobalPackage } from "./global-loader.js";
import { findNativeCliExecutable, type NativeCliDiscoveryOptions } from "./native-cli-discovery.js";
import { firstLine, runProcess } from "./run-process.js";

export interface CliLaunch {
	file: string;
	args: string[];
}
export interface EngineCliLaunchOptions extends Omit<NativeCliDiscoveryOptions, "autoDetect"> {
	executablePath?: string;
	args?: readonly string[];
	refresh?: boolean;
}

/**
 * npm's cmd-shim writes two Windows recoverable shapes, both anchored to `"%dp0%\<entry>" %*` so an
 * extra command after the invocation still fails the parse:
 *   cmd-shim 8 (npm 11): endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\<entry>" %*
 *   cmd-shim 9 (npm 12): ... title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%" "%dp0%\<entry>" %*
 * npm 12 writes the second form for every dependency bin, so `pi.cmd` / `claude.cmd` from a current npm are
 * unparsable without tolerating the PATHEXT segment. The optional segment stays single-line (`[^&\r\n]*`) so a
 * shim cannot smuggle a second line into the prefix.
 */
const NPM_SHIM_NODE_TARGET =
	/^\s*(?:endLocal\s*&\s*goto\s+#_undefined_#\s+2>NUL\s*\|\|\s*title\s+%COMSPEC%\s*&)?\s*(?:set\s+PATHEXT=[^&\r\n]*&\s*)?(?:"%_prog%"|"%dp0%[\\/]node\.exe"|node(?:\.exe)?)\s+"%dp0%[\\/]([^"\r\n]+)"\s+%\*\s*$/im;
const NPM_SHIM_NATIVE_TARGET = /^\s*"%dp0%[\\/]([^"\r\n]+\.(?:exe|com))"\s+%\*\s*$/im;

/**
 * Pure text parse of an npm `.cmd` shim. Exported so both dialects stay guarded on every OS:
 * the surrounding `unwrapExecutable` branch only runs on win32, which CI does not exercise.
 */
export function readNpmShimTargets(shim: string): { nodeTarget?: string; nativeTarget?: string } {
	return { nodeTarget: NPM_SHIM_NODE_TARGET.exec(shim)?.[1], nativeTarget: NPM_SHIM_NATIVE_TARGET.exec(shim)?.[1] };
}

function unwrapExecutable(file: string, args: readonly string[], options: NativeCliDiscoveryOptions): CliLaunch {
	const windows = (options.platform ?? process.platform) === "win32";
	if (!windows) {
		const script = realpathSync(file);
		if (/\.[cm]?js$/i.test(script)) {
			const node = findNativeCliExecutable(posix.join(posix.dirname(file), "node"), options);
			return { file: node ?? options.nodeExecutable ?? process.execPath, args: [script, ...args] };
		}
		return { file, args: [...args] };
	}
	const extension = win32.extname(file).toLowerCase();
	if (extension === ".exe" || extension === ".com") return { file, args: [...args] };
	if (/^\.[cm]?js$/.test(extension)) return { file: options.nodeExecutable ?? process.execPath, args: [file, ...args] };
	if (extension !== ".cmd") throw new Error("CLI requires an executable or an npm .cmd shim on Windows");
	if (statSync(file).size > 64 * 1024) throw new Error("CLI npm shim is too large");
	const { nodeTarget, nativeTarget } = readNpmShimTargets(readFileSync(file, "utf8"));
	const target = nodeTarget ?? nativeTarget;
	if (!target || (nodeTarget && !/\.(?:[cm]?js)$/i.test(nodeTarget)) || /[%\x00-\x1f]/.test(target))
		throw new Error(`Unsupported CLI .cmd shim (${file}); configure its executable directly`);
	const entryPoint = win32.resolve(win32.dirname(file), target);
	if (!statSync(entryPoint).isFile()) throw new Error("CLI npm entry point is not a file");
	if (!nodeTarget) return { file: entryPoint, args: [...args] };
	const localNode = win32.join(win32.dirname(file), "node.exe");
	return {
		file: existsSync(localNode) ? localNode : (options.nodeExecutable ?? process.execPath),
		args: [entryPoint, ...args],
	};
}

export function resolveCliExecutableLaunch(
	executable: string,
	args: readonly string[] = [],
	options: NativeCliDiscoveryOptions = {},
): CliLaunch {
	if ((options.platform ?? process.platform) !== "win32" && !options.autoDetect)
		return { file: executable, args: [...args] };
	const file = findNativeCliExecutable(executable, options);
	if (!file) throw new Error(`CLI executable not found: ${executable}`);
	return unwrapExecutable(file, args, options);
}

/** PATH/native installs first, then the same global package resolver used by engine detection. */
export function resolveEngineCliLaunch(id: NativeCliEngineId, options: EngineCliLaunchOptions = {}): CliLaunch {
	const meta = ENGINE_CATALOG[id];
	if (!meta.cliCommand) throw new Error(`${meta.name} has no standalone CLI`);
	const args = options.args ?? [];
	if (options.executablePath)
		return resolveCliExecutableLaunch(options.executablePath, args, { ...options, autoDetect: false });
	let file = findNativeCliExecutable(meta.cliCommand, { ...options, autoDetect: true });
	if (!file && id === "dsh") {
		file = findNativeCliExecutable("dst", { ...options, autoDetect: true });
	}
	// Qoder CLI 在部分安装方式下只暴露短命令 `qoder`，找不到 `qodercli` 时回退探测。
	if (!file && id === "qoder-acp") {
		file = findNativeCliExecutable("qoder", { ...options, autoDetect: true });
	}
	// Cursor CLI 在部分版本/环境暴露旧别名 `cursor-agent`，找不到 `agent` 时回退探测。
	if (!file && id === "cursor-acp") {
		file = findNativeCliExecutable("cursor-agent", { ...options, autoDetect: true });
	}
	if (file) return unwrapExecutable(file, args, options);

	const cliPackage = (meta as { cliPackageName?: string | null }).cliPackageName ?? meta.packageName;
	const pkg = cliPackage ? probeGlobalPackage(cliPackage, { refresh: options.refresh }) : undefined;
	if (pkg?.packagePath) {
		try {
			const manifest = JSON.parse(readFileSync(resolve(pkg.packagePath, "package.json"), "utf8")) as {
				bin?: string | Record<string, string>;
			};
			const bin =
				typeof manifest.bin === "string"
					? manifest.bin
					: (manifest.bin?.[meta.cliCommand] ??
						(id === "dsh" ? manifest.bin?.dst : id === "qoder-acp" ? manifest.bin?.qoder : undefined));
			if (typeof bin === "string") {
				const entry = resolve(pkg.packagePath, bin);
				if (statSync(entry).isFile()) return unwrapExecutable(entry, args, options);
			}
		} catch {}
	}
	throw new Error(
		`${meta.name} CLI executable not found. Install it on the machine running pi-web-ui (${meta.installCommand}) or select Custom and configure its executable path.`,
	);
}

const inFlightCliVersionProbes = new Map<string, Promise<{ available: boolean; version?: string; error?: string }>>();
const cliVersionProbeCache = new Map<string, { mtimeMs: number; version?: string }>();

/** 解析启动命令指向的实际入口文件，便于零子进程读取 package.json 或按 mtimeMs 缓存。 */
function resolveLaunchTargetFile(launch: CliLaunch): string {
	// Node 包装命令形如 `node <entry.js> --version`，入口文件在 args[0]
	if (launch.args.length >= 2 && launch.args[0] && !launch.args[0].startsWith("-")) {
		const base = launch.file.split(/[\\/]/).pop()?.toLowerCase() ?? "";
		if (launch.file === process.execPath || base === "node" || base === "node.exe") {
			return launch.args[0];
		}
	}
	return launch.file;
}

/**
 * 若引擎对应 npm 包，沿真实入口路径向上最多 4 层查找匹配的 package.json 直接读取版本号，
 * 避免对 qodercli/codex/claude 等重型 Node bundle 反复拉起 `--version` 子进程。
 */
function tryReadPackageVersionFromLaunch(id: NativeCliEngineId, realTarget: string): string | undefined {
	const meta = ENGINE_CATALOG[id];
	const expectedPkg = (meta as { cliPackageName?: string | null }).cliPackageName ?? meta.packageName;
	if (!expectedPkg) return undefined;
	let dir = dirname(realTarget);
	for (let depth = 0; depth < 4; depth++) {
		const pkgPath = resolve(dir, "package.json");
		if (existsSync(pkgPath)) {
			try {
				const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown; version?: unknown };
				if (pkg.name === expectedPkg && typeof pkg.version === "string" && pkg.version.trim()) {
					return pkg.version.trim();
				}
			} catch {
				// 忽略损坏的 package.json，回退到 --version 探测
			}
			break;
		}
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

export async function probeEngineCliVersion(
	id: NativeCliEngineId,
	executablePath?: string,
	refresh?: boolean,
): Promise<{ available: boolean; version?: string; error?: string }> {
	const key = `${id}\0${executablePath ?? ""}\0${refresh ? 1 : 0}`;
	const existing = inFlightCliVersionProbes.get(key);
	if (existing) return existing;
	const task = (async () => {
		try {
			const launch = resolveEngineCliLaunch(id, { executablePath, args: ["--version"], refresh });
			const targetFile = resolveLaunchTargetFile(launch);
			let realTarget = targetFile;
			let mtimeMs: number | undefined;
			try {
				realTarget = realpathSync(targetFile);
				mtimeMs = statSync(realTarget).mtimeMs;
			} catch {
				// 无法解析真实路径时继续走标准 --version 探测
			}

			// 1. npm 包安装的 CLI 直接读紧邻 package.json，零子进程开销
			const pkgVersion = tryReadPackageVersionFromLaunch(id, realTarget);
			if (pkgVersion) {
				return { available: true, version: pkgVersion };
			}

			// 2. 独立原生二进制/包装脚本按 (id, realTarget, mtimeMs) 缓存，文件未变更不重复拉起子进程
			const cacheKey = `${id}\0${realTarget}`;
			if (!refresh && mtimeMs !== undefined) {
				const cached = cliVersionProbeCache.get(cacheKey);
				if (cached && cached.mtimeMs === mtimeMs) {
					return { available: true, version: cached.version };
				}
			}

			const result = await runProcess({ cmd: launch.file, args: launch.args, timeoutMs: 15000, maxBytes: 8192 });
			if (result.spawnError) return { available: false, error: result.spawnError };
			if (result.timedOut) return { available: false, error: "engine CLI --version timed out" };
			if (result.code !== 0) return { available: false, error: firstLine(result.stderr) || `exit ${result.code}` };
			const version = result.stdout.trim() || undefined;
			if (mtimeMs !== undefined) {
				cliVersionProbeCache.set(cacheKey, { mtimeMs, version });
			}
			return { available: true, version };
		} catch (error) {
			return { available: false, error: error instanceof Error ? error.message : String(error) };
		}
	})();
	inFlightCliVersionProbes.set(key, task);
	try {
		return await task;
	} finally {
		if (inFlightCliVersionProbes.get(key) === task) {
			inFlightCliVersionProbes.delete(key);
		}
	}
}
