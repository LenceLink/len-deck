/**
 * 后台任务与后台服务共享协调器（供 pi / universal / dsh 三套引擎共用）。
 *
 * 统一封装 `BgServerTracker` 生命周期、端口级后台服务启停/清理、
 * 以及可选的 `JobRegistry`（`job:*`）与插件后台任务（`stopPluginTask`）动作分发。
 */

import { BG_CLEANUP_FALLBACK_MIN, BgServerTracker } from "../bg-servers.js";
import { JOB_TASK_PREFIX } from "../job-runner.js";
import { resolveProjectScripts } from "../project-scripts.js";
import type { BgServer, ServerMessage } from "../protocol.js";
import { createLogger } from "../logger.js";

const bgLog = createLogger("bg-tasks");

export interface BgJobControl {
	list(): BgServer[];
	killAndWait(id: string): Promise<{ ok: boolean; timedOut?: boolean }>;
	killAll(): string[];
	start?(opts: { command: string; cwd: string; label: string; origin?: string }): void;
	get?(id: string): { id: string; command: string; cwd: string; label: string } | undefined;
	kill?(id: string): void;
}

export interface BgTaskCoordinatorOptions {
	emit: (msg: ServerMessage) => void;
	flushSnapshot: () => void;
	isDisposed: () => boolean;
	pluginTasks?: () => BgServer[];
	stopPluginTask?: (taskId: string) => boolean;
	jobs?: BgJobControl;
	cleanupMinutes?: () => number;
	workspaceCwd?: () => string;
}

export class BgTaskCoordinator {
	private readonly tracker: BgServerTracker;

	constructor(private readonly opts: BgTaskCoordinatorOptions) {
		this.tracker = new BgServerTracker({
			emit: opts.emit,
			flushSnapshot: opts.flushSnapshot,
			isDisposed: opts.isDisposed,
			pluginTasks: opts.pluginTasks,
			jobs: opts.jobs ? () => opts.jobs!.list() : undefined,
			killAllJobs: opts.jobs ? () => opts.jobs!.killAll() : undefined,
			cleanupMinutes: opts.cleanupMinutes,
			workspaceCwd: opts.workspaceCwd,
		});
	}

	start(): void {
		this.tracker.start();
	}

	stop(): void {
		this.tracker.stop();
	}

	push(): void {
		this.tracker.push();
	}

	snapshotBefore(): void {
		this.tracker.snapshotBefore();
	}

	trackAfterBash(): Promise<void> {
		return this.tracker.trackAfterBash();
	}

	async listBgServers(): Promise<void> {
		await this.tracker.listAndPush();
	}

	refreshBgTasks(): void {
		this.tracker.push();
	}

	listProjectScripts(cwd: string): void {
		try {
			const found = resolveProjectScripts(cwd);
			this.opts.emit({ type: "project_scripts", cwd: found.cwd, scripts: found.scripts });
		} catch (err) {
			bgLog.warn("project_scripts_resolve_failed", {
				cwd,
				error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
			});
			this.opts.emit({
				type: "project_scripts",
				cwd,
				scripts: {},
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	startBgScript(script: string, cwd: string, origin?: string): void {
		if (!this.opts.jobs?.start) return;
		const name = String(script ?? "").trim();
		if (!/^[A-Za-z0-9 _.:-]+$/.test(name) || name.length > 80) {
			this.opts.emit({ type: "notice", level: "warning", text: `启动脚本名不合法：「${name}」` });
			return;
		}
		const found = resolveProjectScripts(cwd);
		if (!found.scripts[name]) {
			this.opts.emit({ type: "notice", level: "warning", text: `package.json 里没有脚本「${name}」` });
			return;
		}
		try {
			this.opts.jobs.start({ command: `npm run ${name}`, cwd: found.cwd, label: name, origin });
		} catch (err) {
			bgLog.warn("bg_script_start_failed", {
				script: name,
				cwd: found.cwd,
				error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
			});
			this.opts.emit({
				type: "notice",
				level: "warning",
				text: `启动失败：${err instanceof Error ? err.message : String(err)}`,
			});
		}
		this.tracker.push();
		this.opts.flushSnapshot();
	}

	restartBgJob(taskId: string, origin?: string): void {
		if (!this.opts.jobs?.get || !this.opts.jobs.kill || !this.opts.jobs.start) return;
		const id = String(taskId ?? "");
		if (!id.startsWith(JOB_TASK_PREFIX)) return;
		const snap = this.opts.jobs.get(id.slice(JOB_TASK_PREFIX.length));
		if (!snap) {
			this.opts.emit({ type: "notice", level: "info", text: `后台任务「${id}」不存在或已结束` });
			return;
		}
		this.opts.jobs.kill(snap.id);
		try {
			this.opts.jobs.start({ command: snap.command, cwd: snap.cwd, label: snap.label, origin });
		} catch (err) {
			bgLog.warn("bg_script_restart_failed", {
				taskId: snap.id,
				error: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
			});
			this.opts.emit({
				type: "notice",
				level: "warning",
				text: `重启失败：${err instanceof Error ? err.message : String(err)}`,
			});
		}
		this.tracker.push();
		this.opts.flushSnapshot();
	}

	async killBackgroundServer(port?: number, taskId?: string): Promise<boolean> {
		if (taskId?.startsWith(JOB_TASK_PREFIX) && this.opts.jobs) {
			const raw = taskId.slice(JOB_TASK_PREFIX.length);
			const res = await this.opts.jobs.killAndWait(raw);
			if (!res.ok) {
				this.opts.emit({
					type: "notice",
					level: "info",
					text: `后台任务「${taskId}」不存在或已结束`,
					textEn: `Background job "${taskId}" does not exist or has ended`,
				});
			}
			if (res.timedOut) {
				this.opts.emit({
					type: "notice",
					level: "warning",
					text: `后台任务「${taskId}」停止超时，已强制从列表移除；若进程仍在请手动 kill`,
					textEn: `Background job "${taskId}" stop timed out, force-removed; kill manually if still alive`,
				});
			}
			this.tracker.push();
			this.opts.flushSnapshot();
			setTimeout(() => {
				if (!this.opts.isDisposed()) {
					this.tracker.push();
					this.opts.flushSnapshot();
				}
			}, 2000)?.unref?.();
			return res.ok;
		}
		if (taskId) {
			const ok = this.opts.stopPluginTask?.(taskId) ?? false;
			if (!ok && this.opts.stopPluginTask) {
				this.opts.emit({
					type: "notice",
					level: "info",
					text: `后台任务「${taskId}」不存在或已结束`,
					textEn: `Background task "${taskId}" does not exist or has ended`,
				});
			}
			this.tracker.push();
			this.opts.flushSnapshot();
			return ok;
		}
		if (typeof port !== "number") return false;
		return this.tracker.killOne(port);
	}

	async killAllBackgroundServers(): Promise<string[]> {
		return this.tracker.killAll();
	}

	setBackgroundKeep(port: number, keep: boolean): boolean {
		return this.tracker.setKeep(port, keep);
	}

	async cleanBackgroundLeftovers(minutesOverride?: number): Promise<number[]> {
		const override = Number(minutesOverride);
		const policy = Number(this.opts.cleanupMinutes?.() ?? 0);
		const minutes = Number.isFinite(override) && override > 0 ? override : policy;
		const thresholdMs = (minutes > 0 ? minutes : BG_CLEANUP_FALLBACK_MIN) * 60_000;
		return this.tracker.cleanStale(thresholdMs, { manual: true });
	}
}
