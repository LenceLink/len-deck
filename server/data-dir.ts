/**
 * 服务端数据目录单源。
 *
 * 判据：
 *   1. 「数据目录在哪」只由本模块回答；其它模块禁直读 `process.env.PI_WEB_DATA_DIR`，
 *      禁自行 `join(homedir(), ".len")` 拼默认值——一旦各处自拼，`--data-dir`
 *      覆盖就会只对一部分子系统生效，出现「配置写在一处、会话/终端/上传散落另一处」。
 *   2. 优先级固定为：显式入参 > 进程级 `--data-dir` 覆盖 > 环境变量 > `~/.len`。
 *   3. 返回路径统一 `resolve()` 归一化，调用方不必再 `resolve()` 一次。
 */
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** 默认数据目录的目录名（`<home>/<此名>`）；远程工作区按远端 home 拼同名目录时复用。 */
export const DATA_DIR_NAME = ".len";

/** 旧版默认数据目录名，仅用于一次性迁移到 `.len`。 */
export const LEGACY_DATA_DIR_NAME = ".pi-web";

/** 进程级 `--data-dir` 覆盖值；空串 / undefined 表示未覆盖。 */
let configuredDataDir: string | undefined;

function normalize(dir: string | undefined): string | undefined {
	const trimmed = dir?.trim();
	return trimmed ? trimmed : undefined;
}

/** 记录进程级 `--data-dir` 覆盖；传入空串 / undefined 时清除（复位到环境变量 / 默认值）。 */
export function setConfiguredDataDir(dir: string | undefined): void {
	configuredDataDir = normalize(dir);
}

/** 读取进程级 `--data-dir` 覆盖值（未设置时为 undefined）。 */
export function getConfiguredDataDir(): string | undefined {
	return configuredDataDir;
}

/**
 * 解析数据目录：`explicit` > `setConfiguredDataDir()` > `PI_WEB_DATA_DIR` > `~/.len`。
 * 空白字符串一律视为未提供，继续向下回退；结果统一 `resolve()` 归一化。
 */
export function resolveDataDir(explicit?: string): string {
	const picked =
		normalize(explicit) ??
		normalize(configuredDataDir) ??
		normalize(process.env.PI_WEB_DATA_DIR) ??
		join(homedir(), DATA_DIR_NAME);
	return resolve(picked);
}

/**
 * 旧默认目录 `~/.pi-web` 一次性迁移到新默认目录 `~/.len`（仅未显式指定数据目录、目标不存在且旧目录存在时执行）。
 * 返回是否发生迁移；失败只告警不阻断启动。
 */
export function migrateLegacyDefaultDataDir(homeDir: string = homedir()): boolean {
	if (normalize(configuredDataDir) || normalize(process.env.PI_WEB_DATA_DIR)) return false;
	const target = resolve(join(homeDir, DATA_DIR_NAME));
	const legacy = resolve(join(homeDir, LEGACY_DATA_DIR_NAME));
	if (legacy === target || existsSync(target) || !existsSync(legacy)) return false;
	try {
		mkdirSync(dirname(target), { recursive: true });
		try {
			renameSync(legacy, target);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "EXDEV") throw error;
			cpSync(legacy, target, { recursive: true });
			rmSync(legacy, { recursive: true, force: true });
		}
		return true;
	} catch (error) {
		console.warn(
			`[data] 迁移旧数据目录失败（${legacy} → ${target}）：${error instanceof Error ? error.message : String(error)}`,
		);
		return false;
	}
}
