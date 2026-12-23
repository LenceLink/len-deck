import { randomBytes } from "node:crypto";
import { ENGINE_CATALOG, type NativeCliEngineId } from "./engine-catalog.js";
import { nativeCliLaunchArgs, validateNativeCliConfig } from "./native-cli.js";
import {
	nativeCliModelLaunch,
	claudeSettingsOverlayOnHost,
	claudeSettingsRemotePath,
	type NativeCliModelConnection,
} from "./native-cli-model.js";
import type { NativeCliConfig } from "./protocol.js";
import { shellQuotePosix, type RemoteSshService } from "./remote-ssh-service.js";

export interface RemoteNativeCliAvailability {
	preset: NativeCliEngineId;
	available: boolean;
	executable?: string;
	error?: string;
}

type RemoteExec = Pick<RemoteSshService, "execInWorkspace">;
const standalone = Object.values(ENGINE_CATALOG).filter((engine) => engine.cliCommand !== null);

/** 返回引擎在远程 POSIX 主机上的候选 CLI 命令名（与本地 engine-cli.ts 回退口径保持一致）。 */
function remoteCliCandidatesForEngine(engineId: NativeCliEngineId): string[] {
	const primary = ENGINE_CATALOG[engineId].cliCommand!;
	if (engineId === "cursor-acp") return [primary, "cursor-agent"];
	return [primary];
}

async function inspectRemoteExecutables(
	service: RemoteExec,
	uri: string,
	requested: Array<string | string[]>,
	signal?: AbortSignal,
): Promise<{ path: string; executables: string[] }> {
	const marker = `PI_WEB_DISCOVERY_${randomBytes(24).toString("hex")}`;
	const candidateGroups = requested.map((entry) => (Array.isArray(entry) ? entry : [entry]));
	for (const group of candidateGroups) {
		if (group.length === 0) throw new Error("Remote CLI requires a POSIX executable path or command name");
		for (const file of group) {
			if (!file || file.length > 4096 || /[\x00-\x1f\x7f]/.test(file) || /^(?:[A-Za-z]:|\\\\)/.test(file))
				throw new Error("Remote CLI requires a POSIX executable path or command name");
		}
	}
	const script = [
		"set +x",
		'case "$(uname -s)" in Linux|Darwin|FreeBSD|OpenBSD|NetBSD|DragonFly|SunOS|AIX) ;; *) printf "%s\\n" "Remote CLI supports POSIX hosts only; Windows is unsupported" >&2; exit 125;; esac',
		"PATH=${PATH:-/usr/bin:/bin}",
		'for dir in "$HOME/.local/bin" "$HOME/bin" "$HOME/.claude/local" "$HOME/.agy/bin" "$HOME/.antigravity/bin" "${npm_config_prefix:-${NPM_CONFIG_PREFIX:-$HOME/.npm-global}}/bin" "$HOME/.npm-global/bin" "$HOME/.npm/bin" "$HOME/.npm-packages/bin" "${PNPM_HOME:-$HOME/.local/share/pnpm}" "$HOME/Library/pnpm" "$HOME/.pnpm" "$HOME/.pnpm-global/bin" "${NVM_BIN:-$HOME/.nvm/current/bin}" "${FNM_MULTISHELL_PATH:-$HOME/.fnm/current}/bin" "${VOLTA_HOME:-$HOME/.volta}/bin" "$HOME/.yarn/bin" "${FNM_DIR:-$HOME/.fnm}/current/bin" "${FNM_DIR:-$HOME/.fnm}"/node-versions/*/installation/bin "${XDG_DATA_HOME:-$HOME/.local/share}/fnm"/node-versions/*/installation/bin "$HOME/Library/Application Support/fnm"/node-versions/*/installation/bin "${NVM_DIR:-$HOME/.nvm}"/versions/node/*/bin /usr/local/bin /opt/homebrew/bin /usr/bin /bin; do',
		'  if [ -d "$dir" ]; then PATH="$PATH:$dir"; fi',
		"done",
		"export PATH",
		`printf '%s\\000%s\\000' ${shellQuotePosix(marker)} "$PATH"`,
		...candidateGroups.flatMap((group) => [
			"found=",
			`for candidate in ${group.map((file) => shellQuotePosix(file)).join(" ")}; do`,
			'  case "$candidate" in "~") candidate=$HOME;; "~/"*) candidate="$HOME/${candidate#??}";; esac',
			'  case "$candidate" in */*) ;; *) candidate=$(command -v "$candidate" 2>/dev/null) || candidate=;; esac',
			'  case "$candidate" in /*) if [ -f "$candidate" ] && [ -x "$candidate" ]; then found="$candidate"; break; fi;; esac',
			"done",
			'printf "%s\\000" "$found"',
		]),
	].join("\n");
	const result = await service.execInWorkspace(uri, `/bin/sh -c ${shellQuotePosix(script)}`, {
		cwd: "/",
		timeoutMs: 25_000,
		signal,
	});
	if (result.exitCode !== 0) {
		if (result.exitCode === 125) throw new Error("Remote CLI supports POSIX hosts only; Windows is unsupported");
		throw new Error("Remote CLI discovery failed; a POSIX /bin/sh host is required (Windows is unsupported)");
	}
	const start = result.stdout.indexOf(`${marker}\0`);
	const fields = start < 0 ? [] : result.stdout.slice(start).split("\0");
	if (
		fields.length !== requested.length + 3 ||
		fields[0] !== marker ||
		!fields[1] ||
		fields[1].length > 32768 ||
		/[\x00-\x1f\x7f]/.test(fields[1])
	)
		throw new Error("Invalid remote CLI discovery response");
	const executables = fields.slice(2, -1);
	if (executables.some((file) => file && (!file.startsWith("/") || /[\x00-\x1f\x7f]/.test(file))))
		throw new Error("Invalid remote CLI executable response");
	return { path: fields[1], executables };
}

