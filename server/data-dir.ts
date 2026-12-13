/**
 * 服务端数据目录单源。
 *
 * 判据：
 *   1. 「数据目录在哪」只由本模块回答；其它模块禁直读 `process.env.PI_WEB_DATA_DIR`，
 *      禁自行 `join(homedir(), ".pi-web")` 拼默认值——一旦各处自拼，`--data-dir`
 *      覆盖就会只对一部分子系统生效，出现「配置写在一处、会话/终端/上传散落另一处」。
 *   2. 优先级固定为：显式入参 > 进程级 `--data-dir` 覆盖 > 环境变量 > `~/.pi-web`。
 *   3. 返回路径统一 `resolve()` 归一化，调用方不必再 `resolve()` 一次。
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** 默认数据目录的目录名（`<home>/<此名>`）；远程工作区按远端 home 拼同名目录时复用。 */
export const DATA_DIR_NAME = ".pi-web";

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
 * 解析数据目录：`explicit` > `setConfiguredDataDir()` > `PI_WEB_DATA_DIR` > `~/.pi-web`。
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
