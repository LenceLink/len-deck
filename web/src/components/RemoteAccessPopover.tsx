import "../styles/remote-access.css";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
	FiCheck,
	FiChevronDown,
	FiChevronRight,
	FiCopy,
	FiGrid,
	FiLock,
	FiRefreshCw,
	FiTrash2,
	FiX,
} from "react-icons/fi";
import { useT } from "../i18n";
import { useOverlayZIndex } from "../overlay-stack";
import { copyTextToClipboard } from "../use-copy-feedback";
import { useFloatingPanel } from "../use-floating-panel";
import { generateQrCodeDataUrl } from "../qrcode";
import {
	canRevokeRemoteAccessLink,
	createRemoteAccessLink,
	disableRemoteAccess,
	enableRemoteAccess,
	fetchRemoteAccessStatus,
	findPrimaryRemoteAccessLink,
	formatRemoteAccessTime,
	isRemoteAccessEntitlementRestricted,
	isRemoteAccessForbiddenError,
	isRemoteAccessLinkPausedExpired,
	remoteAccessAccessModeLabelKey,
	remoteAccessAccessModeTone,
	remoteAccessConnectionLabelKey,
	remoteAccessConnectionTone,
	remoteAccessErrorMessage,
	remoteAccessLinkStatusLabelKey,
	remoteAccessRouteLabelKey,
	remoteAccessRouteTone,
	revokeRemoteAccessLink,
	rotateRemoteAccessLink,
	sortRemoteAccessLinks,
	totalRemoteAccessSessions,
	updateRemoteAccessConfig,
	type RemoteAccessStatus,
	type RemoteAccessTunnelLinkView,
	type TunnelAccessMode,
	type TunnelPasscodeMode,
} from "../remote-access";

/** 临时链接 / 开启选项的固定有效期预设。 */
const TTL_OPTIONS = [
	{ key: "remoteAccessTtl2h", ms: 2 * 60 * 60_000 },
	{ key: "remoteAccessTtl24h", ms: 24 * 60 * 60_000 },
	{ key: "remoteAccessTtl7d", ms: 7 * 24 * 60 * 60_000 },
] as const;

const DEFAULT_TTL_MS = TTL_OPTIONS[0].ms;
const STATUS_POLL_MS = 5000;

export interface RemoteAccessPopoverProps {
	/** 触发浮层的按钮元素（用于定位与点外关闭判定） */
	anchor: HTMLElement | null;
	onClose: () => void;
}

/** 把新建/轮换返回的链接合并进状态，避免后端只返回增量时列表丢项。 */
function mergeLinkIntoStatus(status: RemoteAccessStatus, link?: RemoteAccessTunnelLinkView): RemoteAccessStatus {
	if (!link) return status;
	const exists = status.links.some((item) => item.id === link.id);
	const merged = exists ? status.links.map((item) => (item.id === link.id ? link : item)) : [...status.links, link];
	return { ...status, links: sortRemoteAccessLinks(merged) };
}

/**
 * 远程访问管理浮层（桌面浮层；Portal 到 body + useFloatingPanel 定位 + useOverlayZIndex 叠栈）。
 *
 * 打开时拉取状态；已开启时每 5s 轻量轮询刷新线路徽章与活跃连接数，卸载/关闭自动清定时器。
 */
