import {
	useCallback,
	useEffect,
	useRef,
	useState,
	type Dispatch,
	type DragEvent as ReactDragEvent,
	type RefObject,
	type SetStateAction,
} from "react";
import { appendDraftAttachments, advanceComposerSession } from "../composer-draft";
import {
	composeToComposer,
	getComposerTarget,
	insertTextAtCursor,
	removeMentionFromComposer,
} from "../composer-bridge";
import { appResourceUrl } from "../base-url";
import { fileToProcessedImage, isRasterImage, type ProcessedImage } from "../image-paste";
import { CHAT_HTTP_UPLOAD_THRESHOLD_BYTES, uploadChatFile } from "../chat-upload";
import { getClientId } from "../chat/chat-storage";
import { randomUuid } from "../uuid";
import { useAppField } from "../app-globals";
import type { PendingAttachment } from "./useAppHostBridges";
import type { PreviewFile } from "../components/FilePreview";
import type { ChatState } from "../chat/chat-types";
import type { PromptAttachment } from "../types";
import type { Translate } from "../i18n";

export interface AppAttachmentsParams {
	chat: ChatState;
	pushNotice: (level: "info" | "warning" | "error", text: string) => void;
	t: Translate;
	/** 当前是否处于 native CLI 会话（附件走 composer 桥而非聊天附件列表）。 */
	nativeCliActive: boolean;
	/** 附件与预览基础状态由 useAppHostBridges 持有，这里只做编排。 */
	attachments: PendingAttachment[];
	setAttachments: Dispatch<SetStateAction<PendingAttachment[]>>;
	previewFiles: PreviewFile[] | null;
	setPreviewFiles: Dispatch<SetStateAction<PreviewFile[] | null>>;
	previewIndex: number;
	setPreviewIndex: Dispatch<SetStateAction<number>>;
	previewFile: PreviewFile | null;
	openFile: (path: string, name: string, startLine?: number, endLine?: number) => void;
	appDragOver: boolean;
	setAppDragOver: Dispatch<SetStateAction<boolean>>;
}

export interface AppAttachmentsResult {
	attach: (
		path: string,
		name: string,
		mode: "inline" | "reference" | "lines" | "page" | "canvas",
		isDir?: boolean,
		lines?: { start: number; end: number },
		silent?: boolean,
	) => void;
	removeAttachment: (pathOrKey: string) => void;
	removeAttachmentCb: (pathOrKey: string) => void;
	annotateImageCb: (target: PendingAttachment, dataUrl: string) => Promise<void>;
	attachmentProgress: Record<string, { name: string; percent?: number }>;
	addImageFiles: (files: File[]) => Promise<void>;
	addLocalFiles: (files: File[]) => Promise<void>;
	addNativeCliFiles: (files: File[]) => Promise<void>;
	addImageFilesCb: (files: File[]) => Promise<void>;
	addLocalFilesCb: (files: File[]) => Promise<void>;
	addPathAttachmentCb: (a: {
		path: string;
		name: string;
		mode?: "inline" | "reference" | "lines" | "page" | "canvas";
		isDir?: boolean;
		lines?: { start: number; end: number };
		silent?: boolean;
	}) => void;
	restoreQueuedAttachments: (queuedAtts?: PromptAttachment[]) => PendingAttachment[];
	/** 当前附件归属会话的实时引用，供异步撤回回调校验是否已切会话。 */
	currentAttachSessionIdRef: RefObject<string>;
	clearAttachments: () => void;
	previewFiles: PreviewFile[] | null;
	setPreviewFiles: Dispatch<SetStateAction<PreviewFile[] | null>>;
	previewIndex: number;
	setPreviewIndex: Dispatch<SetStateAction<number>>;
	previewFile: PreviewFile | null;
	openFile: (path: string, name: string, startLine?: number, endLine?: number) => void;
	appDragOver: boolean;
	setAppDragOver: Dispatch<SetStateAction<boolean>>;
	appDragProps: {
		onDragOver: (e: ReactDragEvent<HTMLDivElement>) => void;
		onDragLeave: (e: ReactDragEvent<HTMLDivElement>) => void;
		onDrop: (e: ReactDragEvent<HTMLDivElement>) => void;
	};
}

