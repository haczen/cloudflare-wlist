/**
 * 首次访问欢迎弹窗
 * - 仅首次访问展示：localStorage 存在 wlist-welcomed 即渲染 null（访问包 try/catch）
 * - 关闭方式：点“开始使用”、点背景遮罩、按 Esc；关闭时写入标记
 * - 入场动画 keyframes 前缀 wlistwelcome-，适配深色模式
 */
import { useEffect, useState } from "react";
import { CloseIcon, FolderIcon, ShareIcon, UploadIcon } from "~/components/icons";

const WELCOMED_KEY = "wlist-welcomed";

const STYLE = `
@keyframes wlistwelcome-fade {
	from { opacity: 0; }
	to { opacity: 1; }
}
@keyframes wlistwelcome-pop {
	from { opacity: 0; transform: scale(0.9) translateY(10px); }
	to { opacity: 1; transform: scale(1) translateY(0); }
}
.wlistwelcome-fade { animation: wlistwelcome-fade 0.25s ease-out 1 both; }
.wlistwelcome-pop { animation: wlistwelcome-pop 0.35s cubic-bezier(0.34, 1.4, 0.64, 1) 1 both; }
@media (prefers-reduced-motion: reduce) {
	.wlistwelcome-fade,
	.wlistwelcome-pop {
		animation: none !important;
	}
}
`;

/** 是否已欢迎过（localStorage 不可用时按未欢迎处理） */
function hasWelcomed(): boolean {
	try {
		return window.localStorage.getItem(WELCOMED_KEY) !== null;
	} catch {
		return false;
	}
}

/** 三条快速上手提示 */
const TIPS = [
	{ icon: UploadIcon, title: "上传文件", text: "拖拽文件到页面，或使用上传按钮" },
	{ icon: FolderIcon, title: "统一管理", text: "在一个页面浏览多个网盘目录" },
	{ icon: ShareIcon, title: "便捷分享", text: "为文件创建链接，轻松分享给他人" },
];

export default function WelcomeDialog({
	siteTitle,
	announcement,
}: {
	siteTitle: string;
	announcement?: string;
}) {
	const [open, setOpen] = useState<boolean>(() => !hasWelcomed());
	// SSR 读不到 localStorage：首访判定只能在客户端做。
	// 服务端直接渲染弹窗的话，回访用户会先看到欢迎弹窗、水合后才消失（闪一下）。
	const [mounted, setMounted] = useState(false);
	useEffect(() => setMounted(true), []);

	const dismiss = (): void => {
		setOpen(false);
		try {
			window.localStorage.setItem(WELCOMED_KEY, "1");
		} catch {
			// localStorage 不可用就只关弹窗，下次再欢迎一次也无妨
		}
	};

	// Esc 关闭
	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent): void => {
			if (e.key === "Escape") dismiss();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [open]);

	if (!mounted || !open) return null;

	return (
		<div className="fixed inset-0 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="welcome-title">
			<style>{STYLE}</style>

			{/* 背景遮罩 */}
			<div
				className="wlistwelcome-fade absolute inset-0 bg-zinc-950/45 backdrop-blur-sm"
				onClick={dismiss}
				aria-hidden="true"
			/>

			{/* 卡片 */}
			<div className="wlistwelcome-pop relative max-h-[calc(100dvh-2rem)] w-full max-w-lg overflow-y-auto rounded-2xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-700 dark:bg-zinc-900">
				<div className="h-1 bg-accent-500" />
				<div className="flex items-center justify-between border-b border-zinc-200 px-5 py-3.5 dark:border-zinc-800 sm:px-6">
					<div className="flex min-w-0 items-center gap-3">
						<img src="/favicon.svg" alt="" className="h-9 w-9 shrink-0" />
						<div className="min-w-0">
							<p className="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-100">{siteTitle}</p>
							<p className="text-xs text-zinc-500 dark:text-zinc-400">文件存储与分享</p>
						</div>
					</div>
					<button type="button" className="btn-ghost min-h-11 min-w-11 !px-0" onClick={dismiss} aria-label="关闭欢迎提示">
						<CloseIcon className="h-4 w-4" />
					</button>
				</div>

				<div className="px-5 pb-5 pt-6 sm:px-6 sm:pb-6 sm:pt-7">
					<p className="text-xs font-semibold tracking-wide text-accent-700 dark:text-accent-300">欢迎使用</p>
					<h2 id="welcome-title" className="mt-2 text-2xl font-bold tracking-tight text-zinc-900 dark:text-zinc-50">
						欢迎来到 {siteTitle}
					</h2>
					<p className="mt-2 text-sm leading-6 text-zinc-600 dark:text-zinc-400">
						上传、整理和分享文件，从这里轻松开始。
					</p>

					{/* 公告 */}
					{announcement !== undefined && announcement !== "" && (
						<blockquote className="mt-5 rounded-xl border border-accent-100 bg-accent-50 px-4 py-3 text-sm leading-relaxed text-zinc-700 dark:border-accent-900 dark:bg-accent-950/60 dark:text-zinc-300">
							{announcement}
						</blockquote>
					)}

					{/* 快速上手 */}
					<ul className="mt-5 divide-y divide-zinc-100 rounded-xl border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800">
						{TIPS.map(({ icon: Icon, title, text }) => (
							<li key={title} className="flex items-center gap-3 px-3.5 py-3">
								<span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-accent-50 text-accent-700 dark:bg-accent-950 dark:text-accent-300">
									<Icon className="h-5 w-5" />
								</span>
								<span className="min-w-0">
									<span className="block text-sm font-medium text-zinc-800 dark:text-zinc-200">{title}</span>
									<span className="mt-0.5 block text-xs leading-5 text-zinc-500 dark:text-zinc-400">{text}</span>
								</span>
							</li>
						))}
					</ul>

					<button
						type="button"
						onClick={dismiss}
						className="btn-primary mt-5 min-h-11 w-full justify-center"
					>
						进入文件列表
					</button>
				</div>
			</div>
		</div>
	);
}
