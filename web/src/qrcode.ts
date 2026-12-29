/**
 * 本地二维码生成单源：使用已安装的 `qrcode` 包生成 data URL。
 * 严禁调用第三方在线二维码 API，避免访问链接泄露给外部服务。
 */
import QRCode from "qrcode";

export interface QrCodeDataUrlOptions {
	width?: number;
	margin?: number;
	errorCorrectionLevel?: "L" | "M" | "Q" | "H";
}

/** 生成 PNG 二维码 data URL（默认 176px、1 模块边距、M 级纠错）。 */
export function generateQrCodeDataUrl(text: string, options: QrCodeDataUrlOptions = {}): Promise<string> {
	return QRCode.toDataURL(text, {
		width: options.width ?? 176,
		margin: options.margin ?? 1,
		errorCorrectionLevel: options.errorCorrectionLevel ?? "M",
	});
}
