import { useLayoutEffect, useRef } from "react";
import type React from "react";
import { canRunFreeScrollAnchor, canRunPrependAnchor, type ChatScrollFsmState } from "../components/chat-scroll-fsm";
import {
	getElementVisualRect,
	userLayoutChangeGeneration,
	writeProgrammaticScrollTop,
} from "../components/scroll-viewport-controller";

/**
 * 用户自由浏览态（user-free）下的「阅读位置保护」：
 *
 * 流式收尾/工具卡自动折叠/工作区收起等都会让视口上方的内容高度骤减，
 * 而 user-free 态按设计绝不自动写 scrollTop，于是整屏内容被抬走（实测 320~354px 上跳）。
 * 本 Hook 在每次 commit 的 useLayoutEffect 里做**一次**同步补偿：
 * 记录视口中心处最小稳定块的位置，下次 commit 若该块内容坐标发生变化，
 * 就把 scrollTop 加回同样差值，使阅读位置在绘制前保持不动。
 *
 * 五条硬约束：
 * 1. 只在 user-free 生效，跟随链路（stick-bottom / pinned-reply-top）一律不碰；
 * 2. 差值用「内容坐标」计算 `(top2 - top1) + (st2 - st1)`，用户自身滚动会被恒等式自然抵消，
 *    不会与手势拉锯（纯滚动时差值为 0）；
 * 3. 与上拉前插补偿共享代数（prependNonce）：同一帧已由 usePrependAnchor 补偿过则跳过，避免双重补偿；
 * 4. 只有 scrollTop 未变时才补偿：scrollTop 变化说明本帧位移已由用户滚动或浏览器滚动锚定
 *    （`.messages.anchor-live`）处理过，再按内容坐标差写一次会双重补偿（实测位移放大到 2 倍）；
 * 5. 锚点下钻遇到内部滚动容器（overflow-y 非 visible）即停在容器盒子上：内层滚动只移动内容、
 *    不移动盒子，若锚进内层内容就会把内层滚动误补偿到外层（单测实测多写 20px）；
 * 6. 用户显式改布局（展开/收起长消息，见 `noteUserLayoutChange`）当帧不补偿：那是用户亲手点开的，
 *    应当原地长高把下方内容推下去；钉住视口中心锚点会把刚展开的长消息整块顶出视口（实测跳 1164px）。
 */

/** 阅读锚点快照 */
interface ReadingAnchorSnapshot {
	/** 锚点元素；被 React 重建后置空，改走文本签名回退 */
	node: HTMLElement | null;
	/** 所属消息 ID，用于失联回退时限定查找范围 */
	msgId: string | null;
	/** 文本签名，用于节点被重建后重新定位同一段落 */
	signature: string;
	/** 锚点顶边相对滚动容器顶边的偏移（px） */
	top: number;
	/** 采样时的 scrollTop */
	st: number;
	/** 采样时的上拉前插补偿代数 */
	prependNonce: number;
	/** 采样时的用户显式改布局代数（变化说明本帧是用户点展开/收起，不补偿） */
	userLayoutGen: number;
}

/** 下钻终止的块级元素：锚点精度到一个块即可，避免锚在会被文本更新重建的行内节点上 */
const LEAF_BLOCK_SELECTOR = "p,pre,h1,h2,h3,h4,h5,h6,figcaption,td,th,li,dt,dd,summary";

/**
 * 内层滚动容器判定：这类元素自身滚动只会移动内容，不会移动自身盒子。
 * 锚点必须停在容器盒子上，否则内层滚动（如工作小窗自动滚底）会被误判成外层内容位移，
 * 从而把内层滚动量错误补偿到外层 scrollTop（单测实测多写 20px）。
 * 单次 pickReadingAnchor 传入临时 cache 避免同帧对共同祖先重复调用 getComputedStyle，
 * 不跨帧永久缓存以防元素类名/样式动态切换后陈旧。
 */
function isInnerScrollContainer(el: HTMLElement, frameCache?: Map<HTMLElement, boolean>): boolean {
	const cached = frameCache?.get(el);
	if (cached !== undefined) return cached;
	const overflowY = getComputedStyle(el).overflowY;
	const result = overflowY !== "visible";
	frameCache?.set(el, result);
	return result;
}

/**
 * 向上查找位于 root 内部的最外层内层滚动容器：
 * 当消息本身被包在内层滚动容器（如 .work-cluster-scroll）中时，锚点必须提升到该容器盒子上，
 * 避免内层自动吸底导致内部消息上移被误判为外层内容塌陷。
 */
function findOutermostInnerScrollAncestor(
	node: HTMLElement,
	root: HTMLElement,
	frameCache?: Map<HTMLElement, boolean>,
): HTMLElement | null {
	let outermost: HTMLElement | null = null;
	let cur = node.parentElement;
	while (cur && cur !== root) {
		if (isInnerScrollContainer(cur, frameCache)) outermost = cur;
		cur = cur.parentElement;
	}
	return outermost;
}

