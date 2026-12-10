/** 远程 SSH 域消息处理。 */
import type { ClientMessage, ServerMessage } from "../../protocol.js";
import type { RemoteSshService } from "../../remote-ssh-service.js";

export function handleRemoteSshMessage(
	msg: ClientMessage,
	remoteSshSvc: RemoteSshService,
	send: (msg: ServerMessage) => void,
): boolean {
	switch (msg.type) {
		case "remote_ssh_probe":
			void (async () => {
				const res = await remoteSshSvc.probe(msg.params);
				send({
					type: "remote_ssh_probe_result",
					reqId: msg.reqId,
					...res,
				});
			})();
			return true;
		case "remote_ssh_trust_host":
			void (async () => {
				const res = await remoteSshSvc.trustHostKey({
					host: msg.host,
					port: msg.port,
					fingerprint: msg.fingerprint,
					replace: msg.replace,
				});
				send({
					type: "remote_ssh_trust_host_result",
					reqId: msg.reqId,
					...res,
				});
			})();
			return true;
		case "remote_ssh_list_dir":
			void (async () => {
				const res = await remoteSshSvc.listDir(msg.connectionId, msg.path);
				send({
					type: "remote_ssh_list_dir_result",
					reqId: msg.reqId,
					...res,
				});
			})();
			return true;
		case "remote_ssh_install_tools":
			void (async () => {
				const res = await remoteSshSvc.installTools(msg.connectionId, msg.tools);
				send({
					type: "remote_ssh_install_result",
					reqId: msg.reqId,
					...res,
				});
			})();
			return true;
		case "remote_ssh_list_profiles":
			void (async () => {
				const profiles = await remoteSshSvc.listProfiles();
				const error = remoteSshSvc.profilesStorageIssue();
				send({
					type: "remote_ssh_profiles_result",
					reqId: msg.reqId,
					profiles,
					...(error ? { error } : {}),
				});
			})();
			return true;
		case "remote_ssh_delete_profile":
			void (async () => {
				try {
					await remoteSshSvc.deleteProfile(msg.name);
				} catch (error) {
					// 删不掉（配置文件认不出 / 写失败）也要回执，不能静默；列表按磁盘实际情况回。
					console.error("[remote-ssh] 删除 profile 未落盘:", error);
					send({
						type: "remote_ssh_profiles_result",
						profiles: await remoteSshSvc.listProfiles(),
						error: (error as Error).message || String(error),
					});
					return;
				}
				const profiles = await remoteSshSvc.listProfiles();
				send({
					type: "remote_ssh_profiles_result",
					profiles,
				});
			})();
			return true;
		default:
			return false;
	}
}
