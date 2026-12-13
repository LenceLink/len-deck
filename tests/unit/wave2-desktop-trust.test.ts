import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");

describe("wave2 · 主题 2B 桌面 IPC 信任单源与 open-with-system 授权校验（P3-16 / P1-16）", () => {
	it("P3-16: browser-host 的 pi-desktop:browser-* handler 全部走统一 assertTrusted(event, 'window')，无裸 isTrustedContents", () => {
		const src = readFileSync(resolve(ROOT, "desktop/browser-host.ts"), "utf8");
		expect(src).toContain("assertTrusted(event: IpcMainInvokeEvent, kind: DesktopIpcTrustKind): void");
		expect(src).toContain("if (event.senderFrame !== event.sender.mainFrame) return false;");
		const installStart = src.indexOf("private installIpc(): void");
		const installEnd = src.indexOf("private webFrameOrigin(", installStart);
		expect(installStart).toBeGreaterThan(-1);
		expect(installEnd).toBeGreaterThan(installStart);
		const installBody = src.slice(installStart, installEnd);
		expect(installBody).not.toContain("this.isTrustedContents(");
		expect((installBody.match(/this\.assertTrusted\(event, "window"\)/g) ?? []).length).toBeGreaterThanOrEqual(6);
	});

	it("P3-16 / P1-16: desktop/main.ts 信任断言收口至 browserHost.assertTrusted，且 open-with-system 校验 hasFileGrant", () => {
		const mainSrc = readFileSync(resolve(ROOT, "desktop/main.ts"), "utf8");
		expect(mainSrc).toContain('browserHost.assertTrusted(event, "window")');
		expect(mainSrc).toContain('browserHost.assertTrusted(event, "local-privileged")');
		expect(mainSrc).toContain("await browserHost?.hasFileGrant(target)");
		expect(mainSrc).toContain("browserHost?.grantFileAccess(file)");
	});
});
