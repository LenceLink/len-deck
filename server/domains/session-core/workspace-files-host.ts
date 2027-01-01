/**
 * 文件树与 SCM 宿主（ARCH-02 / Wave 4，Strangler 模式落地）。
 *
 * 背景：`ClientSession` / `UniversalSession` / `DshClientSession` 三套引擎此前各自：
 * 1. 用一份几乎相同的回调装配 `new FilesService({ emit, isDisposed, getCwd, getActiveCwd, ... })`；
 * 2. 在类里重复写 13 个仅转发到 `this.files` 的文件/SCM 薄包装方法
 *    （listFiles / searchFiles / readFile / writeFile / uploadFile / createEntry /
 *     renameEntry / deleteEntry / copyEntry / revealEntry / openDefaultEntry / openPath / scmQuery）。
 *
 * 本域把两者收成统一的 WorkspaceFilesHost + WorkspaceFilesPort（DF-A6）：
 * - `WorkspaceFilesHost extends FilesService`：把三引擎的宿主差异（send/emit 回调、cwd 来源、
 *   上传上限来源、语言、销毁判定）收敛为一份强类型配置；路径边界、高危根保护、错误处理与
 *   notice 文案仍由 `FilesService` 单源负责，不在引擎侧复制；
 * - `createStandardFilesPort`：三引擎通过 `get files(): WorkspaceFilesPort` 暴露端口，
 *   彻底消除原型补丁与双轨薄壳方法。
 */
import { FilesService, type ProtectedRootOptions } from "../../files-service.js";
import type { WorkspaceFilesPort } from "../../contracts/session-slices.js";
import type { ServerLang } from "../../i18n.js";
import type { ServerMessage } from "../../protocol.js";

/**
 * 三引擎装配文件宿主时的差异面（全部由引擎侧闭包提供，Host 不持有引擎引用）：
 * - Pi：`emit` 走 `this.emit`，`getActiveCwd` 取活动会话 cwd，`getLang` 取会话语言，上传上限取 `settingsSvc.current`；
 * - Universal：`emit` 走 `this.send`，`getActiveCwd` 与 `getCwd` 同为 `this.cwd`，不传 `getLang`，上传上限走 `uploadLimitBytes`；
 * - DSH：`emit` 走 `this.emit`，`getActiveCwd` 与 `getCwd` 同为 `this.cwd`，不传 `getLang`，上传上限取 `stateStore` 快照。
 */
export interface WorkspaceFilesHostOptions {
	/** 推送消息到当前客户端（Pi/DSH 为 `emit`，Universal 为 `send`）。 */
	emit: (msg: ServerMessage) => void;
	/** 会话是否已销毁：watcher / 异步回调据此早退。 */
	isDisposed: () => boolean;
	/** 当前工作目录（工作区根）：文件树、读写与路径边界的基准。 */
	getCwd: () => string;
	/** 全局搜索与 SCM 使用的活动目录；缺省回落到 `getCwd`（Universal/DSH 与 cwd 相同）。 */
	getActiveCwd?: () => string;
	/** 提示/错误文案语言；缺省不传给 FilesService，保持其默认语言行为（Universal/DSH 原状）。 */
	getLang?: () => ServerLang;
	/** 上传大小上限（字节）；缺省走 FilesService 内置兜底。 */
	getUploadMaxBytes?: () => number;
	/** 高危根判定的注入点（单测用）；生产缺省走 FilesService 的 homedir / data-dir 单源。 */
	protectedRoots?: ProtectedRootOptions;
}

/**
 * 文件树与 SCM 宿主：按引擎配置构造 `FilesService`，并把 13 个会话方法收在一处。
 * 继承 `FilesService` 后，`makeDir` / `completePath` / `unwatchDir` / `unwatchGit` 等既有调用点无需改动。
 */
export class WorkspaceFilesHost extends FilesService {
	constructor(options: WorkspaceFilesHostOptions) {
		const { emit, isDisposed, getCwd, getActiveCwd, getLang, getUploadMaxBytes, protectedRoots } = options;
		super({
			emit,
			isDisposed,
			getCwd,
			getActiveCwd: getActiveCwd ?? getCwd,
			...(getLang ? { getLang } : {}),
			...(getUploadMaxBytes ? { getUploadMaxBytes } : {}),
			...(protectedRoots ? { protectedRoots } : {}),
		});
	}
}

/** 标准文件端口工厂配置：三引擎差异仅通过 getFiles 与可选回调注入。 */
export interface StandardFilesPortOptions {
	/** 惰性获取文件宿主（兼容测试假体按需覆盖 filesHost）。 */
	getFiles: () => WorkspaceFilesHost;
	/** `makeDir(path, setAsCwd)` 创建成功且 setAsCwd === true 时回调（Pi/DSH 用于切换 cwd）。 */
	onMakeDirCreated?: (created: string) => Promise<void>;
	/** 仅支持 AI 生成提交信息的引擎（Pi/Universal）传入；未传入时不挂该属性。 */
	scmGenCommitMessage?: (reqId: number) => Promise<void>;
}

/** 创建标准 WorkspaceFilesPort：13 个文件/SCM 方法 + completePath / makeDir 统一转发到 WorkspaceFilesHost。 */
export function createStandardFilesPort(options: StandardFilesPortOptions): WorkspaceFilesPort {
	const { getFiles, onMakeDirCreated, scmGenCommitMessage } = options;
	const port: WorkspaceFilesPort = {
		listFiles: (path) => getFiles().listFiles(path),
		searchFiles: (query, reqId, scope) => getFiles().searchFiles(query, reqId, scope),
		readFile: (path) => getFiles().readFile(path),
		writeFile: (path, text) => getFiles().writeFile(path, text),
		uploadFile: (dirPath, name, data, uploadId) => getFiles().uploadFile(dirPath, name, data, uploadId),
		createEntry: (dir, name, kind) => getFiles().createEntry(dir, name, kind),
		renameEntry: (path, newName) => getFiles().renameEntry(path, newName),
		deleteEntry: (path) => getFiles().deleteEntry(path),
		copyEntry: (src, destDir, move) => getFiles().copyEntry(src, destDir, move),
		revealEntry: (path) => getFiles().revealEntry(path),
		openDefaultEntry: (path) => getFiles().openDefaultEntry(path),
		openPath: (path) => getFiles().openPath(path),
		scmQuery: (kind, reqId, opts) => getFiles().scmQuery(kind, reqId, opts),
		completePath: (path) => getFiles().completePath(path),
		makeDir: async (path, setAsCwd) => {
			const created = await getFiles().makeDir(path);
			if (created && setAsCwd === true && onMakeDirCreated) {
				await onMakeDirCreated(created);
			}
		},
	};
	// 仅在传入时挂载属性，保证 typeof port.scmGenCommitMessage === "function" 判定准确。
	if (scmGenCommitMessage) {
		port.scmGenCommitMessage = scmGenCommitMessage;
	}
	return port;
}
