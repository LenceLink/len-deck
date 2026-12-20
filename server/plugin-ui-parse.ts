import type { UiAlign, UiArrangeOp, UiContribution, UiPluginUi } from "./protocol.js";
import { UI_SLOTS } from "./plugin-ui-slots.js";
import { normalizeIconSvg } from "./icon-svg.js";
import { ID_RE } from "./plugin-runtime-types.js";

export { UI_SLOTS };

export const UI_SLOT_ALIASES: Readonly<Record<string, string>> = {
	topbar: "topbar.primary",
	"topbar.more": "topbar.overflow",
	composer: "composer.actions",
	message: "message.actions",
	rightpanel: "rightpanel.tabs",
	bottomdock: "bottomdock.tabs",
	bottompanel: "bottomdock.tabs",
	settings: "settings.pages",
	modal: "modal.dialog",
	sidebar: "sidebar.left",
	"sidebar.left": "sidebar.left",
	"sidebar.right": "sidebar.right",
	leftbar: "sidebar.left",
	rightbar: "sidebar.right",
	"tool.footer": "tool.card.footer",
	statusbar: "bottombar",
	statusBar: "bottombar",
	"status.bar": "bottombar",
	bottom: "bottombar",
	footer: "bottombar",
};

export const UI_STRUCTURAL_KEYS: ReadonlySet<string> = new Set(["items", "arrange", "views", "commands", "menus"]);

export const UI_KINDS: ReadonlySet<string> = new Set([
	"view",
	"action",
	"badge",
	"menu",
	"page",
	"organizer",
	"divider",
	"toggle",
	"input",
	"progress",
	"select",
]);
const UI_ALIGNS: ReadonlySet<string> = new Set(["start", "center", "end"]);

export function parseUiAlign(raw: unknown): UiAlign | undefined {
	return typeof raw === "string" && UI_ALIGNS.has(raw) ? (raw as UiAlign) : undefined;
}

function trimStr(v: unknown, max = 60): string | undefined {
	return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;
}

function wasTruncated(v: unknown, max: number): boolean {
	return typeof v === "string" && v.trim().length > max;
}