export function RemoteAccessPopover({ anchor, onClose }: RemoteAccessPopoverProps) {
	const t = useT();
	const overlayZIndex = useOverlayZIndex(true);
	const { panelRef, style, measure } = useFloatingPanel({
		open: true,
		anchor,
		align: "right",
		side: "bottom",
		gap: 6,
		fitSide: true,
		onClose,
	});

	const [status, setStatus] = useState<RemoteAccessStatus | null>(null);
	const [loading, setLoading] = useState(true);
	const [forbidden, setForbidden] = useState(false);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState("");
	const [showAdvanced, setShowAdvanced] = useState(false);
	const [mode, setMode] = useState<"fixed" | "temporary">("fixed");
	const [accessMode, setAccessMode] = useState<TunnelAccessMode>("full");
	const [ttlMs, setTtlMs] = useState<number>(DEFAULT_TTL_MS);
	const [passcodeMode, setPasscodeMode] = useState<TunnelPasscodeMode>("random");
	const [passcode, setPasscode] = useState("");
	const [relayInput, setRelayInput] = useState("");
	const [showQr, setShowQr] = useState(false);
	const [qrDataUrl, setQrDataUrl] = useState("");
	const [qrError, setQrError] = useState(false);
	const [confirmRotateId, setConfirmRotateId] = useState<string | null>(null);
	const [tempTtlMs, setTempTtlMs] = useState<number>(DEFAULT_TTL_MS);
	const [tempAccessMode, setTempAccessMode] = useState<TunnelAccessMode>("full");
	const [tempPasscodeMode, setTempPasscodeMode] = useState<TunnelPasscodeMode>("random");
	const [tempPasscode, setTempPasscode] = useState("");
	const [showRelaySettings, setShowRelaySettings] = useState(false);
	const [relaySaved, setRelaySaved] = useState(false);
	const [copiedId, setCopiedId] = useState<string | null>(null);
	const copyTimerRef = useRef<number | null>(null);
	const savedTimerRef = useRef<number | null>(null);
	// 递增代数防止写操作（启用/关闭/撤销/轮换）与 5s 后台轮询回包竞态覆写最新状态
	const statusEpochRef = useRef(0);

	const showError = (err: unknown, key: "remoteAccessLoadFailed" | "remoteAccessActionFailed") => {
		if (isRemoteAccessForbiddenError(err, key === "remoteAccessLoadFailed")) {
			setForbidden(true);
			setStatus(null);
			setError("");
			return;
		}
		setError(t(key, { error: remoteAccessErrorMessage(err) || "?" }));
	};

	// 打开浮层时拉取一次状态；403（访客隧道访问）走友好提示
	useEffect(() => {
		let cancelled = false;
		(async () => {
			try {
				const next = await fetchRemoteAccessStatus();
				if (cancelled) return;
				setStatus(next);
				setRelayInput(next.relayUrl ?? "");
				const existingFixed = next.links.find((l) => l.mode === "fixed" && l.status !== "revoked");
				if (existingFixed?.accessMode) {
					setAccessMode(existingFixed.accessMode);
				}
				setForbidden(false);
				setError("");
			} catch (err) {
				if (!cancelled) showError(err, "remoteAccessLoadFailed");
			} finally {
				if (!cancelled) setLoading(false);
			}
		})();
		return () => {
			cancelled = true;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// 已开启时每 5s 轻量轮询状态（线路徽章 / 活跃连接数）；关闭或卸载清定时器
	const enabled = status?.enabled === true;
	useEffect(() => {
		if (!enabled) return;
		let cancelled = false;
		let inFlight = false;
		const timer = window.setInterval(async () => {
			if (inFlight) return;
			inFlight = true;
			const epoch = statusEpochRef.current;
			try {
				const next = await fetchRemoteAccessStatus();
				if (cancelled || epoch !== statusEpochRef.current) return;
				setStatus(next);
				setForbidden(false);
				setError("");
			} catch (err) {
				if (cancelled || epoch !== statusEpochRef.current) return;
				if (isRemoteAccessForbiddenError(err, true)) {
					setForbidden(true);
					setStatus(null);
					setError("");
				}
			} finally {
				inFlight = false;
			}
		}, STATUS_POLL_MS);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [enabled]);

	useEffect(() => {
		return () => {
			if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
			if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
		};
	}, []);

	useLayoutEffect(() => {
		measure();
	});

	const primaryLink = findPrimaryRemoteAccessLink(status);
	const primaryUrl = primaryLink?.status === "active" ? (primaryLink.url ?? "") : "";
	const restricted = isRemoteAccessEntitlementRestricted(status);

	// 二维码始终本地生成 data URL，不请求第三方服务
	useEffect(() => {
		if (!showQr || !primaryUrl) {
			if (!primaryUrl) setShowQr(false);
			setQrDataUrl("");
			setQrError(false);
			return;
		}
		let cancelled = false;
		setQrError(false);
		generateQrCodeDataUrl(primaryUrl)
			.then((url) => {
				if (!cancelled) setQrDataUrl(url);
			})
			.catch(() => {
				if (!cancelled) {
					setQrDataUrl("");
					setQrError(true);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [showQr, primaryUrl]);

	const runAction = async (key: string, action: () => Promise<void>) => {
		if (busy) return;
		statusEpochRef.current += 1;
		setBusy(key);
		setError("");
		try {
			await action();
			statusEpochRef.current += 1;
		} catch (err) {
			showError(err, "remoteAccessActionFailed");
		} finally {
			setBusy("");
		}
	};

	const copyLink = async (id: string, url: string) => {
		const ok = await copyTextToClipboard(url);
		if (!ok) return;
		setCopiedId(id);
		if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
		copyTimerRef.current = window.setTimeout(() => {
			setCopiedId(null);
			copyTimerRef.current = null;
		}, 1600);
	};

	const handleEnable = () =>
		runAction("enable", async () => {
			const body: Parameters<typeof enableRemoteAccess>[0] = { mode, accessMode, passcodeMode };
			if (mode === "temporary") body.ttlMs = ttlMs;
			if (passcodeMode === "custom") {
				const trimmedPasscode = passcode.trim();
				if (trimmedPasscode) body.passcode = trimmedPasscode;
			}
			const trimmedRelay = relayInput.trim();
			if (trimmedRelay && !status?.relayUrlFromEnv) body.relayUrl = trimmedRelay;
			const next = await enableRemoteAccess(body);
			const { link, ...rest } = next;
			setStatus(mergeLinkIntoStatus(rest as RemoteAccessStatus, link));
			setRelayInput(rest.relayUrl ?? "");
			setPasscode("");
			setShowAdvanced(false);
			setForbidden(false);
		});

	const handleDisable = () =>
		runAction("disable", async () => {
			const next = await disableRemoteAccess();
			setStatus(next);
			setRelayInput(next.relayUrl ?? "");
			setShowQr(false);
			setConfirmRotateId(null);
		});

	const handleRotate = (id: string) =>
		runAction(`rotate:${id}`, async () => {
			const next = await rotateRemoteAccessLink(id);
			setStatus(mergeLinkIntoStatus(next.status, next.link));
			setConfirmRotateId(null);
		});

	const handleCreateTemporary = () =>
		runAction("create", async () => {
			const trimmed = tempPasscode.trim();
			const next = await createRemoteAccessLink({
				mode: "temporary",
				accessMode: tempAccessMode,
				ttlMs: tempTtlMs,
				passcodeMode: tempPasscodeMode,
				...(tempPasscodeMode === "custom" && trimmed ? { passcode: trimmed } : {}),
			});
			setStatus(mergeLinkIntoStatus(next.status, next.link));
			setTempPasscode("");
		});

	const handleRevoke = (id: string) =>
		runAction(`revoke:${id}`, async () => {
			const next = await revokeRemoteAccessLink(id);
			setStatus(next.status);
			if (confirmRotateId === id) setConfirmRotateId(null);
		});

	const markRelaySaved = () => {
		setRelaySaved(true);
		if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
		savedTimerRef.current = window.setTimeout(() => {
			setRelaySaved(false);
			savedTimerRef.current = null;
		}, 1800);
	};

	const handleSaveRelay = () =>
		runAction("relay", async () => {
			const next = await updateRemoteAccessConfig({ relayUrl: relayInput.trim() });
			setStatus(next);
			setRelayInput(next.relayUrl ?? "");
			markRelaySaved();
		});

	const handleRestoreRelay = () =>
		runAction("relay", async () => {
			const next = await updateRemoteAccessConfig({ relayUrl: "" });
			setStatus(next);
			setRelayInput(next.relayUrl ?? "");
			markRelaySaved();
		});

	const renderLinkPasscode = (link: RemoteAccessTunnelLinkView) => {
		if (!link.passcode) return null;
		const copyKey = `passcode:${link.id}`;
		return (
			<div className="ra-passcode-row">
				<span className="ra-muted">{t("remoteAccessPasscodeValueLabel")}</span>
				<code className="ra-passcode-code">{link.passcode}</code>
				<button type="button" className="ra-btn" onClick={() => void copyLink(copyKey, link.passcode as string)}>
					{copiedId === copyKey ? <FiCheck /> : <FiCopy />}
					<span>{copiedId === copyKey ? t("remoteAccessCopied") : t("remoteAccessCopyPasscode")}</span>
				</button>
			</div>
		);
	};

	const renderLinkMeta = (link: RemoteAccessTunnelLinkView) => (
		<div className="ra-link-meta">
			<span className="ra-badge ra-tone-muted">
				{link.mode === "fixed" ? t("remoteAccessLinkFixed") : t("remoteAccessLinkTemporary")}
			</span>
			<span className={`ra-badge ra-tone-${remoteAccessAccessModeTone(link.accessMode)}`}>
				{t(remoteAccessAccessModeLabelKey(link.accessMode))}
			</span>
			<span className="ra-badge ra-tone-muted">
				{link.hasPasscode ? t("remoteAccessPasscodeRequired") : t("remoteAccessPasscodeNone")}
			</span>
			<span className="ra-muted">
				{t("remoteAccessSessionsCount", { active: link.activeSessions, max: link.maxConcurrent })}
			</span>
			{link.expiresAt ? (
				<span className="ra-muted">{t("remoteAccessExpiresAt", { time: formatRemoteAccessTime(link.expiresAt) })}</span>
			) : null}
		</div>
	);

	const body = forbidden ? (
		<div className="ra-forbidden" role="status">
			<FiLock className="ra-forbidden-icon" aria-hidden />
			<p>{t("remoteAccessForbidden")}</p>
		</div>
	) : loading && !status ? (
		<div className="ra-loading" role="status">
			{t("remoteAccessLoading")}
		</div>
	) : !status ? (
		<div className="ra-error" role="alert">
			{error || t("remoteAccessLoadFailed", { error: "?" })}
		</div>
	) : !status.enabled ? (
		<div className="ra-disabled">
			<p className="ra-desc">{t("remoteAccessDescription")}</p>
			{error ? (
				<div className="ra-error" role="alert">
					{error}
				</div>
			) : null}
			<button type="button" className="ra-btn ra-btn-primary" disabled={busy === "enable"} onClick={handleEnable}>
				{busy === "enable" ? t("remoteAccessEnabling") : t("remoteAccessEnable")}
			</button>
			<button
				type="button"
				className="ra-disclosure"
				aria-expanded={showAdvanced}
				onClick={() => setShowAdvanced((value) => !value)}
			>
				{showAdvanced ? <FiChevronDown /> : <FiChevronRight />}
				<span>{t("remoteAccessAdvancedOptions")}</span>
			</button>
			{showAdvanced ? (
				<div className="ra-advanced-options">
					<label className="ra-field">
						<span>{t("remoteAccessModeLabel")}</span>
						<select value={mode} onChange={(e) => setMode(e.target.value as "fixed" | "temporary")}>
							<option value="fixed">{t("remoteAccessModeFixed")}</option>
							<option value="temporary">{t("remoteAccessModeTemporary")}</option>
						</select>
					</label>
					<label className="ra-field">
						<span>{t("remoteAccessAccessModeLabel")}</span>
						<select value={accessMode} onChange={(e) => setAccessMode(e.target.value as TunnelAccessMode)}>
							<option value="full">{t("remoteAccessAccessModeFull")}</option>
							<option value="readonly">{t("remoteAccessAccessModeReadonly")}</option>
						</select>
					</label>
					{mode === "temporary" ? (
						<label className="ra-field">
							<span>{t("remoteAccessTtlLabel")}</span>
							<select value={ttlMs} onChange={(e) => setTtlMs(Number(e.target.value))}>
								{TTL_OPTIONS.map((option) => (
									<option key={option.ms} value={option.ms}>
										{t(option.key)}
									</option>
								))}
							</select>
						</label>
					) : null}
					<label className="ra-field">
						<span>{t("remoteAccessPasscodeModeLabel")}</span>
						<select value={passcodeMode} onChange={(e) => setPasscodeMode(e.target.value as TunnelPasscodeMode)}>
							<option value="random">{t("remoteAccessPasscodeModeRandom")}</option>
							<option value="custom">{t("remoteAccessPasscodeModeCustom")}</option>
							<option value="none">{t("remoteAccessPasscodeModeNone")}</option>
						</select>
					</label>
					{passcodeMode === "custom" ? (
						<label className="ra-field">
							<span>{t("remoteAccessPasscodeLabel")}</span>
							<input
								type="password"
								autoComplete="off"
								value={passcode}
								placeholder={t("remoteAccessPasscodePlaceholder")}
								onChange={(e) => setPasscode(e.target.value)}
							/>
						</label>
					) : null}
					<label className="ra-field">
						<span>{t("remoteAccessRelayLabel")}</span>
						{status.relayUrlFromEnv ? (
							<p className="ra-muted">{t("remoteAccessRelayFromEnv")}</p>
						) : (
							<input
								type="url"
								inputMode="url"
								value={relayInput}
								placeholder={t("remoteAccessRelayPlaceholder")}
								onChange={(e) => setRelayInput(e.target.value)}
							/>
						)}
					</label>
				</div>
			) : null}
		</div>
	) : (
		<div className="ra-enabled">
			<div className="ra-status-row">
				<span className={`ra-conn-dot ra-tone-${remoteAccessConnectionTone(status.connectionState)}`} aria-hidden />
				<span className="ra-conn-label">{t(remoteAccessConnectionLabelKey(status.connectionState))}</span>
				<span className={`ra-badge ra-tone-${remoteAccessRouteTone(status.route)}`}>
					{t(remoteAccessRouteLabelKey(status.route))}
				</span>
				<span className="ra-sessions">
					{t("remoteAccessActiveSessions", { count: totalRemoteAccessSessions(status) })}
				</span>
				<button
					type="button"
					className="ra-btn ra-btn-danger-ghost ra-disable-btn"
					disabled={busy === "disable"}
					onClick={handleDisable}
				>
					{t("remoteAccessDisable")}
				</button>
			</div>

			{status.lastError ? (
				<div className="ra-error" role="alert">
					{status.lastError}
				</div>
			) : null}
			{error ? (
				<div className="ra-error" role="alert">
					{error}
				</div>
			) : null}

			{restricted ? (
				<div className="ra-banner ra-banner-warn">
					<span className="ra-badge ra-tone-warn">
						{t(
							status.entitlement?.status === "expired"
								? "remoteAccessStatusExpired"
								: "remoteAccessEntitlementSuspended",
						)}
					</span>
					<span>
						{status.entitlement?.status === "expired"
							? t("remoteAccessEntitlementExpired")
							: t("remoteAccessEntitlementSuspended")}
					</span>
				</div>
			) : null}

			<section className="ra-card">
				<div className="ra-card-head">
					<h4>{t("remoteAccessPrimaryLink")}</h4>
					{primaryLink ? (
						<span className="ra-badge ra-tone-muted">{t(remoteAccessLinkStatusLabelKey(primaryLink.status))}</span>
					) : null}
				</div>
				{primaryLink ? (
					<>
						{primaryUrl ? (
							<div className="ra-url" title={primaryUrl}>
								{primaryUrl}
							</div>
						) : (
							<div className="ra-muted">{t("remoteAccessNoLinks")}</div>
						)}
						{renderLinkPasscode(primaryLink)}
						{renderLinkMeta(primaryLink)}
						{isRemoteAccessLinkPausedExpired(primaryLink) ? (
							<div className="ra-banner ra-banner-warn">
								<span className="ra-badge ra-tone-warn">{t("remoteAccessStatusPausedExpired")}</span>
								<span>{t("remoteAccessEntitlementExpired")}</span>
							</div>
						) : null}
						<div className="ra-actions">
							{primaryUrl ? (
								<button type="button" className="ra-btn" onClick={() => void copyLink(primaryLink.id, primaryUrl)}>
									{copiedId === primaryLink.id ? <FiCheck /> : <FiCopy />}
									<span>{copiedId === primaryLink.id ? t("remoteAccessCopied") : t("remoteAccessCopyLink")}</span>
								</button>
							) : null}
							{primaryUrl ? (
								<button
									type="button"
									className="ra-btn"
									aria-expanded={showQr}
									onClick={() => setShowQr((value) => !value)}
								>
									<FiGrid />
									<span>{showQr ? t("remoteAccessHideQr") : t("remoteAccessShowQr")}</span>
								</button>
							) : null}
							<button
								type="button"
								className="ra-btn"
								disabled={busy === `rotate:${primaryLink.id}`}
								onClick={() => setConfirmRotateId(primaryLink.id)}
							>
								<FiRefreshCw />
								<span>{t("remoteAccessRotate")}</span>
							</button>
						</div>
						{showQr && primaryUrl ? (
							<div className="ra-qr-card">
								{qrError ? (
									<span className="ra-error">{t("remoteAccessQrFailed")}</span>
								) : qrDataUrl ? (
									<img className="ra-qr-img" src={qrDataUrl} alt={t("remoteAccessQrAlt")} width={176} height={176} />
								) : (
									<span className="ra-muted">…</span>
								)}
							</div>
						) : null}
						{confirmRotateId === primaryLink.id ? (
							<div className="ra-confirm" role="alertdialog" aria-live="polite">
								<p>{t("remoteAccessRotateConfirm")}</p>
								<div className="ra-actions">
									<button
										type="button"
										className="ra-btn ra-btn-danger"
										disabled={busy === `rotate:${primaryLink.id}`}
										onClick={() => void handleRotate(primaryLink.id)}
									>
										{t("remoteAccessRotateConfirmButton")}
									</button>
									<button type="button" className="ra-btn" onClick={() => setConfirmRotateId(null)}>
										{t("cancel")}
									</button>
								</div>
							</div>
						) : null}
					</>
				) : (
					<div className="ra-muted">{t("remoteAccessNoLinks")}</div>
				)}
			</section>

			<section className="ra-links">
				<h4>{t("remoteAccessLinksTitle")}</h4>
				{status.links.length === 0 ? (
					<div className="ra-muted">{t("remoteAccessNoLinks")}</div>
				) : (
					<ul className="ra-link-list">
						{sortRemoteAccessLinks(status.links).map((link) => (
							<li key={link.id} className="ra-link-item">
								<div className="ra-link-head">
									<span className="ra-badge ra-tone-muted">
										{link.mode === "fixed" ? t("remoteAccessLinkFixed") : t("remoteAccessLinkTemporary")}
									</span>
									<span className="ra-badge ra-tone-muted">{t(remoteAccessLinkStatusLabelKey(link.status))}</span>
								</div>
								{link.url ? (
									<div className="ra-url" title={link.url}>
										{link.url}
									</div>
								) : null}
								{renderLinkPasscode(link)}
								{renderLinkMeta(link)}
								{link.statusReason ? <div className="ra-muted">{link.statusReason}</div> : null}
								{(() => {
									const canCopy = Boolean(link.url && link.status === "active");
									const canRevoke = canRevokeRemoteAccessLink(link);
									if (!canCopy && !canRevoke) return null;
									return (
										<div className="ra-actions">
											{canCopy ? (
												<button
													type="button"
													className="ra-btn"
													onClick={() => void copyLink(link.id, link.url as string)}
												>
													{copiedId === link.id ? <FiCheck /> : <FiCopy />}
													<span>{copiedId === link.id ? t("remoteAccessCopied") : t("remoteAccessCopyLink")}</span>
												</button>
											) : null}
											{canRevoke ? (
												<button
													type="button"
													className="ra-btn ra-btn-danger-ghost"
													disabled={busy === `revoke:${link.id}`}
													onClick={() => void handleRevoke(link.id)}
												>
													<FiTrash2 />
													<span>{t("remoteAccessRevoke")}</span>
												</button>
											) : null}
										</div>
									);
								})()}
							</li>
						))}
					</ul>
				)}

				<div className="ra-new-temp">
					<h5>{t("remoteAccessNewTemporary")}</h5>
					<div className="ra-form-row">
						<label className="ra-field">
							<span>{t("remoteAccessTtlLabel")}</span>
							<select value={tempTtlMs} onChange={(e) => setTempTtlMs(Number(e.target.value))}>
								{TTL_OPTIONS.map((option) => (
									<option key={option.ms} value={option.ms}>
										{t(option.key)}
									</option>
								))}
							</select>
						</label>
						<label className="ra-field">
							<span>{t("remoteAccessAccessModeLabel")}</span>
							<select value={tempAccessMode} onChange={(e) => setTempAccessMode(e.target.value as TunnelAccessMode)}>
								<option value="full">{t("remoteAccessAccessModeFull")}</option>
								<option value="readonly">{t("remoteAccessAccessModeReadonly")}</option>
							</select>
						</label>
						<label className="ra-field">
							<span>{t("remoteAccessPasscodeModeLabel")}</span>
							<select
								value={tempPasscodeMode}
								onChange={(e) => setTempPasscodeMode(e.target.value as TunnelPasscodeMode)}
							>
								<option value="random">{t("remoteAccessPasscodeModeRandom")}</option>
								<option value="custom">{t("remoteAccessPasscodeModeCustom")}</option>
								<option value="none">{t("remoteAccessPasscodeModeNone")}</option>
							</select>
						</label>
						{tempPasscodeMode === "custom" ? (
							<label className="ra-field">
								<span>{t("remoteAccessPasscodeLabel")}</span>
								<input
									type="password"
									autoComplete="off"
									value={tempPasscode}
									placeholder={t("remoteAccessPasscodePlaceholder")}
									onChange={(e) => setTempPasscode(e.target.value)}
								/>
							</label>
						) : null}
						<button
							type="button"
							className="ra-btn ra-btn-primary"
							disabled={busy === "create"}
							onClick={handleCreateTemporary}
						>
							{t("remoteAccessCreateTemporary")}
						</button>
					</div>
				</div>
			</section>

			<button
				type="button"
				className="ra-disclosure"
				aria-expanded={showRelaySettings}
				onClick={() => setShowRelaySettings((value) => !value)}
			>
				{showRelaySettings ? <FiChevronDown /> : <FiChevronRight />}
				<span>{t("remoteAccessAdvancedSettings")}</span>
			</button>
			{showRelaySettings ? (
				<div className="ra-advanced-settings">
					<div className="ra-kv">
						<span>{t("remoteAccessDeviceId")}</span>
						<code>{status.deviceId || "—"}</code>
					</div>
					<div className="ra-kv">
						<span>{t("remoteAccessRelayCurrent")}</span>
						<code>{status.relayUrl || "—"}</code>
					</div>
					{status.relayUrlFromEnv ? (
						<p className="ra-muted">{t("remoteAccessRelayFromEnv")}</p>
					) : (
						<>
							<div className="ra-form-row">
								<input
									type="url"
									inputMode="url"
									value={relayInput}
									placeholder={t("remoteAccessRelayPlaceholder")}
									onChange={(e) => setRelayInput(e.target.value)}
								/>
								<button type="button" className="ra-btn" disabled={busy === "relay"} onClick={handleSaveRelay}>
									{t("remoteAccessRelaySave")}
								</button>
								<button type="button" className="ra-btn" disabled={busy === "relay"} onClick={handleRestoreRelay}>
									{t("remoteAccessRelayRestoreDefault")}
								</button>
							</div>
							{relaySaved ? <span className="ra-saved">{t("remoteAccessSaved")}</span> : null}
						</>
					)}
				</div>
			) : null}
		</div>
	);

	return createPortal(
		<div
			ref={panelRef}
			className="ra-popover"
			style={{ ...style, zIndex: overlayZIndex }}
			role="dialog"
			aria-modal="false"
			aria-label={t("remoteAccess")}
			tabIndex={-1}
			data-pi-popover="remote-access"
		>
			<header className="ra-header">
				<h3 className="ra-header-title">{t("remoteAccess")}</h3>
				<button type="button" className="ra-close" aria-label={t("close")} onClick={onClose}>
					<FiX />
				</button>
			</header>
			<div className="ra-body">{body}</div>
		</div>,
		document.body,
	);
}
