import { useEffect, useState } from "react";
import { FiDownload, FiGlobe, FiRefreshCw, FiTrash2 } from "react-icons/fi";
import { unregisterLocale, useI18n, useT, type LocalePackStatus } from "../i18n";
import { apiFetch } from "../api-client";
import { Modal } from "./Modal";

export function LocaleModal({ onClose }: { onClose: () => void }) {
	const t = useT();
	const { locale, setLocale, reloadPacks } = useI18n();
	const [packs, setPacks] = useState<LocalePackStatus[] | null>(null);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState("");

	async function load() {
		try {
			const res = await apiFetch("/api/locales");
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = (await res.json()) as { packs: LocalePackStatus[] };
			setPacks(data.packs ?? []);
			setError("");
		} catch (e) {
			setError(t("localeListFailed", { error: e instanceof Error ? e.message : String(e) }));
		}
	}

	useEffect(() => {
		void load();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	async function install(code: string) {
		setBusy(code);
		setError("");
		try {
			const res = await apiFetch(`/api/locales/${code}/install`, { method: "POST" });
			if (!res.ok) {
				let msg = `HTTP ${res.status}`;
				try {
					msg = ((await res.json()) as { error?: string }).error ?? msg;
				} catch {}
				throw new Error(msg);
			}
			await reloadPacks();
			await load();
		} catch (e) {
			setError(t("localeInstallFailed", { error: e instanceof Error ? e.message : String(e) }));
		} finally {
			setBusy("");
		}
	}

	async function remove(code: string) {
		setBusy(code);
		setError("");
		try {
			const res = await apiFetch(`/api/locales/${code}`, { method: "DELETE" });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			unregisterLocale(code);
			if (locale === code) setLocale("zh");
			await reloadPacks();
			await load();
		} catch (e) {
			setError(t("localeInstallFailed", { error: e instanceof Error ? e.message : String(e) }));
		} finally {
			setBusy("");
		}
	}

	return (
		<Modal className="locale-modal" onClose={onClose} title={t("localePacks")} icon={<FiGlobe />}>
			<div className="locale-modal-body">
				{error && <div className="locale-modal-status is-error">{error}</div>}

				{packs === null && !error ? (
					<div className="locale-modal-status">{t("loading")}</div>
				) : (
					<ul className="locale-modal-list">
						{(packs ?? []).map((p) => {
							const working = busy === p.code;
							return (
								<li key={p.code} className="locale-modal-item">
									<div className="locale-modal-info">
										<div className="locale-modal-line1">
											<span className="locale-modal-name">{p.nativeName}</span>
											{p.installed && p.version && <span className="locale-modal-version">v{p.version}</span>}
										</div>
										<div className="locale-modal-line2">
											<span className="locale-modal-code">{p.code}</span>
											{p.installed ? (
												<span>
													{t("localeInstalled")} · {t("localeRemoveHint")}
												</span>
											) : (
												<span>{t("localeGetMore")}</span>
											)}
										</div>
									</div>
									{p.installed ? (
										<button
											type="button"
											className="btn locale-modal-action is-danger"
											disabled={working}
											title={t("localeRemove")}
											onClick={() => void remove(p.code)}
										>
											<FiTrash2 />
											<span>{working ? t("localeRemoving") : t("localeRemove")}</span>
										</button>
									) : (
										<button
											type="button"
											className="btn locale-modal-action"
											disabled={working}
											title={t("localeInstall")}
											onClick={() => void install(p.code)}
										>
											<FiDownload />
											<span>{working ? t("localeDownloading") : t("localeInstall")}</span>
										</button>
									)}
								</li>
							);
						})}
					</ul>
				)}
			</div>

			<div className="locale-modal-foot">
				<button
					type="button"
					className="btn locale-modal-action"
					title={t("bgTaskRefresh")}
					onClick={() => void load()}
				>
					<FiRefreshCw />
					<span>{t("bgTaskRefresh")}</span>
				</button>
			</div>
		</Modal>
	);
}
