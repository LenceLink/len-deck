import { describe, expect, it, vi } from "vitest";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { ClientSession } from "../../server/agent-service.js";
import { fakeClientSession, protoMethod } from "../helpers/fake-session.js";

describe("思考强度持久化 (Issue #255)", () => {
	it("SettingsManager 能够正确记录与读取全局 defaultThinkingLevel 及按模型 modelThinkingLevels", () => {
		const sm = SettingsManager.inMemory();

		expect(sm.getDefaultThinkingLevel()).toBeUndefined();
		expect(sm.getModelThinkingLevel("anthropic", "claude-sonnet-4")).toBeUndefined();

		sm.setDefaultThinkingLevel("high");
		expect(sm.getDefaultThinkingLevel()).toBe("high");

		sm.setModelThinkingLevel("anthropic", "claude-sonnet-4", "medium");
		sm.setModelThinkingLevel("openai", "gpt-5", "max");

		expect(sm.getModelThinkingLevel("anthropic", "claude-sonnet-4")).toBe("medium");
		expect(sm.getModelThinkingLevel("openai", "gpt-5")).toBe("max");
		expect(sm.getModelThinkingLevel("anthropic", "claude-opus-4")).toBeUndefined();
	});

	it("模拟 setThinking 与 cycleThinking 调用链路正确传递 persist: true 与 modelThinkingLevel", () => {
		const sm = SettingsManager.inMemory();
		const mockSession = {
			model: { provider: "anthropic", id: "claude-sonnet-4" },
			settingsManager: sm,
			setThinkingLevel: vi.fn((level: string, options?: { persist?: boolean }) => {
				if (options?.persist) {
					sm.setDefaultThinkingLevel(level as any);
				}
			}),
			cycleThinkingLevel: vi.fn((options?: { persist?: boolean }) => {
				const next = "high";
				if (options?.persist) {
					sm.setDefaultThinkingLevel(next as any);
				}
				return next;
			}),
		};

		const levelToSet = "medium";
		mockSession.setThinkingLevel(levelToSet, { persist: true });
		if (mockSession.model) {
			mockSession.settingsManager.setModelThinkingLevel(
				mockSession.model.provider,
				mockSession.model.id,
				levelToSet as any,
			);
		}

		expect(mockSession.setThinkingLevel).toHaveBeenCalledWith("medium", { persist: true });
		expect(sm.getDefaultThinkingLevel()).toBe("medium");
		expect(sm.getModelThinkingLevel("anthropic", "claude-sonnet-4")).toBe("medium");

		const nextLevel = mockSession.cycleThinkingLevel({ persist: true });
		if (mockSession.model && nextLevel) {
			mockSession.settingsManager.setModelThinkingLevel(
				mockSession.model.provider,
				mockSession.model.id,
				nextLevel as any,
			);
		}

		expect(mockSession.cycleThinkingLevel).toHaveBeenCalledWith({ persist: true });
		expect(sm.getDefaultThinkingLevel()).toBe("high");
		expect(sm.getModelThinkingLevel("anthropic", "claude-sonnet-4")).toBe("high");
	});

	/** pi 新建会话的档位解析：按模型全局记忆 → 全局默认，且 clamp 到当前模型支持的档位 */
	it("newChat 的思考强度按全局记忆解析，不继承上一条会话的档位", () => {
		const resolve = protoMethod(ClientSession.prototype, "newChatThinkingLevel") as unknown as (
			session: unknown,
		) => string | undefined;
		const levelOf = (sm: SettingsManager, levels: string[]) => {
			const session = fakeClientSession({
				settingsManager: sm,
				model: { provider: "anthropic", id: "claude-sonnet-4", reasoning: true },
				getAvailableThinkingLevels: () => levels,
			});
			return resolve.call(session, session);
		};

		const perModel = SettingsManager.inMemory();
		perModel.setModelThinkingLevel("anthropic" as any, "claude-sonnet-4" as any, "medium" as any);
		expect(levelOf(perModel, ["off", "low", "medium", "high"])).toBe("medium");

		// 没有该模型记忆时回落到全局默认档位
		const defaultOnly = SettingsManager.inMemory();
		defaultOnly.setDefaultThinkingLevel("high" as any);
		expect(levelOf(defaultOnly, ["off", "low", "medium", "high"])).toBe("high");

		// 模型只支持到 low 时对齐到可用档位，而不是硬塞 medium
		const perModelCapped = SettingsManager.inMemory();
		perModelCapped.setModelThinkingLevel("anthropic" as any, "claude-sonnet-4" as any, "medium" as any);
		expect(levelOf(perModelCapped, ["off", "low"])).toBe("low");

		// 全局既无模型记忆也无默认档位时不干预
		expect(levelOf(SettingsManager.inMemory(), ["off", "low"])).toBeUndefined();
	});
});
