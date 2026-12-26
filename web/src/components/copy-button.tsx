import { memo, useEffect, useRef, useState } from "react";
import { FiAlertCircle, FiCheck, FiCopy } from "react-icons/fi";
import { useT } from "../i18n";
import { useCopyFeedback } from "../use-copy-feedback";

export const CopyButton = memo(function CopyButton({ text }: { text: string }) {
	const t = useT();
	const { copied, copy } = useCopyFeedback({ duration: 1200 });
	const [failed, setFailed] = useState(false);
	const failTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (failTimerRef.current !== null) clearTimeout(failTimerRef.current);
		};
	}, []);

	if (!text) return null;

	const handleCopy = async () => {
		let ok = false;
		try {
			ok = await copy(text);
		} catch {
			ok = false;
		}
		if (failTimerRef.current !== null) {
			clearTimeout(failTimerRef.current);
			failTimerRef.current = null;
		}
		if (ok) {
			setFailed(false);
			return;
		}
		// 复制失败短暂展示失败态，避免点击后静默无反馈
		setFailed(true);
		failTimerRef.current = setTimeout(() => {
			setFailed(false);
			failTimerRef.current = null;
		}, 1800);
	};

	return (
		<button
			type="button"
			className="copy-btn"
			title={failed ? t("copyFailed") : t("copy")}
			style={failed ? { color: "var(--red)" } : undefined}
			onClick={() => void handleCopy()}
		>
			{failed ? <FiAlertCircle /> : copied ? <FiCheck /> : <FiCopy />}
		</button>
	);
});