export function parseUiItem(raw: unknown, slot: string, diagnostics?: string[]): UiContribution | null {
	const diag = (m: string): void => {
		diagnostics?.push(m);
	};
	if (!raw || typeof raw !== "object") {
		diag(`ui item in slot "${slot}": not an object, dropped`);
		return null;
	}
	const o = raw as Record<string, unknown>;
	const rawIdHint = typeof o.id === "string" && o.id.trim() ? o.id.trim().slice(0, 32) : "?";
	const id = trimStr(o.id, 64);
	if (!id || !ID_RE.test(id)) {
		diag(`ui item in slot "${slot}": invalid id "${rawIdHint}", dropped`);
		return null;
	}
	if (wasTruncated(o.id, 64)) diag(`ui item "${id}": id truncated to 64 chars`);
	const label = trimStr(o.label, 60);
	if (!label) {
		diag(`ui item "${id}": missing label, dropped`);
		return null;
	}
	if (wasTruncated(o.label, 60)) diag(`ui item "${id}": label truncated to 60 chars`);
	const kindRaw = trimStr(o.kind, 16);
	let kind: UiContribution["kind"] = kindRaw && UI_KINDS.has(kindRaw) ? (kindRaw as UiContribution["kind"]) : undefined;

	let actionStr: string | undefined;
	let viewFromAction: string | undefined;
	if (typeof o.action === "string") {
		actionStr = trimStr(o.action, 64);
	} else if (o.action && typeof o.action === "object" && !Array.isArray(o.action)) {
		const actObj = o.action as Record<string, unknown>;
		if (actObj.type === "view") {
			if (!kindRaw && !kind) kind = "view";
			if (typeof actObj.viewId === "string" && actObj.viewId.trim()) {
				const vid = actObj.viewId.trim();
				viewFromAction = vid.startsWith("plugin:") ? vid : `plugin:${vid}`;
			}
		}
	}

	if (kindRaw && !kind) diag(`ui item "${id}": unknown kind "${kindRaw}", fallback to default`);
	if (!kind) kind = slot === "settings.pages" ? "page" : "action";
	const children: UiContribution[] = [];
	if (Array.isArray(o.children)) {
		if (o.children.length > 16) diag(`ui item "${id}": children capped at 16 (${o.children.length - 16} dropped)`);
		const sliced = o.children.slice(0, 16);
		for (let i = 0; i < sliced.length; i++) {
			const before = diagnostics?.length ?? 0;
			const child = parseUiItem(sliced[i], slot, diagnostics);
			if (child) {
				if (child.children?.length)
					diag(`ui item "${id}": child "${child.id}" nested children cleared (only one level kept)`);
				children.push({ ...child, children: undefined });
			} else if ((diagnostics?.length ?? 0) === before) {
				diag(`ui item "${id}": child #${i} dropped`);
			}
		}
	} else if (o.children !== undefined) {
		diag(`ui item "${id}": children is not an array, ignored`);
	}
	let when: string[] | undefined;
	if (o.when !== undefined) {
		if (!Array.isArray(o.when)) {
			diag(`ui item "${id}": when is not an array, ignored`);
		} else {
			const valid = o.when.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
			if (valid.length < o.when.length)
				diag(`ui item "${id}": when dropped ${o.when.length - valid.length} invalid entries`);
			if (valid.length > 8) diag(`ui item "${id}": when capped at 8 (${valid.length - 8} dropped)`);
			const capped = valid.slice(0, 8);
			if (capped.length) when = capped;
		}
	}
	const num = Number(o.order);
	if (o.order !== undefined && !Number.isFinite(num)) diag(`ui item "${id}": invalid order, ignored`);
	const align = parseUiAlign(o.align);
	if (o.align !== undefined && !align) diag(`ui item "${id}": unknown align, default used`);
	let options: UiContribution["options"] | undefined;
	if ((kind === "select" || !kindRaw) && Array.isArray(o.options)) {
		if (o.options.length > 32) diag(`ui item "${id}": options capped at 32 (${o.options.length - 32} dropped)`);
		const list: NonNullable<UiContribution["options"]> = [];
		let droppedOpts = 0;
		for (const r of o.options.slice(0, 32)) {
			if (!r || typeof r !== "object") {
				droppedOpts++;
				continue;
			}
			const ro = r as Record<string, unknown>;
			const value = typeof ro.value === "string" ? ro.value.slice(0, 64) : "";
			if (!value || list.some((x) => x.value === value)) {
				droppedOpts++;
				continue;
			}
			list.push({
				value,
				...(trimStr(ro.label, 60) ? { label: trimStr(ro.label, 60) } : {}),
				...(trimStr(ro.labelEn, 60) ? { labelEn: trimStr(ro.labelEn, 60) } : {}),
			});
		}
		if (droppedOpts) diag(`ui item "${id}": options dropped ${droppedOpts} invalid/duplicate entries`);
		if (list.length) {
			if (!kindRaw) diag(`ui item "${id}": kind inferred as select from options`);
			options = list;
			kind = "select";
		} else if (o.options.length) {
			diag(`ui item "${id}": options all invalid, ignored`);
		}
	}
	const hintRaw = o.hint ?? o.title;
	const view = trimStr(o.view, 64) ?? viewFromAction;
	if (wasTruncated(o.labelEn, 60)) diag(`ui item "${id}": labelEn truncated to 60 chars`);
	if (wasTruncated(o.icon, 16)) diag(`ui item "${id}": icon truncated to 16 chars`);
	if (wasTruncated(hintRaw, 200)) diag(`ui item "${id}": hint truncated to 200 chars`);
	if (wasTruncated(o.hintEn, 200)) diag(`ui item "${id}": hintEn truncated to 200 chars`);
	if (wasTruncated(o.group, 40)) diag(`ui item "${id}": group truncated to 40 chars`);
	if (wasTruncated(actionStr, 64)) diag(`ui item "${id}": action truncated to 64 chars`);
	if (wasTruncated(view, 64)) diag(`ui item "${id}": view truncated to 64 chars`);
	if (wasTruncated(o.badge, 24)) diag(`ui item "${id}": badge truncated to 24 chars`);
	if (typeof o.value === "string" && o.value.length > 500) diag(`ui item "${id}": value truncated to 500 chars`);
	if (typeof o.progress === "number" && Number.isFinite(o.progress) && (o.progress < 0 || o.progress > 100))
		diag(`ui item "${id}": progress out of range, clamped to 0-100`);
	return {
		id,
		slot: slot as UiContribution["slot"],
		label,
		...(align ? { align } : {}),
		...(trimStr(o.labelEn, 60) ? { labelEn: trimStr(o.labelEn, 60) } : {}),
		...(trimStr(o.icon, 16) ? { icon: trimStr(o.icon, 16) } : {}),
		...(normalizeIconSvg((o as { iconSvg?: unknown }).iconSvg)
			? { iconSvg: normalizeIconSvg((o as { iconSvg?: unknown }).iconSvg) }
			: {}),
		...(trimStr(hintRaw, 200) ? { hint: trimStr(hintRaw, 200) } : {}),
		...(trimStr(o.hintEn, 200) ? { hintEn: trimStr(o.hintEn, 200) } : {}),
		kind,
		...(children.length ? { children } : {}),
		...(Number.isFinite(num) ? { order: num } : {}),
		...(trimStr(o.group, 40) ? { group: trimStr(o.group, 40) } : {}),
		...(o.hidden === true ? { hidden: true } : {}),
		...(actionStr ? { action: actionStr } : {}),
		...(view ? { view } : {}),
		...(when?.length ? { when } : {}),
		...(trimStr(o.badge, 24) ? { badge: trimStr(o.badge, 24) } : {}),
		...(typeof o.checked === "boolean" ? { checked: o.checked } : {}),
		...(typeof o.value === "string" ? { value: o.value.slice(0, 500) } : {}),
		...(typeof o.progress === "number" && Number.isFinite(o.progress)
			? { progress: Math.max(0, Math.min(100, o.progress)) }
			: {}),
		...(options ? { options } : {}),
	};
}

