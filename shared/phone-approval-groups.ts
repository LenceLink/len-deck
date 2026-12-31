/**
 * 手机操控 / 手机文件工具的审批分档常量与正则（前后端共用单源）。
 * 仅允许放纯常量/纯函数：前端静态首屏可直接打包，服务端工具与内置审批规则重导出保持既有入口不变。
 */

/** 操控档按风险拆档（#902）：每档一条内置审批规则，用户可独立开关、同意时可选「记住本类」。
 *  读屏档（PHONE_READ_OPS）不拦截，直接执行。 */
export const PHONE_APPROVAL_GROUPS = [
	{
		id: "phone.gesture",
		ops: ["tap", "long_press", "swipe"],
		label: "手机操控：点击 / 长按 / 滑动",
		labelEn: "Phone control: tap / long-press / swipe",
		reason: "模型要在你的手机屏幕上点击或滑动",
		reasonEn: "The model wants to tap or swipe on your phone screen",
	},
	{
		id: "phone.input",
		ops: ["input"],
		label: "手机操控：输入文本",
		labelEn: "Phone control: type text",
		reason: "模型要向手机当前输入框打字（聊天、短信、搜索框等）",
		reasonEn: "The model wants to type into the focused input on your phone (chat, SMS, search field)",
	},
	{
		id: "phone.key",
		ops: ["key"],
		label: "手机操控：系统按键",
		labelEn: "Phone control: system keys",
		reason: "模型要按返回 / 主页 / 最近任务等系统按键",
		reasonEn: "The model wants to press system keys (back / home / recents)",
	},
	{
		id: "phone.launch",
		ops: ["launch"],
		label: "手机操控：启动应用",
		labelEn: "Phone control: launch app",
		reason: "模型要启动手机上的某个应用",
		reasonEn: "The model wants to launch an app on your phone",
	},
] as const;

/** 审批规则的 `params` 正则（规则按 `JSON.stringify(params)` 匹配，见 `server/approval-rules.ts`）。
 *  工具会对 `op` 做 `trim()`，因此正则也容得下引号内外的空白，不留 `" launch"` 绕过口子。 */
export function phoneOpRulePattern(ops: readonly string[]): string {
	const escaped = ops.map((op) => op.replace(/[.*+?^${}()|[\]\\]/g, (m) => `\\${m}`));
	return `"op"\\s*:\\s*"\\s*(?:${escaped.join("|")})\\s*"`;
}

/** 修改档按风险拆档；读档不拦截，直接执行。 */
export const PHONE_FILES_APPROVAL_GROUPS = [
	{
		id: "phone-files.write",
		ops: ["write", "mkdir"],
		label: "手机文件：写入 / 新建目录",
		labelEn: "Phone files: write / create folder",
		reason: "模型要修改手机授权目录里的文件或新建目录",
		reasonEn: "The model wants to write files or create folders in an authorized phone folder",
	},
	{
		id: "phone-files.delete",
		ops: ["delete"],
		label: "手机文件：删除",
		labelEn: "Phone files: delete",
		reason: "模型要删除手机授权目录里的文件或目录",
		reasonEn: "The model wants to delete a file or folder in an authorized phone folder",
	},
	{
		id: "phone-files.rename",
		ops: ["rename"],
		label: "手机文件：重命名",
		labelEn: "Phone files: rename",
		reason: "模型要重命名手机授权目录里的文件或目录",
		reasonEn: "The model wants to rename a file or folder in an authorized phone folder",
	},
] as const;

/** 审批规则的 `params` 正则（规则按 `JSON.stringify(params)` 匹配，见 `server/approval-rules.ts`）。 */
export function phoneFilesOpRulePattern(ops: readonly string[]): string {
	const escaped = ops.map((op) => op.replace(/[.*+?^${}()|[\]\\]/g, (m) => `\\${m}`));
	return `"op"\\s*:\\s*"\\s*(?:${escaped.join("|")})\\s*"`;
}
