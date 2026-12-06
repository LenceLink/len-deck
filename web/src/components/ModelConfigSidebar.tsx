import { FiPlus } from "react-icons/fi";
import { useT } from "../i18n";
import type { ProviderKeyInfo, ProviderStatus, UiProviderConfig } from "../types";

interface ModelConfigSidebarProps {
	providers: UiProviderConfig[];
	providerStatus: ProviderStatus[];
	providerKeys: Record<string, ProviderKeyInfo[]>;
	activeNav: { type: "builtin" | "custom"; id: string };
	onAddCustom: () => void;
	onSelectCustom: (provider: UiProviderConfig) => void;
	onSelectBuiltin: (id: string) => void;
}

export function ModelConfigSidebar({
	providers,
	providerStatus,
	providerKeys,
	activeNav,
	onAddCustom,
	onSelectCustom,
	onSelectBuiltin,
}: ModelConfigSidebarProps) {
	const t = useT();

	return (
		<div className="model-studio-sidebar">
			<div style={{ padding: "12px 10px 6px" }}>
				<button
					type="button"
					className="btn primary sm"
					style={{ width: "100%", justifyContent: "center" }}
					onClick={onAddCustom}
				>
					<FiPlus /> {t("addCustomProvider")}
				</button>
			</div>

			<div className="studio-sidebar-section">
				<span className="studio-sidebar-title">{t("customProvidersCount", { n: providers.length })}</span>
				{providers.length === 0 && (
					<div style={{ fontSize: 11.5, color: "var(--text-faint)", padding: "6px 8px" }}>{t("noCustomProviders")}</div>
				)}
				{providers.map((p) => {
					const active = activeNav.type === "custom" && activeNav.id === p.providerId;
					const isEnabled = p.enabled !== false;
					return (
						<div
							key={p.providerId}
							className={`studio-nav-item ${active ? "active" : ""} ${!isEnabled ? "is-disabled" : ""}`}
							onClick={() => onSelectCustom(p)}
						>
							<span className="studio-nav-label">
								<span className={`studio-nav-dot ${isEnabled ? "configured" : "disabled"}`} />
								<span>{p.name || p.providerId}</span>
							</span>
							<span style={{ fontSize: 10.5, color: "var(--text-faint)", fontFamily: "var(--mono)" }}>
								{p.models.length}m
							</span>
						</div>
					);
				})}
			</div>

			<div className="studio-sidebar-section">
				<span className="studio-sidebar-title">{t("builtinProvidersCount", { n: providerStatus.length })}</span>
				{providerStatus.map((p) => {
					const active = activeNav.type === "builtin" && activeNav.id === p.id;
					const pkeys = providerKeys[p.id] ?? [];
					return (
						<div
							key={p.id}
							className={`studio-nav-item ${active ? "active" : ""}`}
							onClick={() => onSelectBuiltin(p.id)}
						>
							<span className="studio-nav-label">
								<span className={`studio-nav-dot ${p.configured ? "configured" : ""}`} />
								<span>{p.name}</span>
							</span>
							{pkeys.length > 0 && (
								<span style={{ fontSize: 10.5, color: "var(--text-faint)", fontFamily: "var(--mono)" }}>
									{pkeys.length}k
								</span>
							)}
						</div>
					);
				})}
			</div>
		</div>
	);
}
