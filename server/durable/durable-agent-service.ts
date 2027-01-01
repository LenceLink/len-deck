import type { EngineService } from "../engine-service.js";
import type { ClientStateStore } from "../client-state.js";
import type { AgentEngineCapabilities } from "../protocol.js";
import { DEFAULT_DURABLE_CAPABILITIES } from "../engine-capabilities.js";
import { UniversalAgentService } from "../universal/universal-service.js";
import { DurableAgentDriver } from "./durable-driver.js";

/**
 * Durable 引擎服务：复用 Universal 引擎的 Room 中枢、跨端会话单源状态与事件链路，
 * 仅通过 driverFactory 指定 Durable 驱动，保持显式 `implements EngineService` 契约。
 */
export class DurableAgentService extends UniversalAgentService implements EngineService {
	constructor(opts: { cwd: string; dataDir: string; agentDir?: string; stateStore?: ClientStateStore }) {
		super({
			cwd: opts.cwd,
			dataDir: opts.dataDir,
			agentDir: opts.agentDir,
			stateStore: opts.stateStore,
			engine: "durable",
			driverFactory: (cwd) => new DurableAgentDriver(cwd, { dataDir: opts.dataDir, agentDir: opts.agentDir }),
		});
	}

	/**
	 * Durable 原实现不登记中断恢复条目（由底层 harness 自行恢复），
	 * 保持空实现避免继承父类后在重启时重复触发通用续跑。
	 */
	recordInterruptedRuns(): void {}

	/** 与 recordInterruptedRuns 对称：跳过父类通用重启续跑，避免误读历史中断条目 */
	protected override async triggerInterruptedResume(): Promise<void> {}

	/** 无活跃 session 时返回 Durable 能力集兜底，而非通用默认能力集 */
	override getCapabilities(): AgentEngineCapabilities {
		const first = this.sessions.values().next().value;
		return first ? first.getCapabilities() : DEFAULT_DURABLE_CAPABILITIES;
	}

	/** 保留 Durable 原有行为：刷新后台任务时主动向各会话拉取一次列表 */
	refreshBackgroundServers(): void {
		for (const session of this.sessions.values()) {
			session.terminals.listBgServers();
		}
	}
}
