import { useState } from "react";
import { data, Link, useRevalidator } from "react-router";
import type { Route } from "./+types/settings.api";
import { requireAuth } from "~/lib/auth";
import { listApiKeys, type ApiKeyInfo } from "~/lib/api-keys";
import { initDatabase } from "~/lib/storage";
import { getVisibleFolders } from "~/lib/folders";
import { apiFileUrl } from "~/lib/api-path";
import { toPublicUser } from "~/lib/users";
import { ConfirmDialog, LoginDialog } from "~/components/dialogs";
import { CodeIcon, HomeIcon, SpinnerIcon, TrashIcon } from "~/components/icons";
import { DocDialog } from "~/components/DocDialog";

export function meta({ data: loaderData }: Route.MetaArgs) {
	return [{ title: `API 管理 - ${loaderData?.siteTitle || "WList"}` }];
}

export async function loader({ request, context }: Route.LoaderArgs) {
	const db = context.cloudflare.env.DB;
	await initDatabase(db);
	const { user } = await requireAuth(request, db);
	const [apiKeys, folders] = await Promise.all([
		user ? listApiKeys(db, user.id) : Promise.resolve([]),
		user ? getVisibleFolders(db, user) : Promise.resolve([]),
	]);
	return data({
		siteTitle: context.cloudflare.env.SITE_TITLE || "WList",
		baseUrl: new URL(request.url).origin,
		user: user ? toPublicUser(user) : null,
		apiKeys,
		folders: folders.map((folder) => ({
			id: folder.id,
			name: folder.name,
			mode: folder.mode,
			storageId: folder.storageId,
			storagePath: folder.storagePath,
		})),
	}, { headers: { "Cache-Control": "no-store" } });
}

const endpoints = [
	["GET", "/api/folders", "目录列表", "可见目录"],
	["GET", "/api/files/{storageId}/{path}?action=list", "文件列表", "目录浏览权限"],
	["PUT", "/api/files/{storageId}/{path}", "上传文件", "目录上传权限"],
	["GET", "/api/files/{storageId}/{path}?action=download", "下载文件 / Range 续传", "目录下载权限"],
	["GET", "/api/files/{storageId}/{path}?action=manifest", "Workers 静态资源盘分片清单", "目录下载权限"],
	["POST", "/api/files/{storageId}/{path}?action=rename", "重命名文件", "管理员"],
	["POST", "/api/files/{storageId}/{path}?action=move", "移动文件", "管理员"],
	["DELETE", "/api/files/{storageId}/{path}", "删除文件", "管理员"],
	["POST", "/api/folders", "新建目录", "父目录上传权限；顶层需管理员"],
	["GET", "/api/pool?folderId={id}", "聚合盘文件列表", "目录浏览权限"],
	["GET", "/api/pool/{fileId}?download=1", "聚合盘下载", "目录下载权限"],
	["POST", "/api/shares", "创建分享链接", "管理员"],
	["GET", "/api/me", "当前账号", "已登录"],
];