export function parseUiContributions(raw: unknown, diagnostics?: string[]): UiPluginUi | undefined {
	const diag = (m: string): void => {
		diagnostics?.push(m);
	};
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "object" || Array.isArray(raw)) {
		diag("ui: expected object, ignored");
		return undefined;
	}
	const o = raw as Record<string, unknown>;
	const items: UiContribution[] = [];
	let capNoted = false;
	const noteCap = (): void => {
		if (!capNoted) {
			capNoted = true;
			diag("ui: total items capped at 32, remaining dropped");
		}
	};
	const push = (it: UiContribution | null) => {
		if (!it) return;
		if (items.length < 32) items.push(it);
		else noteCap();
	};
	if (o.items !== undefined && !Array.isArray(o.items)) diag('ui: "items" is not an array, ignored');
	if (Array.isArray(o.items)) {
		if (o.items.length > 32) diag(`ui: flat items capped at 32 (${o.items.length - 32} dropped)`);
		for (let i = 0; i < o.items.slice(0, 32).length; i++) {
			const it = o.items[i];
			const slotRaw = trimStr((it as Record<string, unknown>)?.slot, 32) ?? "";
			const slot = slotRaw ? (UI_SLOT_ALIASES[slotRaw] ?? slotRaw) : "";
			if (!slot || !UI_SLOTS.has(slot)) {
				diag(`ui: flat items[#${i}] unknown slot "${slotRaw || "(missing)"}", dropped`);
				continue;
			}
			const before = diagnostics?.length ?? 0;
			const parsed = parseUiItem(it, slot, diagnostics);
			if (!parsed && (diagnostics?.length ?? 0) === before) diag(`ui: flat items[#${i}] in slot "${slot}" dropped`);
			push(parsed);
		}
	}
	for (const [rawKey, val] of Object.entries(o)) {
		if (UI_STRUCTURAL_KEYS.has(rawKey)) continue;
		const key = UI_SLOT_ALIASES[rawKey] ?? rawKey;
		if (!UI_SLOTS.has(key)) {
			const n = Array.isArray(val) ? val.length : 1;
			diag(`ui: unknown slot group "${rawKey}", dropped (${n} items)`);
			continue;
		}
		if (!Array.isArray(val)) {
			diag(`ui: slot "${key}" value is not an array, dropped`);
			continue;
		}
		if (val.length > 32) diag(`ui: slot "${key}" capped at 32 (${val.length - 32} dropped)`);
		for (let i = 0; i < val.slice(0, 32).length; i++) {
			const before = diagnostics?.length ?? 0;
			const parsed = parseUiItem(val[i], key, diagnostics);
			if (!parsed && (diagnostics?.length ?? 0) === before) diag(`ui: slot "${key}"[#${i}] dropped`);
			push(parsed);
		}
	}
	const arrange = o.arrange === undefined ? [] : parseUiArrange(o.arrange, diagnostics);
	if (!items.length && !arrange.length) {
		diag("ui: no valid items/arrange, ignored");
		return undefined;
	}
	return { items, arrange };
}

