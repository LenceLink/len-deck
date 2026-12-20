/**
 * 文件树与 SCM 宿主（ARCH-02 / Wave 4，Strangler 模式落地）。
 *
 * 背景：`ClientSession` / `UniversalSession` / `DshClientSession` 三套引擎此前各自：
 * 1. 用一份几乎相同的回调装配 `new FilesService({ emit, isDisposed, getCwd, getActiveCwd, ... })`；
 * 2. 在类里重复写 13 个仅转发到 `this.files` 的文件/SCM 薄包装方法
 *    （listFiles / searchFiles / readFile / writeFile / uploadFile / createEntry /
 *     renameEntry / deleteEntry / copyEntry / revealEntry / openDefaultEntry / openPath / scmQuery）。
 *
 * 本域把两者收成统一的 WorkspaceFilesHost：
 * - `WorkspaceFilesHost extends FilesService`：把三引擎的宿主差异（send/emit 回调、cwd 来源、
 *   上传上限来源、语言、销毁判定）收敛为一份强类型配置；路径边界、高危根保护、错误处理与
 *   notice 文案仍由 `FilesService` 单源负责，不在引擎侧复制；
 * - `installWorkspaceFilesMethods(引擎原型)`：把 13 个同名方法一次性装到三套引擎原型上，
 *   方法内部仍委托 `this.files`，保持对外方法名/签名、原型链与测试假体（`Object.create(原型)`）语义不变。
 */
import { FilesService, type ProtectedRootOptions } from "../../files-service.js";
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

/** 13 个文件/SCM 会话方法的对外签名（与三引擎既有方法及 `FileSession` 契约一致）。 */
export interface WorkspaceFilesSessionApi {
	listFiles(path?: string): Promise<void>;
	searchFiles(query: string, reqId: number, scope?: string): Promise<void>;
	readFile(path: string): Promise<void>;
	writeFile(path: string, text: string): Promise<void>;
	uploadFile(dirPath: string, name: string, data: string, uploadId?: string): Promise<void>;
	createEntry(dir: string, name: string, kind: "file" | "dir"): Promise<void>;
	renameEntry(path: string, newName: string): Promise<void>;
	deleteEntry(path: string): Promise<void>;
	copyEntry(src: string, destDir: string, move?: boolean): Promise<void>;
	revealEntry(path: string): Promise<void>;
	openDefaultEntry(path: string): Promise<void>;
	openPath(path: string): Promise<void>;
	scmQuery(
		kind: "status" | "history" | "filediff" | "commit",
		reqId: number,
		opts?: { path?: string; hash?: string },
	): Promise<void>;
}

/** 13 个方法名的唯一清单（导出给测试与安装器复用）。 */
export const WORKSPACE_FILES_SESSION_METHOD_NAMES = [
	"listFiles",
	"searchFiles",
	"readFile",
	"writeFile",
	"uploadFile",
	"createEntry",
	"renameEntry",
	"deleteEntry",
	"copyEntry",
	"revealEntry",
	"openDefaultEntry",
	"openPath",
	"scmQuery",
] as const satisfies readonly (keyof WorkspaceFilesSessionApi)[];

export type WorkspaceFilesSessionMethodName = (typeof WORKSPACE_FILES_SESSION_METHOD_NAMES)[number];

/** 原型方法运行时的接收者：三套引擎都持有 `files` 字段（WorkspaceFilesHost）。 */
interface WorkspaceFilesCarrier {
	files: WorkspaceFilesHost;
}

type WorkspaceFilesSessionMethods = {
	[K in WorkspaceFilesSessionMethodName]: (
		this: WorkspaceFilesCarrier,
		...args: Parameters<WorkspaceFilesSessionApi[K]>
	) => ReturnType<WorkspaceFilesSessionApi[K]>;
};

/**
 * 13 个方法的唯一实现：只做参数转发，具体路径边界/校验/通知全部在 WorkspaceFilesHost（FilesService）内。
 * 逐条保留三引擎原有参数顺序与可选参数（含 scmQuery 的 `{ path, hash }` 选项对象）。
 */
const WORKSPACE_FILES_SESSION_METHODS: WorkspaceFilesSessionMethods = {
	async listFiles(this: WorkspaceFilesCarrier, path?: string): Promise<void> {
		return this.files.listFiles(path);
	},
	async searchFiles(this: WorkspaceFilesCarrier, query: string, reqId: number, scope?: string): Promise<void> {
		return this.files.searchFiles(query, reqId, scope);
	},
	async readFile(this: WorkspaceFilesCarrier, path: string): Promise<void> {
		return this.files.readFile(path);
	},
	async writeFile(this: WorkspaceFilesCarrier, path: string, text: string): Promise<void> {
		return this.files.writeFile(path, text);
	},
	async uploadFile(
		this: WorkspaceFilesCarrier,
		dirPath: string,
		name: string,
		data: string,
		uploadId?: string,
	): Promise<void> {
		return this.files.uploadFile(dirPath, name, data, uploadId);
	},
	async createEntry(this: WorkspaceFilesCarrier, dir: string, name: string, kind: "file" | "dir"): Promise<void> {
		return this.files.createEntry(dir, name, kind);
	},
	async renameEntry(this: WorkspaceFilesCarrier, path: string, newName: string): Promise<void> {
		return this.files.renameEntry(path, newName);
	},
	async deleteEntry(this: WorkspaceFilesCarrier, path: string): Promise<void> {
		return this.files.deleteEntry(path);
	},
	async copyEntry(this: WorkspaceFilesCarrier, src: string, destDir: string, move?: boolean): Promise<void> {
		return this.files.copyEntry(src, destDir, move);
	},
	async revealEntry(this: WorkspaceFilesCarrier, path: string): Promise<void> {
		return this.files.revealEntry(path);
	},
	async openDefaultEntry(this: WorkspaceFilesCarrier, path: string): Promise<void> {
		return this.files.openDefaultEntry(path);
	},
	async openPath(this: WorkspaceFilesCarrier, path: string): Promise<void> {
		return this.files.openPath(path);
	},
	async scmQuery(
		this: WorkspaceFilesCarrier,
		kind: "status" | "history" | "filediff" | "commit",
		reqId: number,
		opts?: { path?: string; hash?: string },
	): Promise<void> {
		return this.files.scmQuery(kind, reqId, opts);
	},
};

/**
 * 把 13 个文件/SCM 方法安装到引擎原型上（非枚举，与 class 方法描述符一致）。
 * 三套引擎在模块顶层各调用一次，方法定义与转发逻辑只在本文件维护一份。
 */
export function installWorkspaceFilesMethods(target: object): void {
	for (const name of WORKSPACE_FILES_SESSION_METHOD_NAMES) {
		Object.defineProperty(target, name, {
			configurable: true,
			enumerable: false,
			writable: true,
			value: WORKSPACE_FILES_SESSION_METHODS[name],
		});
	}
}
