import { appSend } from "./app-globals";
import type { Translate } from "./i18n";
import type {
	RemoteSshDirItem,
	RemoteSshHostTrustOffer,
	RemoteSshProbeParams,
	RemoteSshProfileSummary,
	RemoteSshSystemInfo,
	RemoteSshToolsInfo,
	ServerMessage,
} from "./types";

type RemoteSshListener = (msg: ServerMessage) => void;
const listeners = new Set<RemoteSshListener>();

export function subscribeRemoteSsh(fn: RemoteSshListener): () => void {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
}

export function dispatchRemoteSshMessage(msg: ServerMessage): void {
	for (const l of listeners) {
		try {
			l(msg);
		} catch (err) {
			console.error("[remote-ssh-client] listener error:", err);
		}
	}
}

export function formatRemoteWorkspaceUri(username: string, host: string, port: number, remotePath: string): string {
	const normPath = remotePath.startsWith("/") ? remotePath : `/${remotePath}`;
	return `ssh://${username}@${host}:${port}${normPath}`;
}

export function isRemoteWorkspaceUri(uri?: string): boolean {
	return Boolean(uri && uri.startsWith("ssh://"));
}

export function parseRemoteWorkspaceUri(uri: string): {
	username: string;
	host: string;
	port: number;
	remotePath: string;
} | null {
	if (!isRemoteWorkspaceUri(uri)) return null;
	const match = /^ssh:\/\/([^@]+)@([^:]+):(\d+)(\/.*)$/.exec(uri);
	if (!match) return null;
	return {
		username: match[1],
		host: match[2],
		port: parseInt(match[3], 10),
		remotePath: match[4],
	};
}

let nextReqId = 1;

type PendingRemoteSshAbort = () => void;
/** 当前所有等待服务端应答的远端 SSH 请求的取消回调，断线时统一收口。 */
const pendingRequests = new Set<PendingRemoteSshAbort>();

/** 断线时立刻结束所有悬挂的远端 SSH 请求并移除监听，避免调用方永久等待。 */
export function abortPendingRemoteSsh(): void {
	const pending = Array.from(pendingRequests);
	pendingRequests.clear();
	for (const abort of pending) {
		try {
			abort();
		} catch (err) {
			console.error("[remote-ssh-client] abort pending error:", err);
		}
	}
}

export function requestRemoteProbe(
	params: RemoteSshProbeParams,
	t: Translate,
): Promise<{
	ok: boolean;
	connectionId?: string;
	error?: string;
	system?: RemoteSshSystemInfo;
	tools?: RemoteSshToolsInfo;
	packageManager?: string;
	suggestedInstall?: string[];
	hostTrust?: RemoteSshHostTrustOffer;
	/** 连上了但 profile 没落盘的原因（存储文件认不出 / 写失败）：不阻断连接，但必须让用户看到。 */
	profileSaveError?: string;
}> {
	const reqId = `probe_${Date.now()}_${nextReqId++}`;
	return new Promise((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let unsubscribe: (() => void) | null = null;
		const finish = (result: {
			ok: boolean;
			connectionId?: string;
			error?: string;
			system?: RemoteSshSystemInfo;
			tools?: RemoteSshToolsInfo;
			packageManager?: string;
			suggestedInstall?: string[];
			hostTrust?: RemoteSshHostTrustOffer;
			profileSaveError?: string;
		}) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			unsubscribe?.();
			pendingRequests.delete(abort);
			resolve(result);
		};
		const abort = () => finish({ ok: false, error: t("remoteSshSocketDown") });
		unsubscribe = subscribeRemoteSsh((msg) => {
			if (msg.type === "remote_ssh_probe_result" && msg.reqId === reqId) {
				finish({
					ok: msg.ok,
					connectionId: msg.connectionId,
					error: msg.error,
					system: msg.system,
					tools: msg.tools,
					packageManager: msg.packageManager,
					suggestedInstall: msg.suggestedInstall,
					hostTrust: (msg as any).hostTrust,
					profileSaveError: msg.profileSaveError,
				});
			}
		});
		pendingRequests.add(abort);
		timer = setTimeout(() => {
			finish({ ok: false, error: t("remoteSshSocketDownRetry") });
		}, 30_000);

		const sent = appSend({
			type: "remote_ssh_probe",
			reqId,
			params,
		});

		if (!sent) abort();
	});
}

