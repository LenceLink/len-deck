import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	EXTENSION_BRIDGE_FILE,
	EXTENSION_BRIDGE_PRELOAD_ID,
	EXTENSION_BRIDGE_SCRIPT,
	installExtensionBridge,
} from "../../browser/runtime/extension-bridge.js";

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-extension-bridge-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("extension-bridge", () => {
	it("脚本只在 chrome-extension:// 上下文暴露 captureVisibleTab", () => {
		expect(EXTENSION_BRIDGE_SCRIPT).toContain('location.protocol === "chrome-extension:"');
		expect(EXTENSION_BRIDGE_SCRIPT).toContain("captureVisibleTab");
		expect(EXTENSION_BRIDGE_SCRIPT).toContain("__piExtensionBridge");
	});

	it("installExtensionBridge 幂等写文件并注册 frame/service-worker preload", async () => {
		const dataDir = tempDir();
		const registerPreloadScript = vi.fn();
		await installExtensionBridge({ registerPreloadScript } as any, dataDir);
		expect(readFileSync(join(dataDir, EXTENSION_BRIDGE_FILE), "utf8")).toBe(EXTENSION_BRIDGE_SCRIPT);
		expect(registerPreloadScript).toHaveBeenCalledWith({
			id: `${EXTENSION_BRIDGE_PRELOAD_ID}-frame`,
			type: "frame",
			filePath: join(dataDir, EXTENSION_BRIDGE_FILE),
		});
		expect(registerPreloadScript).toHaveBeenCalledWith({
			id: `${EXTENSION_BRIDGE_PRELOAD_ID}-service-worker`,
			type: "service-worker",
			filePath: join(dataDir, EXTENSION_BRIDGE_FILE),
		});

		// 已注册时 Electron 会抛，安装器应吞掉并继续（语义上已达成目标）。
		registerPreloadScript.mockImplementation(() => {
			throw new Error("already registered");
		});
		await expect(installExtensionBridge({ registerPreloadScript } as any, dataDir)).resolves.toBeUndefined();
	});
});
