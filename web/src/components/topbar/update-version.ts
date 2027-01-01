/**
 * 顶栏「更新」入口（按钮、托管徽标、下拉详情面板）的当前版本号解析单源。
 * 统一在联网检查尚未返回前即回退到服务端握手下发的 `appVersion`，避免多处渲染路径各写一套兜底而泄漏 `v…`。
 */
export function resolveUpdateDisplayVersion(opts: {
	inDesktopShell?: boolean;
	managed?: boolean;
	desktopCurrentVersion?: string | null;
	updateCurrent?: string | null;
	appVersion?: string | null;
}): string | undefined {
	if (opts.managed) {
		return opts.appVersion || opts.updateCurrent || undefined;
	}
	if (opts.inDesktopShell) {
		return opts.desktopCurrentVersion || opts.updateCurrent || opts.appVersion || undefined;
	}
	return opts.updateCurrent || opts.appVersion || undefined;
}
