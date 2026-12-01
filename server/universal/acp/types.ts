export type AcpRequestId = string | number;

export interface AcpServerRequest {
	id: AcpRequestId;
	method: string;
	params: Record<string, any>;
}

export interface AcpNotification {
	method: string;
	params: Record<string, any>;
}

export interface AcpJsonRpcError {
	code: number;
	message: string;
	data?: unknown;
}

export interface AcpClientInfo {
	name: string;
	title?: string;
	version: string;
}

export interface AcpClientCapabilities {
	fs?: {
		readTextFile?: boolean;
		writeTextFile?: boolean;
	};
	terminal?: boolean;
	elicitation?: {
		form?: Record<string, unknown> | boolean;
		url?: Record<string, unknown> | boolean;
	};
	_meta?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface AcpInitializeOptions {
	protocolVersion?: number;
	clientCapabilities?: AcpClientCapabilities;
	clientInfo?: AcpClientInfo;
	timeoutMs?: number;
}

export interface AcpSessionCapabilities {
	fork?: Record<string, unknown>;
	resume?: Record<string, unknown>;
	close?: Record<string, unknown>;
	load?: Record<string, unknown>;
	list?: Record<string, unknown>;
	additionalDirectories?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface AcpAgentCapabilities {
	loadSession?: boolean;
	load_session?: boolean;
	sessionCapabilities?: AcpSessionCapabilities;
	session_capabilities?: AcpSessionCapabilities;
	promptCapabilities?: {
		image?: boolean;
		audio?: boolean;
		embeddedContext?: boolean;
	};
	mcpCapabilities?: {
		http?: boolean;
		sse?: boolean;
	};
	_meta?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface AcpInitializeResult {
	protocolVersion?: number;
	agentCapabilities?: AcpAgentCapabilities;
	agentInfo?: { name?: string; title?: string; version?: string } | null;
	authMethods?: unknown[];
	_meta?: Record<string, any>;
}

export interface AcpKeyValue {
	name: string;
	value: string;
}

export type AcpMcpServer =
	| {
			name: string;
			type: "http" | "sse";
			url: string;
			headers: AcpKeyValue[];
	  }
	| {
			name: string;
			command: string;
			args: string[];
			env: AcpKeyValue[];
	  };

export type AcpContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string }
	| { type: "audio"; data: string; mimeType: string }
	| { type: "resource_link"; uri: string; name?: string; mimeType?: string; title?: string; description?: string }
	| { type: "resource"; resource: { uri: string; text?: string; blob?: string; mimeType?: string } };

export interface AcpAvailableCommand {
	name: string;
	description?: string;
	input?: { hint?: string };
}

export interface AcpUsagePayload {
	inputTokens?: number;
	outputTokens?: number;
	cachedReadTokens?: number;
	cachedWriteTokens?: number;
	totalTokens?: number;
	thoughtTokens?: number;
}

export interface AcpPromptResult {
	stopReason?: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | string;
	usage?: AcpUsagePayload;
}

export interface AcpPermissionOption {
	optionId: string;
	name?: string;
	kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AcpPermissionRequestParams {
	sessionId?: string;
	toolCall?: {
		toolCallId?: string;
		title?: string;
		name?: string;
		kind?: string;
		rawInput?: Record<string, unknown>;
		args?: Record<string, unknown>;
	};
	options?: AcpPermissionOption[];
}

export type AcpPermissionOutcome = { outcome: "cancelled" } | { outcome: "selected"; optionId: string };

export interface AcpElicitationCreateParams {
	sessionId?: string;
	toolCallId?: string;
	mode?: "form" | "url" | string;
	message?: string;
	requestedSchema?: Record<string, any>;
	_meta?: Record<string, any>;
}

export type AcpElicitationResult =
	{ action: "accept"; content: Record<string, unknown> } | { action: "decline" } | { action: "cancel" };

export type AcpCancelMode = "request" | "notification";