export function requestRemoteListDir(
	connectionId: string,
	t: Translate,
	dirPath?: string,
): Promise<{
	ok: boolean;
	connectionId: string;
	path: string;
	parentPath?: string | null;
	items: RemoteSshDirItem[];
	error?: string;
}> {
	const reqId = `listdir_${Date.now()}_${nextReqId++}`;
	return new Promise((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let unsubscribe: (() => void) | null = null;
		const finish = (result: {
			ok: boolean;
			connectionId: string;
			path: string;
			parentPath?: string | null;
			items: RemoteSshDirItem[];
			error?: string;
		}) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			unsubscribe?.();
			pendingRequests.delete(abort);
			resolve(result);
		};
		const fail = (error: string) => finish({ ok: false, connectionId, path: dirPath || "/", items: [], error });
		const abort = () => fail(t("remoteSshSocketDown"));
		unsubscribe = subscribeRemoteSsh((msg) => {
			if (msg.type === "remote_ssh_list_dir_result" && msg.reqId === reqId) {
				finish({
					ok: msg.ok,
					connectionId: msg.connectionId,
					path: msg.path,
					parentPath: msg.parentPath,
					items: msg.items,
					error: msg.error,
				});
			}
		});
		pendingRequests.add(abort);
		timer = setTimeout(() => fail(t("remoteSshSocketDownRetry")), 30_000);

		const sent = appSend({
			type: "remote_ssh_list_dir",
			reqId,
			connectionId,
			path: dirPath,
		});

		if (!sent) abort();
	});
}

export function requestRemoteInstallTools(
	connectionId: string,
	tools: string[],
	t: Translate,
): Promise<{
	ok: boolean;
	connectionId: string;
	tool: string;
	output?: string;
	error?: string;
}> {
	const reqId = `install_${Date.now()}_${nextReqId++}`;
	return new Promise((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let unsubscribe: (() => void) | null = null;
		const finish = (result: { ok: boolean; connectionId: string; tool: string; output?: string; error?: string }) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			unsubscribe?.();
			pendingRequests.delete(abort);
			resolve(result);
		};
		const fail = (error: string) => finish({ ok: false, connectionId, tool: tools[0] || "", error });
		const abort = () => fail(t("remoteSshSocketDown"));
		unsubscribe = subscribeRemoteSsh((msg) => {
			if (msg.type === "remote_ssh_install_result" && msg.reqId === reqId) {
				finish({
					ok: msg.ok,
					connectionId: msg.connectionId,
					tool: msg.tool,
					output: msg.output,
					error: msg.error,
				});
			}
		});
		pendingRequests.add(abort);
		// 安装工具可能耗时较长，单独放宽到 180s
		timer = setTimeout(() => fail(t("remoteSshSocketDownRetry")), 180_000);

		const sent = appSend({
			type: "remote_ssh_install_tools",
			reqId,
			connectionId,
			tools,
		});

		if (!sent) abort();
	});
}

export function requestRemoteProfiles(): Promise<RemoteSshProfileSummary[]> {
	const reqId = `profiles_${Date.now()}_${nextReqId++}`;
	return new Promise((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let unsubscribe: (() => void) | null = null;
		const finish = (profiles: RemoteSshProfileSummary[]) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			unsubscribe?.();
			pendingRequests.delete(abort);
			resolve(profiles);
		};
		const abort = () => finish([]);
		unsubscribe = subscribeRemoteSsh((msg) => {
			if (msg.type === "remote_ssh_profiles_result" && msg.reqId === reqId) {
				finish(msg.profiles);
			}
		});
		pendingRequests.add(abort);
		timer = setTimeout(() => finish([]), 30_000);

		const sent = appSend({
			type: "remote_ssh_list_profiles",
			reqId,
		});

		if (!sent) abort();
	});
}

export function deleteRemoteProfile(name: string): void {
	appSend({
		type: "remote_ssh_delete_profile",
		name,
	});
}

export function requestRemoteTrustHost(
	args: {
		host: string;
		port: number;
		fingerprint: string;
		replace?: boolean;
	},
	t: Translate,
): Promise<{ ok: boolean; error?: string }> {
	const reqId = `trust_${Date.now()}_${nextReqId++}`;
	return new Promise((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let unsubscribe: (() => void) | null = null;
		const finish = (result: { ok: boolean; error?: string }) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			unsubscribe?.();
			pendingRequests.delete(abort);
			resolve(result);
		};
		const abort = () => finish({ ok: false, error: t("remoteSshSocketDown") });
		unsubscribe = subscribeRemoteSsh((msg) => {
			if (msg.type === "remote_ssh_trust_host_result" && msg.reqId === reqId) {
				finish({ ok: msg.ok, error: msg.error });
			}
		});
		pendingRequests.add(abort);
		timer = setTimeout(() => finish({ ok: false, error: t("remoteSshSocketDownRetry") }), 30_000);
		const sent = appSend({ type: "remote_ssh_trust_host", reqId, ...args });
		if (!sent) abort();
	});
}