/**
 * App 附件域：附件增删、图片/文件上传与进度、按会话草稿归属、队列撤回恢复与全局拖拽上传。
 * 所有行为与持久化语义保持与拆分前一致。
 */
export function useAppAttachments({
	chat,
	pushNotice,
	t,
	nativeCliActive,
	attachments,
	setAttachments,
	previewFiles,
	setPreviewFiles,
	previewIndex,
	setPreviewIndex,
	previewFile,
	openFile,
	appDragOver,
	setAppDragOver,
}: AppAttachmentsParams): AppAttachmentsResult {
	const chatUploadMaxMb = useAppField("chatUploadMaxMb");
	const preserveDraftAcrossConversations = chat.settings?.preserveDraftAcrossConversations ?? true;
	const preserveDraftAcrossRef = useRef(preserveDraftAcrossConversations);
	preserveDraftAcrossRef.current = preserveDraftAcrossConversations;
	const draftAttachmentsBySessionRef = useRef<Map<string, PendingAttachment[]>>(new Map());
	const currentAttachSessionId = chat.state?.sessionId ?? "";
	const currentAttachSessionIdRef = useRef(currentAttachSessionId);
	currentAttachSessionIdRef.current = currentAttachSessionId;
	const attachmentsRef = useRef(attachments);
	attachmentsRef.current = attachments;
	// 按发起时会话归属追加附件：仍在原会话或开启跨会话保留时写入当前态，已切走则写回原会话草稿缓存
	const appendAttachmentForSession = useCallback(
		(originSessionId: string | undefined, items: PendingAttachment[]) => {
			if (items.length === 0) return;
			const activeSessionId = currentAttachSessionIdRef.current;
			if (!originSessionId || preserveDraftAcrossRef.current || originSessionId === activeSessionId) {
				setAttachments((prev) => appendDraftAttachments(prev, items));
				return;
			}
			const prevDraft = draftAttachmentsBySessionRef.current.get(originSessionId) ?? [];
			draftAttachmentsBySessionRef.current.set(originSessionId, appendDraftAttachments(prevDraft, items));
		},
		[setAttachments],
	);
	const [attachmentProgress, setAttachmentProgress] = useState<Record<string, { name: string; percent?: number }>>({});
	const preparationId = useRef(0);
	const pasteImageId = useRef(0);
	const lastVisionWarn = useRef(0);
	const attachImage = useCallback(
		(img: ProcessedImage, targetSessionId?: string) => {
			const now = Date.now();
			if (chat.state?.model && !chat.state.model.vision) {
				if (now - lastVisionWarn.current > 10000) {
					lastVisionWarn.current = now;
					pushNotice("warning", t("imageNotSupported"));
				}
			}
			const key = `paste-${++pasteImageId.current}`;
			const nextAtt: PendingAttachment = {
				path: "",
				key,
				name: img.name,
				imageData: img.data,
				mimeType: img.mimeType,
			};
			appendAttachmentForSession(targetSessionId, [nextAtt]);
		},
		[appendAttachmentForSession, chat.state?.model, pushNotice, t],
	);
	const addImageFiles = useCallback(
		async (files: File[]) => {
			// 在异步处理图片前捕获所属会话，防止读取期间切会话导致附件串台
			const originSessionId = currentAttachSessionIdRef.current;
			for (const f of files) {
				if (f.size > chatUploadMaxMb * 1024 * 1024) {
					pushNotice("warning", t("fileTooLarge", { name: f.name, size: chatUploadMaxMb }));
					continue;
				}
				const id = String(++preparationId.current);
				setAttachmentProgress((prev) => ({ ...prev, [id]: { name: f.name } }));
				try {
					const img = await fileToProcessedImage(f);
					if (!img) pushNotice("error", t("imageLoadFailed", { name: f.name }));
					else attachImage(img, originSessionId);
				} catch {
					pushNotice("error", t("imageLoadFailed", { name: f.name }));
				} finally {
					setAttachmentProgress((prev) => {
						const next = { ...prev };
						delete next[id];
						return next;
					});
				}
			}
		},
		[attachImage, pushNotice, t, chatUploadMaxMb],
	);

	const MAX_UPLOAD_BYTES = chatUploadMaxMb * 1024 * 1024;
	const uploadId = useRef(0);
	const attachLocalFile = useCallback(
		async (f: File) => {
			if (f.size > MAX_UPLOAD_BYTES) {
				pushNotice("warning", t("fileTooLarge", { name: f.name, size: MAX_UPLOAD_BYTES / 1024 / 1024 }));
				return;
			}
			// 在异步读取文件前捕获所属会话，防止切换会话后追加到错误会话
			const originSessionId = currentAttachSessionIdRef.current;
			// 超过阈值的非图片文件不在选文件时转 base64，保留 File 引用并在点击发送前走 HTTP 二进制上传
			if (f.size > CHAT_HTTP_UPLOAD_THRESHOLD_BYTES) {
				const key = `upload-${++uploadId.current}`;
				appendAttachmentForSession(originSessionId, [
					{
						path: "",
						key,
						name: f.name,
						file: f,
						size: f.size,
						mimeType: f.type || undefined,
					},
				]);
				return;
			}
			const id = String(++preparationId.current);
			setAttachmentProgress((prev) => ({ ...prev, [id]: { name: f.name, percent: 0 } }));
			let base64: string;
			try {
				const dataUrl = await new Promise<string>((res, rej) => {
					const r = new FileReader();
					r.onprogress = (event) => {
						if (event.lengthComputable)
							setAttachmentProgress((prev) => ({
								...prev,
								[id]: { name: f.name, percent: Math.round((event.loaded / event.total) * 100) },
							}));
					};
					r.onload = () => res(r.result as string);
					r.onerror = () => rej(r.error ?? new Error("read failed"));
					r.onabort = () => rej(new Error("read aborted"));
					r.readAsDataURL(f);
				});
				base64 = dataUrl.replace(/^data:[^;]*;base64,/, "");
			} catch {
				pushNotice("error", t("fileLoadFailed", { name: f.name }));
				return;
			} finally {
				setAttachmentProgress((prev) => {
					const next = { ...prev };
					delete next[id];
					return next;
				});
			}
			const key = `upload-${++uploadId.current}`;
			appendAttachmentForSession(originSessionId, [
				{
					path: "",
					key,
					name: f.name,
					fileData: base64,
					size: f.size,
					mimeType: f.type || undefined,
				},
			]);
		},
		[MAX_UPLOAD_BYTES, appendAttachmentForSession, pushNotice, t],
	);
	const addLocalFiles = useCallback(
		async (files: File[]) => {
			for (const f of files) {
				if (isRasterImage(f.type)) {
					await addImageFiles([f]);
				} else {
					await attachLocalFile(f);
				}
			}
		},
		[addImageFiles, attachLocalFile],
	);

	const addNativeCliFiles = useCallback(
		async (files: File[]) => {
			const target = getComposerTarget();
			if (!target) {
				pushNotice("warning", t("nativeCliDisconnected"));
				return;
			}
			for (const file of files) {
				if (file.size > MAX_UPLOAD_BYTES) {
					pushNotice("warning", t("fileTooLarge", { name: file.name, size: chatUploadMaxMb }));
					continue;
				}
				try {
					if (file.size > CHAT_HTTP_UPLOAD_THRESHOLD_BYTES) {
						const uploaded = await uploadChatFile(file, { clientId: getClientId() });
						const latestTarget = getComposerTarget();
						if (
							!latestTarget ||
							!latestTarget.compose({
								attachments: [
									{
										path: "",
										name: uploaded.name || file.name,
										uploadPath: uploaded.uploadPath,
										size: uploaded.size,
										mimeType: file.type || undefined,
									},
								],
							})
						)
							pushNotice("error", t("fileUploadFailed", { error: file.name }));
						continue;
					}
					const fileData = await new Promise<string>((resolve, reject) => {
						const reader = new FileReader();
						reader.onload = () => resolve(String(reader.result).replace(/^data:[^;]*;base64,/, ""));
						reader.onerror = () => reject(reader.error);
						reader.onabort = () => reject(new Error("read aborted"));
						reader.readAsDataURL(file);
					});
					if (
						!target.compose({
							attachments: [{ path: "", name: file.name, fileData, size: file.size, mimeType: file.type || undefined }],
						})
					)
						pushNotice("error", t("fileLoadFailed", { name: file.name }));
				} catch {
					pushNotice("error", t("fileLoadFailed", { name: file.name }));
				}
			}
		},
		[MAX_UPLOAD_BYTES, chatUploadMaxMb, pushNotice, t],
	);
	useEffect(() => {
		const result = chat.nativeCliPasteResult;
		if (result && !result.ok) pushNotice("error", t("nativeCliPasteFailed", { error: result.error ?? "" }));
	}, [chat.nativeCliPasteResult, pushNotice, t]);

	const attach = useCallback(
		(
			path: string,
			name: string,
			mode: "inline" | "reference" | "lines" | "page" | "canvas",
			isDir = false,
			lines?: { start: number; end: number },
			silent = false,
		) => {
			if (nativeCliActive) {
				if (!composeToComposer({ attachments: [{ path, name, mode, isDir, ...(lines ? { lines } : {}) }] }))
					pushNotice("warning", t("nativeCliDisconnected"));
				return;
			}
			const key = `${path}|${mode}|${lines ? `${lines.start}-${lines.end}` : ""}`;
			setAttachments((prev) =>
				prev.some((a) => `${a.path}|${a.mode}|${a.lines ? `${a.lines.start}-${a.lines.end}` : ""}` === key)
					? prev
					: [...prev, { path, name, mode, isDir, ...(lines ? { lines } : {}) }],
			);
			const mention = mode === "page" || mode === "canvas" ? name : path;
			if (!silent && mention && !nativeCliActive) {
				insertTextAtCursor(`@${mention} `);
			}
		},
		[nativeCliActive, pushNotice, t, setAttachments],
	);
	const removeAttachment = useCallback(
		(pathOrKey: string) => {
			let removedName = "";
			setAttachments((prev) =>
				prev.filter((a) => {
					const compositeKey = `${a.path}|${a.mode}|${a.lines ? `${a.lines.start}-${a.lines.end}` : ""}`;
					const isHit = a.key
						? a.key === pathOrKey
						: a.mode === "conversation"
							? `conv|${a.conversationId ?? ""}|${a.sessionPath ?? ""}` === pathOrKey
							: compositeKey === pathOrKey || (!a.key && a.path === pathOrKey && !removedName);
					if (isHit && !removedName)
						removedName = a.mode === "page" || a.mode === "conversation" || a.mode === "canvas" ? a.name : a.path;
					return !isHit;
				}),
			);
			if (removedName) {
				removeMentionFromComposer(`@${removedName}`);
			}
		},
		[setAttachments],
	);

	const restoreQueuedAttachments = useCallback(
		(queuedAtts?: PromptAttachment[]): PendingAttachment[] => {
			if (!Array.isArray(queuedAtts) || queuedAtts.length === 0) return [];
			const out: PendingAttachment[] = [];
			for (const att of queuedAtts) {
				if (!att) continue;
				const anyAtt = att as PromptAttachment & { imageUrl?: string; uploadPath?: string };
				if (att.mode === "quote" && att.quote) {
					out.push({ path: "", name: "", mode: "quote", quote: att.quote, key: randomUuid() });
					continue;
				}
				if (att.imageData) {
					out.push({
						path: att.path || "",
						name: att.name || "image.png",
						imageData: att.imageData,
						mimeType: att.mimeType,
						size: att.size,
						key: randomUuid(),
					});
					continue;
				}
				if (att.fileData) {
					out.push({
						path: att.path || "",
						name: att.name || "file",
						fileData: att.fileData,
						mimeType: att.mimeType,
						size: att.size,
						key: randomUuid(),
					});
					continue;
				}
				const fetchableImageUrl = anyAtt.imageUrl;
				if (fetchableImageUrl) {
					// 异步拉取落盘图片转回 base64 缩略图，避免队列撤回后丢图；绑定发起时会话防止切会话串台
					const originSessionId = currentAttachSessionIdRef.current;
					const key = randomUuid();
					const imgName = att.name || "image.png";
					const imgMime = att.mimeType;
					void fetch(appResourceUrl(fetchableImageUrl))
						.then((res) => (res.ok ? res.blob() : null))
						.then((blob) => {
							if (!blob) return;
							const reader = new FileReader();
							reader.onload = () => {
								const dataUrl = String(reader.result || "");
								const idx = dataUrl.indexOf(",");
								if (idx < 0) return;
								appendAttachmentForSession(originSessionId, [
									{
										path: "",
										name: imgName,
										imageData: dataUrl.slice(idx + 1),
										mimeType: blob.type || imgMime,
										size: blob.size,
										key,
									},
								]);
							};
							reader.readAsDataURL(blob);
						})
						.catch(() => {});
					continue;
				}
				if (att.mode === "terminal" && att.terminalId) {
					out.push({
						path: att.path || "",
						name: att.name || att.terminalId,
						mode: "terminal",
						terminalId: att.terminalId,
						key: (att as PromptAttachment & { key?: string }).key || randomUuid(),
					});
					continue;
				}
				if (att.mode === "conversation" && (att.conversationId || att.sessionPath)) {
					out.push({
						path: att.path || "",
						name: att.name || att.conversationId || att.sessionPath || "",
						mode: "conversation",
						...(att.conversationId ? { conversationId: att.conversationId } : {}),
						...(att.sessionPath ? { sessionPath: att.sessionPath } : {}),
						key: (att as PromptAttachment & { key?: string }).key || randomUuid(),
					});
					continue;
				}
				if (anyAtt.uploadPath && !att.path) {
					out.push({
						path: "",
						uploadPath: anyAtt.uploadPath,
						name: att.name || anyAtt.uploadPath.split(/[\\/]/).pop() || "file",
						size: att.size,
						mimeType: att.mimeType,
						key: randomUuid(),
					});
					continue;
				}
				if (att.path) {
					out.push({
						path: att.path,
						name: att.name || att.path.split("/").pop() || "file",
						mode: att.mode,
						lines: att.lines,
						terminalId: att.terminalId,
						conversationId: att.conversationId,
						sessionPath: att.sessionPath,
						key: randomUuid(),
					});
				}
			}
			return out;
		},
		[appendAttachmentForSession],
	);
	const prevAttachSessionRef = useRef("");
	// 仅在当前会话稳定（未发生切换）时同步附件草稿，避免切会话瞬间把旧会话附件误写到新会话 key
	useEffect(() => {
		if (preserveDraftAcrossRef.current) return;
		const ownerSessionId = prevAttachSessionRef.current;
		if (!ownerSessionId || ownerSessionId !== currentAttachSessionIdRef.current) return;
		if (attachments.length > 0) draftAttachmentsBySessionRef.current.set(ownerSessionId, attachments);
		else draftAttachmentsBySessionRef.current.delete(ownerSessionId);
	}, [attachments]);
	const clearAttachments = useCallback(() => {
		if (currentAttachSessionId) draftAttachmentsBySessionRef.current.delete(currentAttachSessionId);
		setAttachments([]);
	}, [currentAttachSessionId, setAttachments]);
	useEffect(() => {
		const prevSessionId = prevAttachSessionRef.current;
		const step = advanceComposerSession(prevSessionId, currentAttachSessionId);
		if (!preserveDraftAcrossRef.current && prevSessionId && prevSessionId !== step.key) {
			if (attachmentsRef.current.length > 0) {
				draftAttachmentsBySessionRef.current.set(prevSessionId, attachmentsRef.current);
			} else {
				draftAttachmentsBySessionRef.current.delete(prevSessionId);
			}
		}
		prevAttachSessionRef.current = step.key;
		if (step.clear && !preserveDraftAcrossRef.current) {
			setAttachments(
				currentAttachSessionId ? (draftAttachmentsBySessionRef.current.get(currentAttachSessionId) ?? []) : [],
			);
		}
	}, [currentAttachSessionId, setAttachments]);
	const removeAttachmentCb = useCallback((pathOrKey: string) => removeAttachment(pathOrKey), [removeAttachment]);
	const annotateImageCb = useCallback(
		async (target: PendingAttachment, dataUrl: string) => {
			if (!dataUrl.startsWith("data:image/png;base64,")) throw new Error("Invalid annotated image");
			// 直接解码 base64 Data URL，避免发起本地内存请求
			const binary = atob(dataUrl.slice("data:image/png;base64,".length));
			const bytes = new Uint8Array(binary.length);
			for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
			const blob = new Blob([bytes], { type: "image/png" });
			const name = `${target.name.replace(/\.[^.]+$/, "").replace(/-annotated$/, "")}-annotated`;
			const processed = await fileToProcessedImage(new File([blob], `${name}.png`, { type: "image/png" }));
			if (!processed || processed.size > 2 * 1024 * 1024)
				throw new Error("Annotated image exceeds the attachment limit");
			const ext = processed.mimeType === "image/jpeg" ? "jpg" : processed.mimeType === "image/webp" ? "webp" : "png";
			const replacement: PendingAttachment = {
				path: "",
				name: `${name}.${ext}`,
				key: target.key || randomUuid(),
				imageData: processed.data,
				mimeType: processed.mimeType,
				size: processed.size,
			};
			setAttachments((prev) => prev.map((item) => (item === target ? replacement : item)));
		},
		[setAttachments],
	);
	const addImageFilesCb = addImageFiles;
	const addLocalFilesCb = addLocalFiles;
	const addPathAttachmentCb = useCallback(
		(a: {
			path: string;
			name: string;
			mode?: "inline" | "reference" | "lines" | "page" | "canvas";
			isDir?: boolean;
			lines?: { start: number; end: number };
			silent?: boolean;
		}) => attach(a.path, a.name, a.mode ?? "reference", a.isDir ?? false, a.lines, a.silent ?? false),
		[attach],
	);
	const onDragOver = useCallback(
		(e: ReactDragEvent<HTMLDivElement>) => {
			if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
			e.preventDefault();
			setAppDragOver(true);
		},
		[setAppDragOver],
	);
	const onDragLeave = useCallback(
		(e: ReactDragEvent<HTMLDivElement>) => {
			if (!e.currentTarget.contains(e.relatedTarget as Node)) setAppDragOver(false);
		},
		[setAppDragOver],
	);
	const onDrop = useCallback(
		(e: ReactDragEvent<HTMLDivElement>) => {
			setAppDragOver(false);
			if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
			e.preventDefault();
			const files = Array.from(e.dataTransfer?.files ?? []);
			if (files.length === 0) {
				pushNotice("warning", t("foldersNotSupported"));
				return;
			}
			if (nativeCliActive) {
				void addNativeCliFiles(files);
				return;
			}
			const images = files.filter((f) => isRasterImage(f.type));
			const others = files.filter((f) => !isRasterImage(f.type));
			if (images.length > 0) void addImageFiles(images);
			if (others.length > 0) void addLocalFiles(others);
		},
		[setAppDragOver, pushNotice, t, nativeCliActive, addNativeCliFiles, addImageFiles, addLocalFiles],
	);

	return {
		attach,
		removeAttachment,
		removeAttachmentCb,
		annotateImageCb,
		attachmentProgress,
		addImageFiles,
		addLocalFiles,
		addNativeCliFiles,
		addImageFilesCb,
		addLocalFilesCb,
		addPathAttachmentCb,
		restoreQueuedAttachments,
		currentAttachSessionIdRef,
		clearAttachments,
		previewFiles,
		setPreviewFiles,
		previewIndex,
		setPreviewIndex,
		previewFile,
		openFile,
		appDragOver,
		setAppDragOver,
		appDragProps: { onDragOver, onDragLeave, onDrop },
	};
}