/** 归一化文本签名（仅用于锚点节点失联后的回退定位） */
function signatureOf(node: HTMLElement): string {
	return (node.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
}

/**
 * 挑选阅读锚点：视口中心（真实阅读焦点）所在的最小稳定块。
 * 用中心而非顶边：塌陷发生在视口内部时顶边块不会移动，补偿量会恒为 0，
 * 只有锚在阅读焦点上才能把用户正在看的那一行钉住。
 * 先用二分在 `[data-msg-id]` 序列（DOM 顺序即视觉顺序）里定位焦点命中的消息，
 * 再自该消息向下逐层进入跨越焦点的子节点，直到命中块级元素。
 */
function pickReadingAnchor(el: HTMLDivElement): { node: HTMLElement; msgId: string | null } | null {
	const box = el.getBoundingClientRect();
	// 阅读焦点：视口纵向中心
	const focusY = box.top + box.height / 2;
	const rawMsgNodes = el.querySelectorAll<HTMLElement>("[data-msg-id]");
	// 将位于内层滚动容器（如 .work-cluster-scroll）内的消息折叠归并到最外层内层滚动容器盒子上，
	// 既避免锚进内层内容，又保证二分候选序列的垂直坐标单调递增。
	const candidates: HTMLElement[] = [];
	const innerScrollCache = new Map<HTMLElement, boolean>();
	let lastCandidate: HTMLElement | null = null;
	for (let i = 0; i < rawMsgNodes.length; i++) {
		const msg = rawMsgNodes[i];
		const host = findOutermostInnerScrollAncestor(msg, el, innerScrollCache) ?? msg;
		if (host !== lastCandidate) {
			candidates.push(host);
			lastCandidate = host;
		}
	}
	// 二分查找首个底边越过阅读焦点的候选节点，避免长会话里逐条读取 rect
	let lo = 0;
	let hi = candidates.length - 1;
	let hit = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		const r = getElementVisualRect(candidates[mid]);
		if (r.height <= 0 || r.bottom <= focusY + 1) lo = mid + 1;
		else {
			hit = mid;
			hi = mid - 1;
		}
	}
	if (hit < 0) return null;
	const host = candidates[hit];
	let node: HTMLElement = host;
	// 宿主本身已是内层滚动容器时直接停在容器盒子上，禁止向下钻入内层内容
	if (!isInnerScrollContainer(node)) {
		for (let depth = 0; depth < 12 && !node.matches(LEAF_BLOCK_SELECTOR); depth++) {
			let spanning: HTMLElement | null = null;
			let next: HTMLElement | null = null;
			for (let i = 0; i < node.children.length; i++) {
				const child = node.children[i];
				if (!(child instanceof HTMLElement)) continue;
				const r = getElementVisualRect(child);
				if (r.height <= 0) continue;
				if (r.top <= focusY + 0.5 && r.bottom > focusY + 0.5) {
					spanning = child;
					break;
				}
				if (r.top > focusY + 0.5) {
					next = child;
					break;
				}
			}
			// 焦点落在间隙里时退化为「间隙之后第一个有高度的子节点」
			const pick = spanning ?? next;
			if (!pick) break;
			node = pick;
			// 进入内层滚动容器即停：容器自身滚动只移动内容，锚在盒子上才能区分「内层滚动」与「外层塌陷」
			if (isInnerScrollContainer(pick)) break;
		}
	}
	return { node, msgId: host.dataset.msgId ?? null };
}

/** 锚点节点被 React 重建时，按文本签名在其所属消息范围内找回同一段落（要求签名完全相等，避免错锚引发跳变） */
function findAnchorBySignature(el: HTMLDivElement, msgId: string | null, signature: string): HTMLElement | null {
	if (!signature) return null;
	let scope: HTMLElement = el;
	if (msgId) {
		try {
			scope = el.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(msgId)}"]`) ?? el;
		} catch {
			scope = el;
		}
	}
	const candidates: HTMLElement[] = scope.matches(LEAF_BLOCK_SELECTOR) ? [scope] : [];
	const nodes = scope.querySelectorAll<HTMLElement>(LEAF_BLOCK_SELECTOR);
	for (let i = 0; i < nodes.length; i++) candidates.push(nodes[i]);
	for (const node of candidates) {
		if (findOutermostInnerScrollAncestor(node, el)) continue;
		if (node.getBoundingClientRect().height <= 0) continue;
		if (signatureOf(node) === signature) return node;
	}
	return null;
}

