/**
 * 快照节流调度域（ARCH-02 / Wave 4 主题 4F，Strangler 模式落地）。
 *
 * 背景：`ClientSession` / `UniversalSession` / `DshClientSession` 三套引擎此前各写一份
 * 「一个 setTimeout 句柄 + flush 前 clearTimeout + schedule 幂等」的手工定时器管理，
 * 逻辑相同但分散在三处，任一处漏 `clearTimeout` 就是泄漏或双发快照。
 *
 * 本域把这段逻辑收敛成一个与引擎无关的 Host：
 * - **不 import 任何引擎实现**（`tests/unit/arch-boundaries.test.ts` 的域间约束）；
 * - 定时器、幂等、销毁拦截都在这里，引擎只注入「怎么发」与「是否已销毁」。
 *
 * 三套引擎的组合方式见各自文件的 `snapshotScheduler` 字段：
 * - Pi（`server/agent-service.ts`）：`checkDisposedOnFlush` 保持默认 false，
 *   沿用「flush 不判 disposed，由 emitSnapshotNow 自行早退」的历史行为；
 * - universal / dsh：传 `checkDisposedOnFlush: true`，flush 前先判销毁。
 */

/**
 * 快照节流间隔的兜底值（毫秒）。
 *
 * 三套引擎的快照间隔**唯一单源**仍是 `server/domains/session-common.ts#SNAPSHOT_INTERVAL_MS`。
 * 本文件不能直接 import 它：架构守卫禁止 `server/domains/*` 之间互相引用（域间隔离），
 * 而 `session-core/` 与 `session-common.ts` 分属两个域。因此这里只保留一个兜底字面量，
 * 并由 `tests/unit/session-core-hosts.test.ts` 断言它与 `SNAPSHOT_INTERVAL_MS` 严格相等；
 * 生产路径上三套引擎都会显式传 `getIntervalMs`，兜底值只在漏传时防御性生效。
 */
export const DEFAULT_SNAPSHOT_INTERVAL_MS = 60;

/** 快照节流调度器的依赖注入面（全部由引擎侧闭包提供，Host 不持有引擎引用）。 */
export interface SnapshotSchedulerHostOptions {
	/** 立即产出一次快照（引擎侧通常是 `emitSnapshotNow` / 等价实现）。 */
	emitNow: (forceFull?: boolean) => void;
	/** 会话是否已销毁：销毁后不再挂新定时器、不再触发待发定时器。 */
	isDisposed: () => boolean;
	/** 本次调度应使用的间隔（毫秒）；缺省返回 {@link DEFAULT_SNAPSHOT_INTERVAL_MS}。 */
	getIntervalMs?: () => number;
	/**
	 * flush 前是否先判 `isDisposed()`。
	 * 默认 false，兼容 Pi 引擎「flush 自身不判销毁、交给 emitNow 早退」的历史行为；
	 * universal / dsh 传 true（它们原本就在 flush 入口判 disposed）。
	 */
	checkDisposedOnFlush?: boolean;
}

/**
 * 节流快照调度器：把「多次请求合并成一次 emit」与「销毁后不再 emit」两件事收在一处。
 *
 * 语义（与三套引擎的既有实现逐条对齐）：
 * - `schedule()` 幂等：已有待发定时器时什么都不做，避免同帧内重复排程；
 * - 定时器到点先清句柄再 emit，保证 emit 期间再次 `schedule()` 能正常排下一轮；
 * - `flush()` 先撤销待发定时器再立即 emit，避免「立刻发一次 + 60ms 后再发一次」的双发；
 * - `dispose()` 撤销待发定时器并永久停用（`disposed` 标记），此后 schedule/flush 都不再触发。
 */
export class SnapshotSchedulerHost {
	private timer: ReturnType<typeof setTimeout> | null = null;
	private disposed = false;
	private readonly emitNow: (forceFull?: boolean) => void;
	private readonly isDisposed: () => boolean;
	private readonly getIntervalMs: () => number;
	private readonly checkDisposedOnFlush: boolean;

	constructor(opts: SnapshotSchedulerHostOptions) {
		this.emitNow = opts.emitNow;
		this.isDisposed = opts.isDisposed;
		this.getIntervalMs = opts.getIntervalMs ?? (() => DEFAULT_SNAPSHOT_INTERVAL_MS);
		this.checkDisposedOnFlush = opts.checkDisposedOnFlush === true;
	}

	/** 是否还有待发的节流快照（供测试与「是否有未推送变更」判断）。 */
	hasPending(): boolean {
		return this.timer !== null;
	}

	/**
	 * 立即产出一次快照并撤销待发定时器。
	 * @param forceFull 是否强制全量快照（增量判定交给引擎侧 emitNow）。
	 */
	flush(forceFull = false): void {
		if (this.disposed) return;
		if (this.checkDisposedOnFlush && this.isDisposed()) return;
		this.cancel();
		this.emitNow(forceFull);
	}

	/** 排一次节流快照；已有待发定时器或会话已销毁时直接返回。 */
	schedule(): void {
		if (this.timer || this.disposed || this.isDisposed()) return;
		const interval = this.getIntervalMs();
		this.timer = setTimeout(() => {
			this.timer = null;
			// 到点后再判一次：定时器挂上之后会话可能已经销毁（关闭 / 切换工作区 / 过户）。
			if (this.disposed || this.isDisposed()) return;
			this.emitNow();
		}, interval);
	}

	/** 撤销待发定时器（不改变启用状态，之后仍可 `schedule()`）。 */
	cancel(): void {
		if (!this.timer) return;
		clearTimeout(this.timer);
		this.timer = null;
	}

	/** 永久停用：撤销待发定时器，之后的 schedule/flush 一律空转。 */
	dispose(): void {
		this.disposed = true;
		this.cancel();
	}
}
