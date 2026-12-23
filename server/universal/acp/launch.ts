import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { resolveCliExecutableLaunch, type CliLaunch } from "../../engine-cli.js";
import { probeGlobalPackage } from "../../global-loader.js";
import { findNativeCliExecutable, type NativeCliDiscoveryOptions } from "../../native-cli-discovery.js";
import { firstLine, runProcess } from "../../run-process.js";

export interface AcpAdapterResolveOptions extends Omit<NativeCliDiscoveryOptions, "autoDetect"> {
	/** Human-readable name for error messages, e.g. "Claude Code ACP". */
	label: string;
	/** Candidate binary names to search in PATH / common install locations. */
	candidates: readonly string[];
	/** Candidate global npm package names providing one of the candidate binaries. */
	packageNames?: readonly string[];
	/** Explicit executable override; bypasses auto-detection and auto-install when provided. */
	executablePath?: string;
	/** Extra args to append after the resolved adapter entrypoint. */
	args?: readonly string[];
	/** Install command shown when the adapter cannot be found. */
	installHint?: string;
	/** npm package installed via `npm i -g` when `ensureAcpAdapterLaunch` auto-installs a missing adapter. */
	installPackage?: string;
	/** Enable automatic `npm i -g <installPackage>` on first launch when the adapter is missing (default: false). */
	autoInstall?: boolean;
	/** Timeout in ms for automatic installation (default: 180_000). */
	installTimeoutMs?: number;
	refresh?: boolean;
}

const inflightInstalls = new Map<string, Promise<void>>();

function resolveGlobalPackageBin(
	packageNames: readonly string[],
	candidates: readonly string[],
	refresh?: boolean,
): string | null {
	for (const pkgName of packageNames) {
		const pkg = probeGlobalPackage(pkgName, { refresh });
		if (!pkg?.packagePath) continue;
		try {
			const manifest = JSON.parse(readFileSync(resolve(pkg.packagePath, "package.json"), "utf8")) as {
				bin?: string | Record<string, string>;
			};
			if (typeof manifest.bin === "string") {
				const entry = resolve(pkg.packagePath, manifest.bin);
				if (statSync(entry).isFile()) return entry;
			} else if (manifest.bin && typeof manifest.bin === "object") {
				for (const candidate of candidates) {
					const rel = manifest.bin[candidate];
					if (typeof rel === "string") {
						const entry = resolve(pkg.packagePath, rel);
						if (statSync(entry).isFile()) return entry;
					}
				}
				const first = Object.values(manifest.bin).find((v) => typeof v === "string");
				if (typeof first === "string") {
					const entry = resolve(pkg.packagePath, first);
					if (statSync(entry).isFile()) return entry;
				}
			}
		} catch {}
	}
	return null;
}

/**
 * Resolves an ACP adapter CLI launch spec (`{ file, args }`) without invoking a shell.
 * Search order: explicit `executablePath` -> PATH/native binary -> global npm package bin.
 */
export function resolveAcpAdapterLaunch(options: AcpAdapterResolveOptions): CliLaunch {
	const args = options.args ?? [];
	if (options.executablePath) {
		return resolveCliExecutableLaunch(options.executablePath, args, { ...options, autoDetect: false });
	}
	for (const candidate of options.candidates) {
		const found = findNativeCliExecutable(candidate, { ...options, autoDetect: true });
		if (found) {
			return resolveCliExecutableLaunch(found, args, { ...options, autoDetect: false });
		}
	}
	if (options.packageNames?.length) {
		const entry = resolveGlobalPackageBin(options.packageNames, options.candidates, options.refresh);
		if (entry) {
			return resolveCliExecutableLaunch(entry, args, { ...options, autoDetect: false });
		}
	}
	const hint = options.installHint ? ` (${options.installHint})` : "";
	throw new Error(`${options.label} adapter executable not found${hint}.`);
}

/** Returns true if the ACP adapter executable can be resolved on this machine. */
export function hasAcpAdapterAvailable(options: AcpAdapterResolveOptions): boolean {
	try {
		resolveAcpAdapterLaunch(options);
		return true;
	} catch {
		return false;
	}
}

async function installAcpAdapterPackage(pkgName: string, label: string, timeoutMs: number): Promise<void> {
	const existing = inflightInstalls.get(pkgName);
	if (existing) return existing;
	const job = (async () => {
		const result = await runProcess({
			cmd: "npm",
			args: ["i", "-g", pkgName],
			windowsShell: true,
			timeoutMs: Math.max(10_000, timeoutMs),
			maxBytes: 8000,
		});
		if (result.timedOut) {
			throw new Error(`${label} adapter auto-install timed out (npm i -g ${pkgName}).`);
		}
		if (result.spawnError) {
			throw new Error(`${label} adapter auto-install failed to launch npm: ${result.spawnError}`);
		}
		if (result.code !== 0) {
			const detail = firstLine(result.stderr) || firstLine(result.stdout) || `exit ${result.code}`;
			throw new Error(`${label} adapter auto-install failed (npm i -g ${pkgName}): ${detail}`);
		}
	})();
	inflightInstalls.set(pkgName, job);
	try {
		await job;
	} finally {
		if (inflightInstalls.get(pkgName) === job) inflightInstalls.delete(pkgName);
	}
}

/**
 * Resolves an ACP adapter launch spec. Does NOT auto-install missing adapters by default;
 * `npm i -g <installPackage>` only runs when the caller explicitly opts in via `autoInstall: true`.
 */
export async function ensureAcpAdapterLaunch(options: AcpAdapterResolveOptions): Promise<CliLaunch> {
	try {
		return resolveAcpAdapterLaunch(options);
	} catch (initialError) {
		if (options.executablePath || options.autoInstall !== true || !options.installPackage) {
			throw initialError;
		}
		await installAcpAdapterPackage(options.installPackage, options.label, options.installTimeoutMs ?? 180_000);
		return resolveAcpAdapterLaunch({ ...options, refresh: true });
	}
}
