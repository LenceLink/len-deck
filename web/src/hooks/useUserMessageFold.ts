import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";

/**
 * 用户长消息折叠：正文实际高度超过阈值（默认 220px）时默认折叠。
 * 正式消息（MessageContentBlock）与排队/插队气泡（QueuedMessage）共用同一份判定，
 * 保证同一段文字在「队列里」和「真正下发后」折叠行为一致。
 */
export interface UserMessageFold {
	/** 挂到只包正文的容器上：引用卡 / 附件 / 图片不参与测量与折叠。 */
	ref: RefObject<HTMLDivElement | null>;
	/** 正文是否超过阈值。 */
	long: boolean;
	/** 用户是否手动展开。 */
	expanded: boolean;
	/** 当前应呈现折叠态（限高 + 渐隐）。 */
	folded: boolean;
	/** 首帧尚未测出高度时的限高，避免长消息先全展开再同帧折叠导致高度骤缩。 */
	clamped: boolean;
	/** 展开 / 收起。 */
	toggle: () => void;
}

export function useUserMessageFold(
	text: string | undefined,
	opts?: { searchActive?: boolean; threshold?: number },
): UserMessageFold {
	const threshold = opts?.threshold ?? 220;
	const searchActive = opts?.searchActive === true;
	const [expanded, setExpanded] = useState(false);
	const ref = useRef<HTMLDivElement | null>(null);
	const [long, setLong] = useState(false);
	useLayoutEffect(() => {
		if (text && ref.current) setLong(ref.current.scrollHeight > threshold);
		else setLong(false);
	}, [text, threshold]);
	const toggle = useCallback(() => setExpanded((prev) => !prev), []);
	return {
		ref,
		long,
		expanded,
		folded: long && !expanded && !searchActive,
		clamped: !long && !expanded && !searchActive,
		toggle,
	};
}
