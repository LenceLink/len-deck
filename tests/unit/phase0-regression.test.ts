import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveModelThinkingLevelToSettings } from "../../server/model-resolver.js";
import { createSerializedJsonWriter } from "../../server/serialized-json-writer.js";
import { ConversationDelivery, type DeliveryHost, type DeliveryIntent } from "../../server/conversation-delivery.js";
import {
	isCustomCredentialAction,
	isCustomNewTabSettingKeyAllowed,
	isLoopbackAgentUrl,
} from "../../desktop/browser-policy.js";
import { withPluginScopeAsync } from "../../web/src/plugin-host.js";

const tempDirs: string[] = [];
afterEach(() => {
	for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

describe("阶段 0 回归验证", () => {
	it("P1-06: settings.json 损坏时 saveModelThinkingLevelToSettings 拒绝覆盖原文件", () => {
		const dir = makeTempDir("phase0-settings-");
		const file = join(dir, "settings.json");
		const broken = '{ "defaultProvider": "openai", broken json';
		writeFileSync(file, broken, "utf8");

		expect(() => saveModelThinkingLevelToSettings("openai/gpt-5", "high", dir)).toThrow(/拒绝覆盖/);
		expect(readFileSync(file, "utf8")).toBe(broken);
	});

	it("P1-05: SerializedJsonWriter.update 串行化并发读-改-写，不互相覆盖", async () => {
		const dir = makeTempDir("phase0-writer-");
		const file = join(dir, "store.json");
		writeFileSync(file, JSON.stringify({}), "utf8");
		const writer = createSerializedJsonWriter(file, { label: "test" });

		await Promise.all([
			writer.update(async (writeNow) => {
				const cur = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
				await new Promise((r) => setTimeout(r, 15));
				cur.a = "1";
				await writeNow(cur);
			}),
			writer.update(async (writeNow) => {
				const cur = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
				cur.b = "2";
				await writeNow(cur);
			}),
		]);

		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: "1", b: "2" });
	});

	it("P1-16 & P1-17: 桌面策略正确拦截 passkeys、非白名单设置键与远程 agentUrl", () => {
		expect(isCustomCredentialAction("passkeys.list")).toBe(true);
		expect(isCustomCredentialAction("passkeys.delete")).toBe(true);
		expect(isCustomCredentialAction("passwords.reveal")).toBe(true);
		expect(isCustomCredentialAction("totp.list")).toBe(true);
		expect(isCustomCredentialAction("bookmarks.list")).toBe(false);

		expect(isCustomNewTabSettingKeyAllowed("theme")).toBe(true);
		expect(isCustomNewTabSettingKeyAllowed("searchEngine")).toBe(true);
		expect(isCustomNewTabSettingKeyAllowed("allowEval")).toBe(false);
		expect(isCustomNewTabSettingKeyAllowed("allowShot")).toBe(false);
		expect(isCustomNewTabSettingKeyAllowed("sitePermissions")).toBe(false);
		expect(isCustomNewTabSettingKeyAllowed("agentUrl")).toBe(false);

		expect(isLoopbackAgentUrl("http://127.0.0.1:8787/")).toBe(true);
		expect(isLoopbackAgentUrl("http://localhost:8787/app")).toBe(true);
		expect(isLoopbackAgentUrl("http://[::1]:8787/")).toBe(true);
		expect(isLoopbackAgentUrl("https://evil.example.com/")).toBe(false);
		expect(isLoopbackAgentUrl("file:///etc/passwd")).toBe(false);
	});

	it("P1-02: ConversationDelivery 并发重入 drain 不会遗漏新入队意图，且按引用精准移除", async () => {
		const delivery = new ConversationDelivery();
		const delivered: string[] = [];
		const i1: DeliveryIntent = { tag: "t1", kind: "steer", text: "one", createdAt: 1 };
		const i2: DeliveryIntent = { tag: "t2", kind: "steer", text: "two", createdAt: 2 };
		delivery.park(i1);

		const host: DeliveryHost = {
			mode: () => "live",
			async deliver(intent) {
				if (intent.tag === "t1") {
					// 模拟在第一次投递 await 期间有新意图入队并重入调用 drain
					delivery.park(i2);
					void delivery.drain(host);
					await new Promise((r) => setTimeout(r, 10));
				}
				delivered.push(intent.tag);
				return "delivered";
			},
			onDelivered: () => {},
			onDropped: () => {},
			onRetryable: () => {},
		};

		await delivery.drain(host);
		expect(delivered).toEqual(["t1", "t2"]);
		expect(delivery.size).toBe(0);
	});

	it("P1-10: withPluginScopeAsync 并发调用按串行链隔离，不会互相交错覆盖", async () => {
		const events: string[] = [];
		await Promise.all([
			withPluginScopeAsync("plugin-a", async () => {
				events.push("a:start");
				await new Promise((r) => setTimeout(r, 20));
				events.push("a:end");
			}),
			withPluginScopeAsync("plugin-b", async () => {
				events.push("b:start");
				events.push("b:end");
			}),
		]);
		expect(events).toEqual(["a:start", "a:end", "b:start", "b:end"]);
	});
});
