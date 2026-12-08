/** 用户在系统文件选择器里授权给 pi 的手机目录。 */
export interface PhoneFileRoot {
	/** 持久化 URI，同时作为目录 id。 */
	id: string;
	/** 系统显示名，如 Download / Documents。 */
	name: string;
	/** 原始 SAF tree URI。 */
	uri: string;
}

/** SAF 目录中的一项。path 是相对授权根目录的 POSIX 路径。 */
export interface PhoneFileEntry {
	name: string;
	path: string;
	directory: boolean;
	size: number;
	lastModified: number;
}

export interface PhoneFileList {
	root: string;
	path: string;
	name: string;
	entries: PhoneFileEntry[];
}

export interface PhoneFileRead {
	text: string;
	/** 文件实际大小（字节），即使内容被截断也返回真实大小。 */
	size: number;
	truncated: boolean;
}

export interface PiPhoneFilesPlugin {
	/** 列出所有已授权目录。 */
	getRoots(): Promise<{ roots: PhoneFileRoot[] }>;
	/** 打开系统目录选择器；用户选中后持久化授权并返回目录。 */
	pickDirectory(): Promise<PhoneFileRoot>;
	/** 撤销某个目录的持久化授权。 */
	revokeRoot(options: { id: string }): Promise<void>;
	list(options: { root: string; path?: string }): Promise<PhoneFileList>;
	read(options: { root: string; path: string; maxBytes?: number }): Promise<PhoneFileRead>;
	write(options: {
		root: string;
		path: string;
		content: string;
		append?: boolean;
	}): Promise<{ path: string; size: number }>;
	mkdir(options: { root: string; path: string }): Promise<{ path: string }>;
	delete(options: { root: string; path: string }): Promise<{ deleted: boolean }>;
	rename(options: { root: string; path: string; newName: string }): Promise<{ path: string }>;
}
