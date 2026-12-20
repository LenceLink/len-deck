import type { IncomingMessage } from "node:http";
import type { Request, Response } from "express";
import type { DeviceExecutionSettings } from "./execution-settings.js";
import type { BlackboardSection, DeviceHubStore, GroupBlackboard } from "./store.js";

/** 黑榜路由需要的调用方身份最小投影。 */
export interface BlackboardRouteAgent {
	device: { id: string };
	account: { id: string; username: string };
}

export interface BlackboardRouteDeps {
	store: DeviceHubStore;
	account: (req: IncomingMessage) => { id: string; username: string };
	currentSettings: () => DeviceExecutionSettings;
	agents: {
		has(req: IncomingMessage): boolean;
		get(req: IncomingMessage): BlackboardRouteAgent | undefined;
	};
	groupEvents: { invalidate(roomId: string): void };
	fail: (status: number, message: string, code?: string) => never;
}

/**
 * 群组黑榜更新路由：整板覆盖与分节更新。
 * 依赖全部通过强类型 Deps 注入，避免子模块反向引用 hub.ts。
 */
export function createBlackboardRouteHandlers(deps: BlackboardRouteDeps) {
	const { store, account, currentSettings, agents, groupEvents } = deps;

	// 包装为显式 never 函数声明，保证 TS 控制流能识别 fail 之后的窄化。
	function fail(status: number, message: string, code?: string): never {
		return deps.fail(status, message, code);
	}

	const handleBlackboardUpdate = async (req: Request, res: Response) => {
		const owner = account(req);
		const { content, expectedVersion, title } = req.body ?? {};
		const settings = currentSettings();

		if (typeof content !== "string" || !content.trim()) fail(400, "Content must be a nonempty string");
		if (Buffer.byteLength(content, "utf8") > settings.blackboardMaxBytes)
			fail(400, `Content exceeds ${settings.blackboardMaxBytes} bytes limit`);
		if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(content)) fail(400, "Content must not contain control characters");

		if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
			fail(400, "expectedVersion must be a non-negative safe integer");
		}

		if (title !== undefined) {
			if (typeof title !== "string" || title.length > 200 || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(title)) {
				fail(400, "Invalid title");
			}
		}

		let updatedBy: { type: "human" | "bot"; id: string; name: string };
		const stateBefore = store.snapshot();
		if (agents.has(req)) {
			const agent = agents.get(req)!;
			const sourceBotId = (req.body?.sourceBotId ?? req.query?.sourceBotId) as string | undefined;
			if (!sourceBotId) fail(403, "Source Bot required");
			const source = stateBefore.bots.find(
				(b) => b.id === sourceBotId && b.deviceId === agent.device.id && b.accountId === agent.account.id && b.enabled,
			);
			if (!source) fail(403, "Source Bot access denied");
			const preRoom = stateBefore.rooms.find((r) => r.id === req.params.id && r.accountId === owner.id);
			if (!preRoom) fail(404, "Room missing");
			if (!preRoom.botIds.includes(source.id)) fail(403, "Source Bot is not a room member");
			updatedBy = { type: "bot", id: source.id, name: source.name };
		} else {
			const preRoom = stateBefore.rooms.find((r) => r.id === req.params.id && r.accountId === owner.id);
			if (!preRoom) fail(404, "Room missing");
			updatedBy = { type: "human", id: owner.id, name: owner.username };
		}

		const updatedBlackboard = await store.transact((draft) => {
			const room = draft.rooms.find((r) => r.id === req.params.id && r.accountId === owner.id);
			if (!room) fail(404, "Room missing");
			if (agents.has(req) && !room.botIds.includes(updatedBy.id)) fail(403, "Source Bot is not a room member");

			const current = room.blackboard;
			if (current) {
				if (current.version !== expectedVersion) fail(409, "Version conflict");
			} else {
				if (expectedVersion !== 0) fail(409, "Version conflict");
			}

			const nextVersion = current ? current.version + 1 : 1;
			const nextBlackboard: GroupBlackboard = {
				version: nextVersion,
				updatedAt: Date.now(),
				updatedBy,
				...(title?.trim() ? { title: title.trim() } : {}),
				content,
				...(req.body?.sections && typeof req.body.sections === "object" ? { sections: req.body.sections } : {}),
			};
			room.blackboard = nextBlackboard;
			return nextBlackboard;
		});

		groupEvents.invalidate(String(req.params.id));
		res.json({ ok: true, blackboard: updatedBlackboard });
	};

	const handleBlackboardSectionUpdate = async (req: Request, res: Response) => {
		const owner = account(req);
		const roomId = String(req.params.id);
		const rawSectionId = String(req.params.sectionId || "").trim();
		if (!rawSectionId || rawSectionId.length > 100 || /[\x00-\x1F\x7F]/.test(rawSectionId)) {
			fail(400, "Invalid sectionId");
		}
		const sectionId = rawSectionId;
		const { content, expectedVersion, title } = req.body ?? {};
		const settings = currentSettings();

		if (typeof content !== "string" || !content.trim()) fail(400, "Content must be a nonempty string");
		if (Buffer.byteLength(content, "utf8") > settings.blackboardMaxBytes)
			fail(400, `Content exceeds ${settings.blackboardMaxBytes} bytes limit`);
		if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(content)) fail(400, "Content must not contain control characters");

		if (expectedVersion !== undefined) {
			if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
				fail(400, "expectedVersion must be a non-negative safe integer");
			}
		}

		if (title !== undefined) {
			if (typeof title !== "string" || title.length > 200 || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(title)) {
				fail(400, "Invalid title");
			}
		}

		let updatedBy: { type: "human" | "bot"; id: string; name: string };
		const stateBefore = store.snapshot();
		if (agents.has(req)) {
			const agent = agents.get(req)!;
			const sourceBotId = (req.body?.sourceBotId ?? req.query?.sourceBotId) as string | undefined;
			if (!sourceBotId) fail(403, "Source Bot required");
			const source = stateBefore.bots.find(
				(b) => b.id === sourceBotId && b.deviceId === agent.device.id && b.accountId === agent.account.id && b.enabled,
			);
			if (!source) fail(403, "Source Bot access denied");
			const preRoom = stateBefore.rooms.find((r) => r.id === roomId && r.accountId === owner.id);
			if (!preRoom) fail(404, "Room missing");
			if (!preRoom.botIds.includes(source.id)) fail(403, "Source Bot is not a room member");
			updatedBy = { type: "bot", id: source.id, name: source.name };
		} else {
			const preRoom = stateBefore.rooms.find((r) => r.id === roomId && r.accountId === owner.id);
			if (!preRoom) fail(404, "Room missing");
			updatedBy = { type: "human", id: owner.id, name: owner.username };
		}

		const updatedBlackboard = await store.transact((draft) => {
			const room = draft.rooms.find((r) => r.id === roomId && r.accountId === owner.id);
			if (!room) fail(404, "Room missing");
			if (agents.has(req) && !room.botIds.includes(updatedBy.id)) fail(403, "Source Bot is not a room member");

			const current = room.blackboard;
			if (expectedVersion !== undefined) {
				if (current) {
					if (current.version !== expectedVersion) fail(409, "Version conflict");
				} else {
					if (expectedVersion !== 0) fail(409, "Version conflict");
				}
			}

			const sections: Record<string, BlackboardSection> = current?.sections ? { ...current.sections } : {};

			if (Object.keys(sections).length === 0 && current?.content?.trim()) {
				sections["main"] = {
					id: "main",
					title: current.title || "Main",
					content: current.content,
					updatedAt: current.updatedAt,
					updatedBy: current.updatedBy,
				};
			}

			const prevSection = sections[sectionId];
			const sectionTitle = title?.trim() || prevSection?.title || sectionId;
			const sectionUpdatedAt = Date.now();
			sections[sectionId] = {
				id: sectionId,
				title: sectionTitle,
				content,
				updatedAt: sectionUpdatedAt,
				updatedBy,
			};

			const compiledContent = Object.values(sections)
				.map((sec) => `## ${sec.title}\n\n${sec.content}`)
				.join("\n\n");

			if (Buffer.byteLength(compiledContent, "utf8") > settings.blackboardMaxBytes) {
				fail(400, `Aggregated blackboard content exceeds ${settings.blackboardMaxBytes} bytes limit`);
			}

			const nextVersion = current ? current.version + 1 : 1;
			const nextBlackboard: GroupBlackboard = {
				version: nextVersion,
				updatedAt: sectionUpdatedAt,
				updatedBy,
				...(current?.title ? { title: current.title } : {}),
				content: compiledContent,
				sections,
			};
			room.blackboard = nextBlackboard;
			return nextBlackboard;
		});

		groupEvents.invalidate(roomId);
		res.json({ ok: true, blackboard: updatedBlackboard });
	};

	return { handleBlackboardUpdate, handleBlackboardSectionUpdate };
}
