import { createElement, type ReactNode } from "react";

export function splitCodeLines(node: ReactNode): ReactNode[][] {
	const walk = (n: ReactNode): ReactNode[][] => {
		if (typeof n === "string" || typeof n === "number") {
			const text = String(n);
			return text === "" ? [[]] : text.split("\n").map((p) => (p === "" ? [] : [p]));
		}
		if (Array.isArray(n)) {
			let out: ReactNode[][] = [];
			for (const child of n) {
				const sub = walk(child);
				if (out.length === 0) {
					out = sub;
				} else {
					const head = sub[0] ?? [];
					out[out.length - 1].push(...head);
					out.push(...sub.slice(1));
				}
			}
			return out;
		}
		if (n && typeof n === "object" && "props" in n) {
			const el = n as { type: unknown; props?: { children?: ReactNode } };
			const kids = el.props?.children;
			const rest = { ...el.props, children: undefined };
			const sub = kids == null ? ([] as ReactNode[][]) : walk(kids);
			// 无 children 的空元素不产生节点，保持空行数组语义
			if (sub.length === 0) return [[]];
			// 跨行 token span 拆出的空行分段不能生成空元素，否则高亮层该行没有文本节点会高度塌缩
			return sub.map((seg) => (seg.length === 0 ? [] : [createElement(el.type as never, rest, ...seg)]));
		}
		return [[n]];
	};

	const result = walk(node);
	if (result.length > 1 && result[result.length - 1].length === 0) result.pop();
	return result;
}
