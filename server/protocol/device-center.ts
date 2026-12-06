/** 设备中心协议域（二）：任务详情与集成请求/响应外壳。 */
import type { DeviceDeliveryArtifactRef, DeviceIntegration } from "./device-delivery.js";
import type { DeviceTask, DeviceTaskProgress, DeviceTaskReportMeta } from "./device-tasks.js";

export interface DeviceTaskDetails {
	task: DeviceTask;
	reportMeta?: DeviceTaskReportMeta;
	latestProgress?: DeviceTaskProgress;
	interactionCount: number;
	interactions: {
		id: string;
		kind: string;
		question?: string;
		resolved: boolean;
		decision?: string;
	}[];
	deliveries: {
		id: string;
		commit?: string;
		artifactRef?: DeviceDeliveryArtifactRef;
		branch?: string;
		summary: string;
		passed: boolean;
		reportedCheckCount?: number;
	}[];
	journalUnavailable?: boolean;
}

export interface DeviceIntegrationPrepareRequest {
	deliveryId: string;
	targetBotId: string;
	targetBranch?: string;
	idempotencyKey?: string;
}

export interface DeviceIntegrationVerifyRequest {
	commands: string[];
}

export interface DeviceIntegrationApplyRequest {
	expectedTargetSha: string;
}

export interface DeviceIntegrationResponse {
	integration: DeviceIntegration;
}

export interface DeviceIntegrationListResponse {
	integrations: DeviceIntegration[];
	canResumePublication?: boolean;
}
