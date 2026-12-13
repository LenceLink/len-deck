/**
 * 设置预设域（ARCH-02 / Wave 4 主题 4F，Strangler 模式落地）。
 *
 * 背景：`UniversalSession` 与 `DshClientSession` 此前各写一份
 * 「空名校验 → 构建预设 → 覆盖同名 → 落盘 → 推送设置 → 双语通知」与
 * 「查预设 → sanitizePresetSettings 过滤 → saveSettings → 推送 → 通知」的实现，
 * 两边的差异只在外围（universal 从持久化设置取源、dsh 额外合并内存设置并在应用后重启 persona），
 * 核心规则完全重复。本域把核心规则收成一个与引擎无关的 Host。
 *
 * 约定：
 * - 读写全走注入的闭包（`getSettings` / `saveSettings` / `getPresets` / `savePresets`），Host 不持有 stateStore；
 * - 预设的构建与字段组裁剪复用 `server/preset-fields.ts` 的 `buildPresetFromSettings`（三引擎单源）；
 * - 应用预设时的字段过滤复用 `server/preset-share.ts` 的 `sanitizePresetSettings`（与导入/分享同一套白名单）。
 */

import { buildPresetFromSettings } from "../../preset-fields.js";
import { sanitizePresetSettings } from "../../preset-share.js";

/** 通知级别（与三套引擎 `emitNotice(level, text, textEn)` 的取值域一致）。 */
export type SettingsPresetNoticeLevel = "info" | "warning" | "error";

/**
 * 预设的最小结构：引擎侧的 `SettingsPreset` 等具体类型只要带 `name` 即可复用本 Host。
 * 刻意不用 `Record<string, unknown>` 约束——`interface` 没有隐式索引签名，会把 `SettingsPreset` 挡在门外。
 */
export interface SettingsPresetLike {
	name: string;
}

/**
 * 通知档位（对齐两套既有实现的可见行为）：
 * - `"full"`（默认，universal 语义）：保存 / 应用 / 删除都发 info 通知，未找到发 error；
 * - `"minimal"`（dsh 语义）：只发「已保存」info，未找到发 warning，应用与删除静默。
 *
 * 双语文案由本域统一给出（dsh 旧文案「预设「x」已保存」等在此归一为「已保存设置预设「x」」，
 * 语义与语言不变，只为避免两套引擎各维护一份文案）。
 */
export type SettingsPresetNoticeProfile = "full" | "minimal";

/** 预设 Host 的依赖注入面。 */
export interface SettingsPresetHostDeps<P extends SettingsPresetLike = SettingsPresetLike> {
	/** 构建预设时的设置来源（universal 取持久化设置；dsh 取「持久化 + 内存」合并结果）。 */
	getSettings: () => object;
	/** 应用预设：把 sanitize 后的字段补丁落盘。 */
	saveSettings: (patch: Record<string, unknown>) => void;
	/** 当前全部预设（每次调用应返回可安全修改的新数组）。 */
	getPresets: () => P[];
	/** 覆盖写回全部预设。 */
	savePresets: (presets: P[]) => void;
	/** 把最新设置推给前端。 */
	pushSettings: () => void;
	/** 双语通知。 */
	emitNotice: (level: SettingsPresetNoticeLevel, text: string, textEn?: string) => void;
	/** 落盘之后、推送之前的钩子（dsh 用它同步内存设置并重启 persona）。 */
	onApplied?: (patch: Record<string, unknown>) => void | Promise<void>;
	/** 推送之后的钩子（dsh 用它 flushSnapshot）。 */
	afterPush?: () => void;
	/** 通知档位，缺省 `"full"`。 */
	notices?: SettingsPresetNoticeProfile;
}

/** 预设 Host：与引擎无关的保存 / 应用 / 删除三件套。 */
export class SettingsPresetHost<P extends SettingsPresetLike = SettingsPresetLike> {
	private readonly deps: SettingsPresetHostDeps<P>;
	private readonly notices: SettingsPresetNoticeProfile;

	constructor(deps: SettingsPresetHostDeps<P>) {
		this.deps = deps;
		this.notices = deps.notices ?? "full";
	}

	/**
	 * 保存预设：空名报错；同名覆盖（不新增重复条目）；`groups` 非空时按字段组裁剪。
	 * 覆盖保持原有位置（universal 旧实现会把覆盖项挪到末尾，这里与 pi / dsh 对齐为原地覆盖）。
	 */
	async savePreset(name: string, groups?: readonly string[]): Promise<void> {
		const n = name.trim();
		if (!n) {
			this.deps.emitNotice("error", "预设名称不能为空", "Preset name cannot be empty");
			return;
		}
		const preset = buildPresetFromSettings<P>(n, this.deps.getSettings(), groups);
		const presets = this.deps.getPresets();
		const existing = presets.findIndex((p) => p.name === n);
		if (existing >= 0) presets[existing] = preset;
		else presets.push(preset);
		this.deps.savePresets(presets);
		this.push();
		this.deps.emitNotice("info", `已保存设置预设「${n}」`, `Settings preset "${n}" saved`);
	}

	/**
	 * 应用预设：未找到按档位报错/告警；找到后只落 sanitize 白名单内的字段，
	 * 再走 `onApplied`（引擎侧同步内存/重启运行时）→ 推送 → `afterPush`。
	 */
	async applyPreset(name: string): Promise<void> {
		const found = this.deps.getPresets().find((p) => p.name === name);
		if (!found) {
			this.deps.emitNotice(
				this.notices === "minimal" ? "warning" : "error",
				`未找到名为「${name}」的设置预设`,
				`Settings preset "${name}" not found`,
			);
			return;
		}
		const { settings } = sanitizePresetSettings(found);
		this.deps.saveSettings(settings);
		await this.deps.onApplied?.(settings);
		this.push();
		if (this.notices !== "minimal") {
			this.deps.emitNotice("info", `已应用设置预设「${name}」`, `Settings preset "${name}" applied`);
		}
	}

	/** 删除预设：按名过滤后覆盖写回；`"full"` 档位发删除通知。 */
	async deletePreset(name: string): Promise<void> {
		this.deps.savePresets(this.deps.getPresets().filter((p) => p.name !== name));
		this.push();
		if (this.notices !== "minimal") {
			this.deps.emitNotice("info", `已删除设置预设「${name}」`, `Settings preset "${name}" deleted`);
		}
	}

	/** 推送设置并触发推送后钩子（两件事在所有分支上顺序固定）。 */
	private push(): void {
		this.deps.pushSettings();
		this.deps.afterPush?.();
	}
}
