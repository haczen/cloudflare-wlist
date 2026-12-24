import { useEffect, useRef, useState } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import { CheckIcon, CloseIcon, CopyIcon, SpinnerIcon } from "~/components/icons";
import { getMarkdownDoc, type DocName } from "~/lib/docs";

marked.setOptions({ gfm: true, breaks: true });

const DOC_TITLES: Record<DocName, string> = {
	"api.md": "完整接口文档",
	"workers-assets.md": "Workers 静态资源盘",
};

export function DocDialog({
	doc,
	onClose,
}: {
	doc: DocName;
	onClose: () => void;
}) {
	const raw = getMarkdownDoc(doc);
	const [html, setHtml] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const containerRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const handler = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		window.addEventListener("keydown", handler);
		return () => window.removeEventListener("keydown", handler);
	}, [onClose]);

	useEffect(() => {
		let cancelled = false;
		setHtml(null);
		(async () => {
			try {
				const rendered = await marked.parse(raw);
				if (!cancelled) {
					// marked 不净化原始 HTML：文档内容也走一遍 DOMPurify
					setHtml(
						typeof rendered === "string"
							? DOMPurify.sanitize(rendered)
							: ""
					);
				}
			} catch (err) {
				if (!cancelled) {
					setError(err instanceof Error ? err.message : "文档解析失败");
				}
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [raw]);

	useEffect(() => {
		if (!html || !containerRef.current) return;
		containerRef.current.querySelectorAll("pre code").forEach((block) => {
			try {
				hljs.highlightElement(block as HTMLElement);
			} catch {
				// 忽略不支持的语言
			}
		});
	}, [html]);

	const copyDoc = async () => {
		try {
			await navigator.clipboard.writeText(raw);
			setError(null);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 2000);
		} catch {
			setError("复制失败，请选中文本手动复制。");
		}
	};

	return (
		<div
			className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
			onClick={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<div className="flex h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl dark:bg-zinc-900">
				<div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-5 py-3.5 dark:border-zinc-800">
					<h3 className="min-w-0 truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">
						{DOC_TITLES[doc]}
					</h3>
					<div className="flex shrink-0 items-center gap-2">
						<button
							type="button"
							className="btn-outline min-h-10"
							onClick={() => void copyDoc()}
						>
							{copied ? <CheckIcon className="h-4 w-4" /> : <CopyIcon className="h-4 w-4" />}
							{copied ? "已复制" : "复制 Markdown"}
						</button>
						<button type="button" className="btn-ghost !px-1.5" onClick={onClose} aria-label="关闭">
							<CloseIcon className="h-4 w-4" />
						</button>
					</div>
				</div>
				<div className="min-h-0 flex-1 overflow-auto px-5 py-4 sm:px-7">
					{error && (
						<p role="alert" className="rounded-xl bg-red-50 p-4 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
							{error}
						</p>
					)}
					{html === null ? (
						<div className="flex items-center justify-center gap-2 py-16 text-sm text-zinc-500">
							<SpinnerIcon className="h-5 w-5 animate-spin" /> 正在加载…
						</div>
					) : (
						<div
							ref={containerRef}
							className="markdown-body"
							dangerouslySetInnerHTML={{ __html: html }}
						/>
					)}
				</div>
			</div>
		</div>
	);
}