export default function ApiSettings({ loaderData }: Route.ComponentProps) {
	const { user, apiKeys, baseUrl, siteTitle, folders } = loaderData;
	const revalidator = useRevalidator();
	const [showLogin, setShowLogin] = useState(false);
	const [name, setName] = useState("");
	const [expiresAt, setExpiresAt] = useState("");
	const [creating, setCreating] = useState(false);
	const [created, setCreated] = useState<{ apiKey: ApiKeyInfo; token: string } | null>(null);
	const [revoking, setRevoking] = useState<ApiKeyInfo | null>(null);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [selectedFolderId, setSelectedFolderId] = useState("");
	const [sample, setSample] = useState("list");
	const [openDoc, setOpenDoc] = useState<"api.md" | "workers-assets.md" | null>(null);
	const folder = folders.find((entry) => String(entry.id) === selectedFolderId) || folders[0];
	const filePath = [folder?.storagePath, "example.txt"].filter(Boolean).join("/");
	const fileUrl = `${baseUrl}${apiFileUrl(folder?.storageId ?? 1, filePath)}`;
	const listUrl = folder?.mode === "pool"
		? `${baseUrl}/api/pool?folderId=${folder.id}`
		: folder
			? `${baseUrl}${apiFileUrl(folder.storageId, `${folder.storagePath}/`, { action: "list" })}`
			: `${baseUrl}/api/folders`;
	const authorization = '-H "Authorization: Bearer YOUR_API_KEY"';
	const examples: Record<string, string> = {
		list: `curl ${authorization} "${listUrl}"`,
		upload: folder?.mode === "pool"
			? `curl ${authorization} -H "Content-Type: application/json" -d '{"folderId":${folder.id},"name":"example.txt","content":"Hello WList"}' "${baseUrl}/api/pool?action=text"`
			: `curl -X PUT ${authorization} -H "Content-Type: application/octet-stream" --data-binary @example.txt "${fileUrl}"`,
		download: folder?.mode === "pool"
			? `curl ${authorization} "${baseUrl}/api/pool/FILE_ID?download=1" -o example.txt`
			: `curl ${authorization} "${fileUrl}?action=download" -o example.txt`,
	};

	const copyText = async (text: string, message: string) => {
		setError("");
		try {
			await navigator.clipboard.writeText(text);
			setNotice(message);
		} catch {
			setError("复制失败，请选中文本手动复制。");
		}
	};

	const createKey = async (event: React.FormEvent) => {
		event.preventDefault();
		setCreating(true);
		setError("");
		setNotice("");
		try {
			const response = await fetch("/api/keys", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name, expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null }),
			});
			const result = await response.json() as { apiKey?: ApiKeyInfo; token?: string; error?: string };
			if (!response.ok || !result.apiKey || !result.token) {
				throw new Error(result.error || "创建 API 密钥失败");
			}
			setCreated({ apiKey: result.apiKey, token: result.token });
			setName("");
			setExpiresAt("");
			await revalidator.revalidate();
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : "创建 API 密钥失败");
		} finally {
			setCreating(false);
		}
	};

	const revokeKey = async () => {
		if (!revoking) return;
		setError("");
		try {
			const response = await fetch(`/api/keys?id=${encodeURIComponent(revoking.id)}`, { method: "DELETE" });
			const result = await response.json() as { error?: string };
			if (!response.ok) throw new Error(result.error || "撤销密钥失败");
			if (created?.apiKey.id === revoking.id) setCreated(null);
			setNotice(`已撤销密钥「${revoking.name}」`);
			await revalidator.revalidate();
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : "撤销密钥失败");
		}
	};

	return (
		<div className="min-h-dvh bg-zinc-50 text-zinc-800 dark:bg-zinc-950 dark:text-zinc-200">
			<header className="border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900">
				<div className="mx-auto flex max-w-6xl items-center justify-between gap-4 px-4 py-4 sm:px-6">
					<Link to="/" className="flex min-w-0 items-center gap-2 font-semibold">
						<img src="/favicon.svg" alt="" className="h-8 w-8" />
						<span className="truncate">{siteTitle}</span>
					</Link>
					<Link to="/" className="btn-outline min-h-11"><HomeIcon />返回文件</Link>
				</div>
			</header>
			<main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
				<div className="flex flex-wrap items-start justify-between gap-4">
					<div>
						<h1 className="flex items-center gap-3 text-2xl font-bold sm:text-3xl">
							<CodeIcon className="h-8 w-8 text-accent-600" />API 管理
						</h1>
						<p className="mt-2 text-sm leading-6 text-zinc-600 dark:text-zinc-400">
							通过脚本或其他应用浏览目录、上传下载文件和管理分享。
						</p>
					</div>
					<button type="button" onClick={() => setOpenDoc("api.md")} className="btn-outline min-h-11">完整接口文档</button>
				</div>
				{error && <p role="alert" className="rounded-xl bg-red-50 p-4 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">{error}</p>}
				{notice && <p role="status" className="rounded-xl bg-accent-50 p-4 text-sm text-accent-800 dark:bg-accent-950 dark:text-accent-200">{notice}</p>}
				<div className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
					<section className="min-w-0 rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900 sm:p-6">
						<h2 className="text-lg font-semibold">API 密钥</h2>
						<p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">密钥继承当前账号权限，可设置有效期并随时撤销。</p>
						{user ? (
							<>
								<p className="mt-3 text-sm">当前账号：<strong>{user.displayName || user.username}</strong> · {user.role === "admin" ? "管理员权限" : "账号已获授权的目录权限"}</p>
								{created && (
									<div className="mt-4 rounded-xl border border-accent-200 bg-accent-50 p-4 dark:border-accent-800 dark:bg-accent-950">
										<label htmlFor="created-api-token" className="text-sm font-semibold">新密钥只显示这一次，请复制保存</label>
										<input id="created-api-token" readOnly value={created.token} className="input mt-3 font-mono text-xs" />
										<button type="button" className="btn-outline mt-3 min-h-11" onClick={() => void copyText(created.token, "密钥已复制")}>复制密钥</button>
										<button type="button" className="btn-ghost ml-2 min-h-11" onClick={() => setCreated(null)}>已保存，隐藏密钥</button>
									</div>
								)}
								<form onSubmit={createKey} className="mt-5 space-y-4">
									<div>
										<label htmlFor="api-key-name" className="mb-2 block text-sm font-medium">密钥名称</label>
										<input id="api-key-name" className="input min-h-11" placeholder="例如：自动备份脚本" maxLength={64} value={name} onChange={(event) => setName(event.target.value)} required />
									</div>
									<div>
										<label htmlFor="api-key-expiry" className="mb-2 block text-sm font-medium">过期时间 <span className="font-normal text-zinc-500">（可选，留空永不过期）</span></label>
										<input id="api-key-expiry" type="datetime-local" className="input min-h-11" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} />
									</div>
									<button type="submit" className="btn-primary min-h-11" disabled={creating || !name.trim() || created !== null || apiKeys.length >= 20}>
										{creating && <SpinnerIcon className="h-4 w-4 animate-spin" />}{creating ? "创建中…" : "创建密钥"}
									</button>
									<p className="text-xs leading-5 text-zinc-500">每个账号最多 20 个密钥。创建新密钥前，请先保存并隐藏上一次生成的密钥。</p>
								</form>
								<div className="mt-6 border-t border-zinc-200 pt-5 dark:border-zinc-800">
									<h3 className="text-sm font-semibold">已有密钥（{apiKeys.length}/20）</h3>
									{apiKeys.length === 0 ? (
										<p className="mt-3 rounded-xl bg-zinc-50 p-4 text-sm text-zinc-500 dark:bg-zinc-950">还没有密钥，创建后即可在脚本中调用接口。</p>
									) : (
										<ul className="mt-3 divide-y divide-zinc-200 dark:divide-zinc-800">
											{apiKeys.map((key) => (
												<li key={key.id} className="flex min-w-0 items-center justify-between gap-3 py-3">
													<div className="min-w-0">
														<p className="break-words text-sm font-medium">{key.name}</p>
														<p className="mt-1 text-xs text-zinc-500">{key.expiresAt ? `到期：${key.expiresAt.slice(0, 16).replace("T", " ")} UTC` : "永不过期"}</p>
													</div>
													<button type="button" className="btn-ghost min-h-11 !text-red-600 dark:!text-red-400" aria-label={`撤销密钥 ${key.name}`} onClick={() => setRevoking(key)}><TrashIcon />撤销</button>
												</li>
											))}
										</ul>
									)}
								</div>
							</>
						) : (
							<div className="mt-5 rounded-xl bg-zinc-50 p-5 dark:bg-zinc-950">
								<p className="text-sm leading-6">登录后可以创建和管理自己的 API 密钥。接口说明无需登录即可查看。</p>
								<button type="button" className="btn-primary mt-4 min-h-11" onClick={() => setShowLogin(true)}>登录并创建密钥</button>
							</div>
						)}
					</section>
					<section className="min-w-0 rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900 sm:p-6">
						<h2 className="text-lg font-semibold">快速接入</h2>
						<p className="mt-4 text-xs font-medium text-zinc-500">网站地址</p>
						<code className="mt-2 block break-all rounded-lg bg-zinc-100 p-3 text-sm dark:bg-zinc-800">{baseUrl}</code>
						<p className="mt-4 text-xs font-medium text-zinc-500">认证请求头</p>
						<code className="mt-2 block break-all rounded-lg bg-zinc-100 p-3 text-xs leading-6 dark:bg-zinc-800">Authorization: Bearer YOUR_API_KEY</code>
						{folders.length > 0 && (
							<div className="mt-4">
								<label htmlFor="api-example-folder" className="mb-2 block text-sm font-medium">示例目录</label>
								<select id="api-example-folder" className="input min-h-11" value={folder?.id ?? ""} onChange={(event) => setSelectedFolderId(event.target.value)}>
									{folders.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}{entry.mode === "pool" ? " · 聚合盘" : ""}</option>)}
								</select>
							</div>
						)}
						<div className="mt-5 flex flex-wrap gap-2" role="group" aria-label="调用示例">
							{[["list", "浏览"], ["upload", "上传"], ["download", "下载"]].map(([value, label]) => (
								<button key={value} type="button" className={`${sample === value ? "btn-primary" : "btn-outline"} min-h-11`} aria-pressed={sample === value} onClick={() => setSample(value)}>{label}</button>
							))}
						</div>
						<pre className="mt-3 overflow-x-auto whitespace-pre-wrap break-all rounded-xl bg-zinc-100 p-4 text-xs leading-6 dark:bg-zinc-800"><code>{examples[sample]}</code></pre>
						<button type="button" className="btn-outline mt-3 min-h-11" onClick={() => void copyText(examples[sample], "示例已复制")}>复制示例</button>
						<p className="mt-4 text-xs leading-6 text-zinc-500">将 YOUR_API_KEY 替换为刚创建的密钥。Windows PowerShell 请使用 curl.exe。上传需具有对应目录权限；大文件使用文档中的分块上传流程。</p>
						<p className="mt-2 text-xs leading-6 text-zinc-500">Workers 静态资源盘支持相同的文件接口，单片最多 20 MiB。<button type="button" onClick={() => setOpenDoc("workers-assets.md")} className="text-accent-600 underline dark:text-accent-300">查看配置与文件提取说明</button></p>
					</section>
				</div>
				<section className="min-w-0 rounded-2xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900 sm:p-6">
					<h2 className="text-lg font-semibold">接口一览</h2>
					<p className="mt-2 text-xs text-zinc-500 sm:hidden">左右滑动查看完整接口信息。</p>
					<div className="mt-4 overflow-x-auto">
						<table className="w-full min-w-[720px] text-left text-sm">
							<thead className="border-b border-zinc-200 text-xs text-zinc-500 dark:border-zinc-800"><tr><th className="py-3 pr-4">方法</th><th className="py-3 pr-4">接口路径</th><th className="py-3 pr-4">功能</th><th className="py-3">权限</th></tr></thead>
							<tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
								{endpoints.map(([method, path, description, permission]) => (
									<tr key={`${method}:${path}`}><td className="py-3 pr-4 font-mono text-xs font-semibold text-accent-700 dark:text-accent-300">{method}</td><td className="py-3 pr-4 font-mono text-xs">{path}</td><td className="whitespace-nowrap py-3 pr-4">{description}</td><td className="py-3 text-xs text-zinc-500">{permission}</td></tr>
								))}
							</tbody>
						</table>
					</div>
				</section>
			</main>
			{showLogin && <LoginDialog onSuccess={() => { void revalidator.revalidate(); }} onClose={() => setShowLogin(false)} />}
			{openDoc && <DocDialog doc={openDoc} onClose={() => setOpenDoc(null)} />}
			{revoking && <ConfirmDialog title="撤销 API 密钥" message={`撤销「${revoking.name}」后，使用该密钥的脚本将无法继续访问。`} confirmText="撤销密钥" danger onConfirm={revokeKey} onClose={() => setRevoking(null)} />}
		</div>
	);
}