export function useFreeScrollAnchor(opts: {
	scrollRef: React.RefObject<HTMLDivElement | null>;
	/** 是否处于用户自由浏览态（只读镜像）；仅此态做补偿 */
	escapedRef: Readonly<{ current: boolean }>;
	/** 可选统一状态机引用：传入时以单源互斥阶段判定取代布尔镜像 */
	fsmRef?: Readonly<{ current: ChatScrollFsmState }>;
	/** 与 useChatScroll 共享的程序化滚动宽限 ref */
	progUntilRef?: React.MutableRefObject<number>;
	/** 用户触摸中不做补偿：等手势结束后由下一次 commit 一次性对齐 */
	touchingRef?: React.MutableRefObject<boolean>;
	/** 会话/预览切换键：变化时丢弃旧锚点，避免跨会话误补偿 */
	resetKey?: string;
	/** 上拉前插补偿代数：变化说明同帧已由 usePrependAnchor 补偿，本次跳过 */
	prependNonceRef?: React.MutableRefObject<number>;
}): void {
	const snapRef = useRef<ReadingAnchorSnapshot | null>(null);
	const resetKeyRef = useRef(opts.resetKey ?? "");

	// 无依赖数组：每次 commit 都在绘制前跑一次（必须覆盖任意内容高度变化，不能收窄依赖）
	useLayoutEffect(() => {
		const resetKey = opts.resetKey ?? "";
		if (resetKey !== resetKeyRef.current) {
			resetKeyRef.current = resetKey;
			snapRef.current = null;
		}
		// 非自由浏览态（流式吸底 / 顶部钉住）无需采样与补偿，O(1) 早退，避免每帧读取几何与样式；
		// 有 fsmRef 时复用单源互斥阶段判定，无 fsmRef 时兼容旧的 escapedRef 布尔镜像
		const fsm = opts.fsmRef?.current;
		const canAnchor = fsm ? canRunFreeScrollAnchor(fsm.mode) || canRunPrependAnchor(fsm.mode) : opts.escapedRef.current;
		if (!canAnchor) {
			snapRef.current = null;
			return;
		}
		const el = opts.scrollRef.current;
		if (!el) {
			snapRef.current = null;
			return;
		}
		const prev = snapRef.current;
		const prependNonce = opts.prependNonceRef?.current ?? 0;
		const userLayoutGen = userLayoutChangeGeneration();
		const touching = opts.touchingRef?.current ?? false;
		const cTop = el.getBoundingClientRect().top;
		const stBefore = el.scrollTop;

		// 先一次性完成所有几何读取与下一帧锚点采样，最后才写 scrollTop；
		// 写完 scrollTop 后不再同帧做全量 querySelectorAll + 逐祖先 getComputedStyle。
		let node: HTMLElement | null = null;
		let msgId: string | null = null;
		let signature = "";
		let anchorTop = 0;
		let appliedDelta = 0;

		// 不能用 scrollHeight 是否变化当作「无需补偿」的快速路径：上下两块此消彼长时总高度不变，
		// 但锚点的内容坐标已经移动，只有实测锚点位置才能判定。
		if (prev && prev.prependNonce === prependNonce && prev.userLayoutGen === userLayoutGen && !touching) {
			const prevNode =
				prev.node && prev.node.isConnected ? prev.node : findAnchorBySignature(el, prev.msgId, prev.signature);
			if (prevNode) {
				const r = prevNode.getBoundingClientRect();
				// scrollTop 已变：本帧位移来自用户自身滚动，或浏览器滚动锚定已先补偿过（anchor-live），
				// 此时再按内容坐标差写一次就是双重补偿；跳过并重新采样，交给真正处理它的那一方。
				if (r.height > 0 && Math.abs(stBefore - prev.st) < 1) {
					const topNow = r.top - cTop;
					// 内容坐标变化量：用户自身滚动被 (st2 - st1) 抵消，只补偿内容塌陷/增长
					const delta = topNow - prev.top + (stBefore - prev.st);
					if (Math.abs(delta) >= 1) {
						appliedDelta = writeProgrammaticScrollTop(el, opts.progUntilRef, { delta }) - stBefore;
					}
					// 视觉位置已被补偿钉住，沿用原锚点节点并刷新文本签名，避免原地文本更新后回退定位失配
					node = prevNode;
					msgId = prev.msgId;
					signature = signatureOf(prevNode);
					anchorTop = topNow - appliedDelta;
				}
			}
		}

		if (!node) {
			const picked = pickReadingAnchor(el);
			if (!picked) {
				snapRef.current = null;
				return;
			}
			node = picked.node;
			msgId = picked.msgId;
			const r = node.getBoundingClientRect();
			anchorTop = r.top - cTop;
			signature = signatureOf(node);
		}

		snapRef.current = {
			node,
			msgId,
			signature,
			top: anchorTop,
			st: stBefore + appliedDelta,
			prependNonce,
			userLayoutGen,
		};
	});
}
