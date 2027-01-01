import type { DeviceAccess } from "./hub";

const PENDING_ACCESS_KEY = "pi-mobile:pending-access";
/** 切设备 reload 后允许复用上一次 /access 凭据的最大窗口（毫秒） */
export const PENDING_ACCESS_TTL_MS = 60_000;

interface StoredPendingAccess {
	hubUrl: string;
	deviceId: string;
	access: DeviceAccess;
	savedAt: number;
}

/** 暂存切设备前刚签发的 /access 凭据，供 reload 后单次消费，省去重复网络往返 */
export function savePendingAccess(
	hubUrl: string,
	deviceId: string,
	access: DeviceAccess,
	now = Date.now(),
	storage: Pick<Storage, "setItem"> | null = typeof sessionStorage !== "undefined" ? sessionStorage : null,
): void {
	if (!storage) return;
	try {
		const payload: StoredPendingAccess = { hubUrl, deviceId, access, savedAt: now };
		storage.setItem(PENDING_ACCESS_KEY, JSON.stringify(payload));
	} catch {}
}

/** 消费与当前 Hub 和设备匹配且未过期的 /access 凭据；无论是否命中均立即删除防残留 */
export function consumePendingAccess(
	hubUrl: string,
	deviceId: string,
	now = Date.now(),
	storage: Pick<Storage, "getItem" | "removeItem"> | null = typeof sessionStorage !== "undefined"
		? sessionStorage
		: null,
): DeviceAccess | null {
	if (!storage) return null;
	let raw: string | null = null;
	try {
		raw = storage.getItem(PENDING_ACCESS_KEY);
		storage.removeItem(PENDING_ACCESS_KEY);
	} catch {
		return null;
	}
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as Partial<StoredPendingAccess>;
		if (
			parsed.hubUrl !== hubUrl ||
			parsed.deviceId !== deviceId ||
			typeof parsed.savedAt !== "number" ||
			!Number.isFinite(parsed.savedAt) ||
			now - parsed.savedAt > PENDING_ACCESS_TTL_MS ||
			now < parsed.savedAt - 5_000 ||
			!parsed.access ||
			typeof parsed.access.serverUrl !== "string" ||
			typeof parsed.access.token !== "string"
		) {
			return null;
		}
		// 若凭据本身已过期或临近过期（不足 60s），放弃复用重新向 Hub 签发
		if (
			typeof parsed.access.expiresAt === "number" &&
			Number.isFinite(parsed.access.expiresAt) &&
			parsed.access.expiresAt <= now + 60_000
		) {
			return null;
		}
		return parsed.access;
	} catch {
		return null;
	}
}

export function clearPendingAccess(
	storage: Pick<Storage, "removeItem"> | null = typeof sessionStorage !== "undefined" ? sessionStorage : null,
): void {
	if (!storage) return;
	try {
		storage.removeItem(PENDING_ACCESS_KEY);
	} catch {}
}
