import "../styles/model-management.css";
import { memo } from "react";
import { FiX } from "react-icons/fi";
import type { ModelInfo, ProviderKeyInfo, ProviderStatus } from "../types";
import { useT } from "../i18n";
import { appSend } from "../app-globals";
import { UniversalModelPicker, matchesModelId } from "./UniversalModelPicker";
import { useOverlayZIndex } from "../overlay-stack";
import { useEscapeKey } from "../shortcut-stack";

export interface ModelPickerModalProps {
	open?: boolean;
	currentModelId?: string | null;
	models: ModelInfo[];
	modelsLoading?: boolean;
	providerKeys?: Record<string, ProviderKeyInfo[]>;
	providers?: ProviderStatus[];
	defaultModel?: string | null;
	onManageModels?: () => void;
	onSelect: (modelId: string, model?: ModelInfo) => void;
	onClose: () => void;
	title?: string;
}

export const ModelPickerModal = memo(function ModelPickerModal({
	open = true,
	currentModelId,
	models,
	modelsLoading = false,
	providerKeys = {},
	providers,
	defaultModel,
	onManageModels,
	onSelect,
	onClose,
	title,
}: ModelPickerModalProps) {
	const t = useT();
	const zIndex = useOverlayZIndex(open);
	useEscapeKey(onClose, open);

	if (!open) return null;

	return (
		<div
			className="modal-backdrop"
			style={{ zIndex, display: "flex", alignItems: "center", justifyContent: "center" }}
			onClick={(e) => {
				if (e.target === e.currentTarget) onClose();
			}}
		>
			<div
				className="modal dd-menu dd-menu-model"
				style={{
					position: "relative",
					top: "auto",
					bottom: "auto",
					left: "auto",
					right: "auto",
					transform: "none",
					width: "min(92vw, 680px)",
					maxWidth: "680px",
					// 移动端软键盘弹起时 visualViewport 缩小，弹窗高度跟随 --vv-height 收敛，避免底部被遮住
					height: "min(84dvh, 640px, calc(var(--vv-height, 100dvh) - 16px))",
					maxHeight: "min(84dvh, calc(var(--vv-height, 100dvh) - 16px))",
					boxSizing: "border-box",
					padding: 0,
					gap: 0,
					display: "flex",
					flexDirection: "column",
					overflow: "hidden",
					boxShadow: "0 24px 64px rgba(0, 0, 0, 0.55)",
					background: "var(--bg-elev2, #1b1b24)",
					borderRadius: "12px",
					border: "1px solid var(--border)",
				}}
			>
				<div
					className="dd-header dd-header-flex"
					style={{ padding: "10px 14px", borderBottom: "1px solid var(--border, #333)" }}
				>
					<span className="dd-header-title" style={{ fontWeight: 600 }}>
						{title || t("availableModels")}
					</span>
					<div className="dd-header-actions" style={{ marginLeft: "auto" }}>
						<button
							type="button"
							className="ghost dd-header-btn"
							style={{ border: 0, cursor: "pointer", fontSize: 16 }}
							onClick={onClose}
							title={t("close")}
						>
							<FiX />
						</button>
					</div>
				</div>

				<UniversalModelPicker
					models={models}
					modelsLoading={modelsLoading}
					providerKeys={providerKeys}
					providers={providers}
					defaultModel={defaultModel}
					currentModelId={currentModelId}
					active={open}
					onEnsureModels={() => {
						if (models.length === 0 && !modelsLoading) {
							appSend({ type: "list_models" });
						}
					}}
					onRefresh={() => appSend({ type: "list_models" })}
					onManageModels={onManageModels}
					onPickModel={(m) => {
						onSelect(m.id, m);
						onClose();
					}}
					isRowActive={(m) => matchesModelId(m, currentModelId)}
					autoFocusSearch
					hideTitle
					bodyStyle={{ flex: 1, minHeight: 0 }}
					scrollStyle={{ flex: "1 1 auto", minHeight: 0, minWidth: 0, maxHeight: "none", overflowY: "auto" }}
				/>
			</div>
		</div>
	);
});
