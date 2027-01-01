import { useEffect, useRef, useState } from "react";
import { appSend, useAppGlobals, useIsManaged, useServiceInfo } from "../../app-globals";
import { useI18n } from "../../i18n";
import { isDesktopShell } from "../../desktop";
import { hasPendingUpdate, useDesktopUpdater } from "../../desktop-updater";
import { DesktopUpdatePanel } from "../DesktopUpdatePanel";
import { randomUuid } from "../../uuid";
import { buildUpdateCommand } from "../../update-command";
import { resolveUpdateDisplayVersion } from "./update-version";
import type { ChatState, UpdateAllItem } from "../../chat/chat-state-types";
import type { CommandDef } from "../../types";
import type { ViewName } from "../BarItem.types";

const PI_CORE_ITEM: UpdateAllItem = {
	name: "@earendil-works/pi-coding-agent",
	kind: "pi-core",
	current: "",
	latest: null,
	upToDate: false,
};

interface TopbarUpdateTerminal {
	create: (meta: {
		id: string;
		conversationId: string;
		title: string;
		cwd: string;
		cols: number;
		rows: number;
		running: boolean;
		exitCode: number | null;
		command?: CommandDef;
	}) => void;
	restart: (id: string) => void;
	select?: (id: string) => void;
}

/**
 * 顶栏「更新」入口的状态与渲染单源：桌面应用内更新与网页/CLI 的 npm 更新都在此收敛。
 * 返回的 renderUpdateBody / renderAllUpdatesBody 同时供扁平流的 BarItem（dropdownProps）
 * 与兜底 hostNodes 的 Dropdown 复用，保证两条渲染路径行为一致。
 */
