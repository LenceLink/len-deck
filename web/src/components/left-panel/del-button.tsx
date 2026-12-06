import type { Dispatch, ReactNode, SetStateAction } from "react";
import { FiCheck, FiTrash2 } from "react-icons/fi";

/** 删除按钮渲染器签名（LeftPanel 及其子行组件共用） */
export type DelButton = (
	key: string,
	hint: string,
	confirmHint: string,
	onConfirm: () => void,
	icon?: ReactNode,
	requiresConfirmation?: boolean,
) => ReactNode;

/**
 * 生成「删除按钮」渲染器：首次点击进入二次确认，再次点击才执行。
 * 纯结构抽离：className、事件与原 LeftPanel 内 delButton 逐字一致，仅把 confirmDel 状态改为入参。
 */
export function makeDelButton(
	confirmDel: string | null,
	setConfirmDel: Dispatch<SetStateAction<string | null>>,
): DelButton {
	return (key, hint, confirmHint, onConfirm, icon, requiresConfirmation = true) => {
		const armed = confirmDel === key;
		return (
			<button
				type="button"
				className={`lp-del ${armed ? "confirm" : ""}`}
				title={armed ? confirmHint : hint}
				onClick={(e) => {
					e.stopPropagation();
					if (!requiresConfirmation || armed) {
						setConfirmDel(null);
						onConfirm();
					} else {
						setConfirmDel(key);
					}
				}}
			>
				{armed ? <FiCheck /> : (icon ?? <FiTrash2 />)}
			</button>
		);
	};
}
