import type { UiProviderConfig } from "../types";
import { appSend } from "../app-globals";
import { useT } from "../i18n";

interface ProviderEnabledSwitchProps {
	providerId: string;
	enabled: boolean;
	providers: UiProviderConfig[];
	onChange: (nextEnabled: boolean) => void;
}

/**
 * 自定义服务商启用/关闭开关：
 * - 已保存的服务商立即下发 `set_model_provider_enabled`（保留配置，仅从模型选择列表中屏蔽）
 * - 新建未保存草稿仅切换本地状态，随「保存」一并落盘
 */
export function ProviderEnabledSwitch({
	providerId,
	enabled,
	providers,
	onChange,
}: ProviderEnabledSwitchProps) {
	const t = useT();
	return (
		<div className="studio-provider-switch">
			<button
				type="button"
				role="switch"
				aria-checked={enabled}
				aria-label={t("toggleProviderTooltip")}
				title={enabled ? t("providerEnabledLabel") : t("providerDisabledLabel")}
				className={`set-switch${enabled ? " on" : ""}`}
				onClick={() => {
					const nextEnabled = !enabled;
					onChange(nextEnabled);
					const saved = providerId.trim();
					if (saved && providers.some((p) => p.providerId === saved)) {
						appSend({ type: "set_model_provider_enabled", providerId: saved, enabled: nextEnabled });
					}
				}}
			>
				<span className="set-switch-knob" />
			</button>
			<span className={`studio-provider-switch-label ${enabled ? "on" : "off"}`}>
				{enabled ? t("providerEnabledLabel") : t("providerDisabledLabel")}
			</span>
		</div>
	);
}