export function parseUiArrange(raw: unknown, diagnostics?: string[]): UiArrangeOp[] {
	const diag = (m: string): void => {
		diagnostics?.push(m);
	};
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		diag("ui arrange: expected array, ignored");
		return [];
	}
	if (raw.length > 64) diag(`ui arrange: capped at 64 (${raw.length - 64} dropped)`);
	const out: UiArrangeOp[] = [];
	const sliced = raw.slice(0, 64);
	for (let i = 0; i < sliced.length; i++) {
		const it = sliced[i];
		if (!it || typeof it !== "object") {
			diag(`ui arrange[#${i}]: not an object, dropped`);
			continue;
		}
		const o = it as Record<string, unknown>;
		const id = trimStr(o.id, 96);
		if (!id || !/^[A-Za-z0-9_-]+:[A-Za-z0-9_.:-]+$/.test(id)) {
			const hint = typeof o.id === "string" && o.id.trim() ? o.id.trim().slice(0, 32) : "?";
			diag(`ui arrange[#${i}]: invalid id "${hint}", dropped`);
			continue;
		}
		if (typeof o.id === "string" && o.id.trim().length > 96) diag(`ui arrange "${id}": id truncated to 96 chars`);
		const slotRaw = trimStr(o.slot, 32);
		if (o.slot !== undefined && (!slotRaw || !UI_SLOTS.has(slotRaw)))
			diag(`ui arrange "${id}": unknown slot "${String(o.slot).slice(0, 32)}", slot ignored`);
		const num = Number(o.order);
		if (o.order !== undefined && !Number.isFinite(num)) diag(`ui arrange "${id}": invalid order, ignored`);
		const align = parseUiAlign(o.align);
		if (o.align !== undefined && !align) diag(`ui arrange "${id}": unknown align, ignored`);
		if (typeof o.group === "string" && o.group.trim().length > 40)
			diag(`ui arrange "${id}": group truncated to 40 chars`);
		if (typeof o.label === "string" && o.label.trim().length > 60)
			diag(`ui arrange "${id}": label truncated to 60 chars`);
		if (typeof o.hint === "string" && o.hint.trim().length > 200)
			diag(`ui arrange "${id}": hint truncated to 200 chars`);
		if (typeof o.icon === "string" && o.icon.trim().length > 16) diag(`ui arrange "${id}": icon truncated to 16 chars`);
		out.push({
			id,
			...(slotRaw && UI_SLOTS.has(slotRaw) ? { slot: slotRaw as UiArrangeOp["slot"] } : {}),
			...(o.hide === true ? { hide: true } : {}),
			...(o.hide === false ? { hide: false } : {}),
			...(trimStr(o.group, 40) ? { group: trimStr(o.group, 40) } : {}),
			...(Number.isFinite(num) ? { order: num } : {}),
			...(align ? { align } : {}),
			...(trimStr(o.label, 60) ? { label: trimStr(o.label, 60) } : {}),
			...(trimStr(o.hint, 200) ? { hint: trimStr(o.hint, 200) } : {}),
			...(trimStr(o.icon, 16) ? { icon: trimStr(o.icon, 16) } : {}),
			...(normalizeIconSvg((o as { iconSvg?: unknown }).iconSvg)
				? { iconSvg: normalizeIconSvg((o as { iconSvg?: unknown }).iconSvg) }
				: {}),
		});
	}
	return out;
}

export interface UiRuntimeUi {
	items: Map<string, UiContribution>;
	removed: Set<string>;
	arrange: UiArrangeOp[];
}

export function mergeUiPluginUi(base: UiPluginUi | undefined, rt: UiRuntimeUi | undefined): UiPluginUi | undefined {
	const items = new Map<string, UiContribution>();
	for (const it of base?.items ?? []) items.set(it.id, it);
	for (const it of rt?.items.values() ?? []) items.set(it.id, it);
	for (const id of rt?.removed ?? []) items.delete(id);
	const arrange = [...(base?.arrange ?? []), ...(rt?.arrange ?? [])];
	if (!items.size && !arrange.length) return undefined;
	return { items: [...items.values()], arrange };
}