export async function discoverRemoteNativeClis(
	service: RemoteExec,
	uri: string,
	signal?: AbortSignal,
): Promise<RemoteNativeCliAvailability[]> {
	const inspected = await inspectRemoteExecutables(
		service,
		uri,
		standalone.map((engine) => remoteCliCandidatesForEngine(engine.id)),
		signal,
	);
	return standalone.map((engine, index) => ({
		preset: engine.id,
		available: Boolean(inspected.executables[index]),
		...(inspected.executables[index]
			? { executable: inspected.executables[index] }
			: { error: `${engine.cliCommand} was not found in the remote PATH or common installation directories` }),
	}));
}

export async function resolveRemoteNativeCliLaunch(
	service: RemoteExec,
	value: NativeCliConfig,
	uri: string,
	connection?: NativeCliModelConnection,
	signal?: AbortSignal,
): Promise<{
	file: string;
	args: string[];
	env?: NodeJS.ProcessEnv;
	unsetEnv?: string[];
	files?: Array<{ path: string; content: string }>;
}> {
	const config = validateNativeCliConfig(value);
	const requested = config.executable
		? [config.executable]
		: config.preset === "custom"
			? [""]
			: remoteCliCandidatesForEngine(config.preset);
	const inspected = await inspectRemoteExecutables(service, uri, [requested], signal);
	const file = inspected.executables[0];
	if (!file) throw new Error(`Remote CLI executable is unavailable: ${requested.join(" / ")}`);
	const launchPath = `${file.slice(0, file.lastIndexOf("/")) || "/"}:${inspected.path}`;
	const model = nativeCliModelLaunch(config, connection, { PATH: launchPath });
	// Same fallback rule as local launches: without a connection the CLI uses its own login, so the
	// inherited `--model`/`--provider` must not leak into argv either.
	const modelArgs =
		connection || (config.preset !== "claude" && config.preset !== "codex")
			? nativeCliLaunchArgs(config)
			: [...(config.args ?? [])];
	// The overlay is materialized on the remote host: a local path would not exist there, and only the
	// path (never the token) travels in argv on either side of the connection.
	const overlay = model.settingsEnv
		? claudeSettingsOverlayOnHost(modelArgs, model.settingsEnv, claudeSettingsRemotePath(model.settingsEnv))
		: undefined;
	return {
		file,
		args: [...model.args, ...(overlay?.args ?? modelArgs)],
		env: model.env ?? { PATH: launchPath },
		...(model.unsetEnv?.length ? { unsetEnv: model.unsetEnv } : {}),
		...(overlay ? { files: overlay.files } : {}),
	};
}
