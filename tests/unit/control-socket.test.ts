import { createConnection } from "node:net";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { controlPath, startControlServer } from "../../server/control-socket.js";

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-control-socket-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function request(path: string, line: string): Promise<any> {
	return new Promise((resolve, reject) => {
		const sock = createConnection(path);
		let buf = "";
		const timer = setTimeout(() => {
			sock.destroy();
			reject(new Error("control socket response timeout"));
		}, 3000);
		sock.once("connect", () => sock.write(`${line}\n`));
		sock.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl === -1) return;
			clearTimeout(timer);
			sock.destroy();
			resolve(JSON.parse(buf.slice(0, nl)));
		});
		sock.once("error", reject);
	});
}

describe("control-socket", () => {
	it("controlPath 在 Linux 使用 dataDir/pi-web-ui.sock", () => {
		if (process.platform === "win32") return;
		const dir = tempDir();
		expect(controlPath(dir, 8787)).toBe(join(dir, "pi-web-ui.sock"));
	});

	it("status/quiesce/unquiesce 走真实 Unix socket，且权限为 0600", async () => {
		if (process.platform === "win32") return;
		const dataDir = tempDir();
		const service = {
			serviceStatus: () => ({ pid: 123, version: "1.2.3", cwd: "/work", quiesced: false, connectedClients: 2 }),
			quiesce: () => {},
			unquiesce: () => {},
		};
		const close = startControlServer({ service: service as any, dataDir, port: 39871, authToken: () => "secret" });
		const path = controlPath(dataDir, 39871);
		try {
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(statSync(path).mode & 0o777).toBe(0o600);
			expect(await request(path, '{"cmd":"status"}')).toMatchObject({
				ok: true,
				pid: 123,
				version: "1.2.3",
				authToken: "secret",
			});
			expect(await request(path, '{"cmd":"quiesce"}')).toEqual({ ok: true });
			expect(await request(path, '{"cmd":"unquiesce"}')).toEqual({ ok: true });
			expect(await request(path, "not json")).toEqual({ ok: false, error: "bad json" });
			expect(await request(path, '{"cmd":"nope"}')).toEqual({ ok: false, error: "unknown cmd: nope" });
		} finally {
			close();
		}
	});
});