export function useTopbarUpdate(
	chat: ChatState,
	terminal: TopbarUpdateTerminal,
	onViewChange: (view: ViewName, opts?: { skipAutoCreate?: boolean }) => void,
) {
	const { t } = useI18n();
	const { appVersion } = useAppGlobals();
	const managed = useIsManaged();
	const service = useServiceInfo();
	const [restarting, setRestarting] = useState(false);
	useEffect(() => {
		if (restarting && chat.status === "open") setRestarting(false);
	}, [restarting, chat.status]);

	const [updateOpen, setUpdateOpen] = useState(false);
	const inDesktopShell = isDesktopShell();
	const desktopUpdater = useDesktopUpdater();
	// 桌面版走应用内更新（desktop/updater.ts 的快照），网页/CLI 走 npm 那条：两者的「当前/最新」
	// 不能混着显示，否则会出现「npm 说有新版、安装包其实已经是最新」的错位。
	const shownVersion = resolveUpdateDisplayVersion({
		inDesktopShell,
		desktopCurrentVersion: desktopUpdater.state?.currentVersion,
		updateCurrent: chat.update?.current,
		appVersion,
	});
	const pendingDesktopUpdate = inDesktopShell && hasPendingUpdate(desktopUpdater.state);
	const updateWaiting = inDesktopShell
		? pendingDesktopUpdate
		: Boolean(chat.update && !chat.update.upToDate && chat.update.latest);
	const waitingVersion = inDesktopShell ? (desktopUpdater.state?.targetVersion ?? null) : (chat.update?.latest ?? null);

	const updateTermIdsRef = useRef<Set<string>>(new Set());

	useEffect(() => {
		if (updateTermIdsRef.current.size === 0) return;
		let finished = false;
		for (const tid of Array.from(updateTermIdsRef.current)) {
			const tm = chat.terminals.find((t) => t.id === tid);
			if (tm && !tm.running) {
				updateTermIdsRef.current.delete(tid);
				finished = true;
			}
		}
		if (finished && chat.ready) {
			appSend({ type: "check_update" });
			appSend({ type: "check_updates_all", force: true });
		}
	}, [chat.terminals, chat.ready]);

	const runUpdate = () => {
		if (!chat.ready) return;
		const title = t("updateTabTitle");
		const cmd: CommandDef = {
			name: title,
			command: "npm i -g pi-web-ui@latest",
			cwd: "${pwd}",
		};
		const existing = chat.terminals.find((tm) => tm.title === title);
		const targetId = existing ? existing.id : randomUuid();
		if (existing) {
			updateTermIdsRef.current.add(existing.id);
			terminal.restart(existing.id);
			appSend({
				type: "run_command",
				terminalId: existing.id,
				conversationId: existing.conversationId,
				command: cmd,
				cols: 80,
				rows: 24,
			});
		} else {
			updateTermIdsRef.current.add(targetId);
			terminal.create({
				id: targetId,
				conversationId: chat.activeConversationId || chat.state?.conversationId || "",
				title,
				cwd: chat.state?.cwd ?? "",
				cols: 80,
				rows: 24,
				running: true,
				exitCode: null,
				command: cmd,
			});
		}
		setUpdateOpen(false);
		terminal.select?.(targetId);
		onViewChange("terminal", { skipAutoCreate: true });
	};

	const runPkgUpdate = (items: UpdateAllItem[], title: string) => {
		if (!chat.ready || items.length === 0) return;
		const cmd: CommandDef = {
			name: title,
			command: buildUpdateCommand(items),
			cwd: "${pwd}",
		};
		const existing = chat.terminals.find((tm) => tm.title === title);
		const targetId = existing ? existing.id : randomUuid();
		if (existing) {
			updateTermIdsRef.current.add(existing.id);
			terminal.restart(existing.id);
			appSend({
				type: "run_command",
				terminalId: existing.id,
				conversationId: existing.conversationId,
				command: cmd,
				cols: 80,
				rows: 24,
			});
		} else {
			updateTermIdsRef.current.add(targetId);
			terminal.create({
				id: targetId,
				conversationId: chat.activeConversationId || chat.state?.conversationId || "",
				title,
				cwd: chat.state?.cwd ?? "",
				cols: 80,
				rows: 24,
				running: true,
				exitCode: null,
				command: cmd,
			});
		}
		setUpdateOpen(false);
		terminal.select?.(targetId);
		onViewChange("terminal", { skipAutoCreate: true });
	};

	const allUpdates = chat.updatesAll ?? [];
	const sdkInfo = chat.updatesSdk;
	const sdkSplit =
		sdkInfo && sdkInfo.newerInstalled ? { running: sdkInfo.running, installed: sdkInfo.newerInstalled } : null;
	const bundledInUse = sdkInfo?.bundledInUse === true;
	const coreRow = allUpdates.find((i) => i.kind === "pi-core" && !i.error);
	const bundledRelevant = bundledInUse && (!coreRow || !coreRow.upToDate);
	const bundledButton = bundledRelevant && !coreRow;
	const updatesCount = allUpdates.filter((i) => !i.upToDate && !i.error).length;
	const updatable = allUpdates.filter((i) => !i.upToDate && !i.error && i.kind !== "webui");
	const gitDisplayName = (item: UpdateAllItem) =>
		item.kind === "git-extension" && item.source ? item.source : item.name;
	const gitNameTitle = (item: UpdateAllItem) =>
		item.kind === "git-extension" && item.source && item.source !== item.name
			? `${item.source} (${item.name})`
			: item.name;
	const stripGitSha = (v: string) => {
		const s = v.replace(/ \([0-9a-f]{7}\)$/, "");
		return /^[0-9a-f]{7}$/.test(s) ? "" : s;
	};
	const extractGitSha = (v: string) => {
		const m = v.match(/\(([0-9a-f]{7})\)$/) ?? v.match(/^([0-9a-f]{7})$/);
		return m?.[1] ?? null;
	};
	const shortGitRange = (current: string, latest: string | null) => {
		if (!latest) return stripGitSha(current);
		const c = stripGitSha(current);
		const l = stripGitSha(latest);
		if (c !== l) return `${c} → ${l}`;
		const cSha = extractGitSha(current);
		const lSha = extractGitSha(latest);
		if (cSha && lSha && cSha !== lSha) {
			return c ? `${c} (${cSha} → ${lSha})` : `${cSha} → ${lSha}`;
		}
		return c;
	};
	const renderAllUpdatesBody = () => (
		<div className="dd-updates-all">
			<div className="dd-header">{t("updatesAllTitle")}</div>
			{chat.updatesAll === null ? (
				<div className="dd-note">{t("checkingUpdate")}</div>
			) : allUpdates.length === 0 ? (
				<div className="dd-note">{t("updatesAllUpToDate")}</div>
			) : (
				<ul className="dd-all-list">
					{allUpdates.map((item) => {
						const splitRow = sdkSplit != null && item.kind === "pi-core";
						const warn = !item.error && (!item.upToDate || splitRow);
						return (
							<li
								key={`${item.kind}:${item.name}`}
								className={`dd-all-item${item.error ? " err" : warn ? " warn" : ""}`}
							>
								{item.kind !== "webui" && !item.upToDate && !item.error && (
									<button
										type="button"
										className="dd-update-btn"
										onClick={() => runPkgUpdate([item], t("updatePkgTabTitle", { name: item.name }))}
									>
										{t("updateBtn")}
									</button>
								)}
								<span className="dd-all-name" title={gitNameTitle(item)}>
									{gitDisplayName(item)}
								</span>
								<span className="dd-all-meta">
									<span className="dd-all-kind">
										{item.kind === "webui"
											? t("kindWebUi")
											: item.kind === "pi-core"
												? t("kindPiCore")
												: item.kind === "engine"
													? t("kindEngine")
													: item.kind === "git-extension"
														? t("kindGitExtension")
														: item.kind === "plugin"
															? t("kindPlugin")
															: t("kindPackage")}
									</span>
									<span
										className="dd-all-vers"
										title={
											item.error
												? item.error
												: item.kind === "git-extension"
													? item.upToDate
														? item.current
														: `${item.current} → ${item.latest}`
													: undefined
										}
									>
										{item.error ? (
											item.kind === "pi-core" && item.current === "unknown" ? (
												t("piCoreUndetected")
											) : (
												t("updateCheckFailed")
											)
										) : item.kind === "git-extension" ? (
											item.upToDate ? (
												stripGitSha(item.current)
											) : (
												shortGitRange(item.current, item.latest)
											)
										) : item.kind === "plugin" ? (
											item.upToDate ? (
												item.current.startsWith("v") ? (
													item.current
												) : (
													stripGitSha(item.current)
												)
											) : (
												shortGitRange(item.current, item.latest)
											)
										) : item.upToDate ? (
											`v${item.current}`
										) : (
											<>
												v{item.current} → v{item.latest}
											</>
										)}
									</span>
									{splitRow && !item.error && (
										<span className="dd-split-run">{t("piCoreSplitRun", { running: sdkSplit.running })}</span>
									)}
								</span>
							</li>
						);
					})}
				</ul>
			)}
			{sdkSplit && (
				<div className="dd-note warn">
					{t("piSdkSplitNote", { running: sdkSplit.running, installed: sdkSplit.installed })}
				</div>
			)}
			{bundledRelevant && <div className="dd-note">{t("piSdkBundledNote", { running: sdkInfo!.running })}</div>}
			<div className="dd-actions">
				{bundledButton && (
					<button
						type="button"
						className="dd-refresh accent"
						style={{ flex: 1 }}
						onClick={() => runPkgUpdate([PI_CORE_ITEM], t("installGlobalEngineTabTitle"))}
					>
						{t("installGlobalEngineBtn")}
					</button>
				)}
				{updatable.length > 0 && (
					<button
						type="button"
						className="dd-refresh accent"
						style={{ flex: 1 }}
						onClick={() => runPkgUpdate(updatable, t("updateAllTabTitle"))}
					>
						{t("updateAllBtn")}
					</button>
				)}
				<button
					type="button"
					className="dd-refresh"
					style={updatable.length > 0 ? { flex: 1 } : undefined}
					disabled={chat.checkingUpdatesAll}
					onClick={() => appSend({ type: "check_updates_all", force: true })}
				>
					{chat.checkingUpdatesAll ? t("checkingUpdate") : t("updatesAllRefresh")}
				</button>
			</div>
		</div>
	);
	const renderUpdateBody = () => (
		<>
			<div className="dd-update">
				{inDesktopShell ? (
					<DesktopUpdatePanel updater={desktopUpdater} busy={chat.status === "open"} />
				) : (
					<>
						<div className="dd-row">
							<span>{t("currentVersion")}</span>
							<b>v{resolveUpdateDisplayVersion({ updateCurrent: chat.update?.current, appVersion }) ?? "…"}</b>
						</div>
						<div className="dd-row">
							<span>{t("latestVersion")}</span>
							<b>
								{chat.update === null
									? t("checkingUpdate")
									: chat.update.error
										? chat.update.error
										: chat.update.latest
											? `v${chat.update.latest}`
											: t("checkingUpdate")}
							</b>
						</div>
						{chat.update && chat.update.upToDate && <div className="dd-note ok">{t("upToDate")}</div>}
						{chat.update && !chat.update.upToDate && chat.update.latest && (
							<div className="dd-note warn">{t("updateAvailable", { version: chat.update.latest })}</div>
						)}
						{chat.update?.latestPublishedAt &&
							Date.now() - new Date(chat.update.latestPublishedAt).getTime() < 30 * 60_000 && (
								<div className="dd-note warn">
									{t("updateJustPublished", {
										version: chat.update.latest ?? "",
									})}
								</div>
							)}
						{chat.update && !chat.update.upToDate && chat.update.latest && (
							<div className="dd-note">{t("updateTerminalHint")}</div>
						)}
					</>
				)}
			</div>
			<div className="dd-actions">
				{/* 桌面版的检查 / 下载 / 安装都在 DesktopUpdatePanel 里按状态出现，这里不再放重复按钮。 */}
				{!inDesktopShell && (
					<button type="button" className="dd-refresh" onClick={() => appSend({ type: "check_update" })}>
						{chat.update === null ? t("checkingUpdate") : t("checkUpdate")}
					</button>
				)}
				{chat.update && !chat.update.upToDate && chat.update.latest && !inDesktopShell && (
					<button type="button" className="dd-refresh accent" onClick={runUpdate}>
						{t("updateNow")}
					</button>
				)}
				{service && (
					<button
						type="button"
						className="dd-refresh accent"
						disabled={restarting}
						title={t("restartServiceTip", { name: service.name })}
						onClick={() => {
							if (restarting) return;
							setRestarting(true);
							appSend({ type: "restart_service" });
						}}
					>
						{restarting ? t("restartingService") : t("restartService")}
					</button>
				)}
			</div>
		</>
	);
	return {
		renderUpdateBody,
		renderAllUpdatesBody,
		updatesCount,
		managed,
		appVersion,
		shownVersion,
		updateWaiting,
		waitingVersion,
		updateOpen,
		setUpdateOpen,
		desktopUpdater,
		inDesktopShell,
	};
}
