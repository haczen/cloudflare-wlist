import { useEffect, useMemo, useRef, useState } from "react";
import {
	CheckIcon,
	CloseIcon,
	GlobeIcon,
	HistoryIcon,
	LinkIcon,
	ShareIcon,
	ShieldIcon,
	SpinnerIcon,
	StatsIcon,
	StorageIcon,
	TrashIcon,
	UploadIcon,
} from "~/components/icons";
import { DocDialog } from "~/components/DocDialog";

// ---------- 类型 ----------

export interface StorageInfo {
	id: number;
	name: string;
	type: string;
	endpoint?: string;
	region?: string;
	accessKeyId?: string;
	bucket?: string;
	basePath?: string;
	config?: Record<string, any>;
	isPublic: boolean;
	guestList: boolean;
	guestDownload: boolean;
	guestUpload: boolean;
	/** 当前访问者的实际权限（服务端计算） */
	access?: { list: boolean; download: boolean; upload: boolean };
}

interface ShareInfo {
	id: string;
	storageId: number;
	filePath: string;
	isDirectory: boolean;
	shareToken: string;
	expiresAt: string | null;
	createdAt: string;
	hasPassword?: boolean;
}

interface AuditLog {
	id: number;
	action: string;
	storageId: number | null;
	path: string | null;
	userType: string;
	ip: string | null;
	detail: string | null;
	createdAt: string;
}

export const STORAGE_TYPE_OPTIONS: Array<{
	value: string;
	label: string;
	hint: string;
}> = [
	{ value: "s3", label: "S3 兼容存储", hint: "AWS S3 / R2 / B2 / OSS / COS / MinIO" },
	{ value: "webdav", label: "WebDAV", hint: "任意 WebDAV 服务（坚果云、TeraCloud 等）" },
	{ value: "onedrive", label: "OneDrive", hint: "Microsoft Graph，支持世纪互联" },
	{ value: "gdrive", label: "Google Drive", hint: "Google Drive API v3" },
	{ value: "baiduyun", label: "百度网盘", hint: "百度开放平台" },
	{ value: "alicloud", label: "阿里云盘", hint: "阿里云盘 OpenAPI" },
	{ value: "workers_assets", label: "Workers 静态资源", hint: "20 MiB 分片，使用独立 Worker 保存静态资源" },
];

const DRIVE_CONFIG_TEMPLATES: Record<string, Record<string, string>> = {
	onedrive: {
		refresh_token: "必填：refresh_token",
		region: "global（世纪互联填 cn）",
		root_folder_path: "/（可选，限定根目录）",
	},
	gdrive: {
		refresh_token: "必填：refresh_token",
		root_folder_id: "root（可选）",
	},
	baiduyun: {
		refresh_token: "必填：refresh_token",
		root_path: "/（可选）",
	},
	alicloud: {
		refresh_token: "必填：refresh_token",
		drive_type: "resource（备份盘填 backup）",
	},
};

// ---------- 存储编辑表单 ----------

export function StorageFormDialog({
	initial,
	onSaved,
	onClose,
}: {
	initial: StorageInfo | null;
	onSaved: () => void;
	onClose: () => void;
}) {
	const isEdit = !!initial;
	const [type, setType] = useState(initial?.type || "s3");
	const [form, setForm] = useState({
		name: initial?.name || "",
		endpoint: initial?.endpoint || "",
		region: initial?.region || "auto",
		// 编辑时回填 accessKeyId（API 明文返回）；密钥服务端不回传，留空表示不变
		accessKeyId: initial?.accessKeyId || "",
		secretAccessKey: "",
		bucket: initial?.bucket || "",
		basePath: initial?.basePath || "",
		configJson: initial?.config
			? JSON.stringify(initial.config, null, 2)
			: "",
		forcePathStyle: initial?.config?.forcePathStyle === true,
		assetLimit: String(initial?.config?.assetLimit || 20000),
		// 桶配额（GB）：存 config.quotaBytes，0/空 = 不限。用于统计弹窗算「剩余空间」
		quotaGb:
			initial?.config && typeof initial.config.quotaBytes === "number" &&
			initial.config.quotaBytes > 0
				? (initial.config.quotaBytes / 1024 / 1024 / 1024).toString()
				: "",
		isPublic: initial?.isPublic ?? false,
		guestList: initial?.guestList ?? true,
		guestDownload: initial?.guestDownload ?? true,
		guestUpload: initial?.guestUpload ?? false,
	});
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [showWorkersDoc, setShowWorkersDoc] = useState(false);
	const set = (key: keyof typeof form, value: any) => {
		setForm((prev) => ({ ...prev, [key]: value }));
	};

	const isS3 = type === "s3";
	const isWebdav = type === "webdav" || type === "webdev";
	const isWorkersAssets = type === "workers_assets";
	const isDrive = !isS3 && !isWebdav && !isWorkersAssets;

	const handleSubmit = async (event: React.FormEvent) => {
		event.preventDefault();
		setLoading(true);
		setError(null);
		try {
			let config: Record<string, any> | undefined;
			if (isDrive) {
				if (form.configJson.trim()) {
					try {
						config = JSON.parse(form.configJson);
					} catch {
						throw new Error("扩展配置 JSON 格式错误");
					}
				}
			}

			// 配额（GB）→ quotaBytes：S3/WebDAV 合并进 config；云盘合并进扩展 JSON
			const quotaGbNum = parseFloat(form.quotaGb);
			const quotaBytes =
				form.quotaGb.trim() && !isNaN(quotaGbNum) && quotaGbNum > 0
					? Math.round(quotaGbNum * 1024 * 1024 * 1024)
					: 0;

			const body: Record<string, any> = {
				name: form.name,
				type,
				endpoint: isDrive ? "" : form.endpoint.trim(),
				region: isS3 ? form.region || "auto" : "",
				// 编辑时凭证留空 = 保持原值（updateStorage 只更新传入的字段）
				accessKeyId:
					isS3 || isWebdav || isWorkersAssets
						? form.accessKeyId || (isEdit ? undefined : "")
						: "",
				secretAccessKey:
					isS3 || isWebdav || isWorkersAssets
						? form.secretAccessKey || (isEdit ? undefined : "")
						: "",
				bucket: isS3 || isWorkersAssets ? form.bucket.trim() : "",
				basePath: form.basePath,
				config:
					config ||
					(isWorkersAssets
						? { assetLimit: Number(form.assetLimit) }
						: isS3
						? { forcePathStyle: form.forcePathStyle }
						: isDrive
							? {}
							: undefined),
				isPublic: form.isPublic,
				guestList: form.guestList,
				guestDownload: form.guestDownload,
				guestUpload: form.guestUpload,
			};
			// 配额写入 config（云盘合并进已有扩展配置；S3/WebDAV 合并进连接配置）
			if (quotaBytes > 0 || form.quotaGb.trim() === "") {
				const mergedConfig = { ...(body.config || {}) };
				if (quotaBytes > 0) {
					mergedConfig.quotaBytes = quotaBytes;
				} else if (isEdit) {
					// 清空配额：显式置 0 覆盖旧值
					mergedConfig.quotaBytes = 0;
				}
				if (Object.keys(mergedConfig).length > 0 || isEdit) {
					body.config = mergedConfig;
				}
			}
			// JSON.stringify 会丢弃 undefined 字段，服务端即跳过更新对应列

			const response = await fetch("/api/storages", {
				method: isEdit ? "PUT" : "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(isEdit ? { id: initial!.id, ...body } : body),
			});
			const data = (await response.json()) as { error?: string };
			if (!response.ok) {
				throw new Error(data.error || "保存失败");
			}
			onSaved();
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : "保存失败");
		} finally {
			setLoading(false);
		}
	};

	return (
		<div
			className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
			onClick={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<div className="max-h-[88vh] w-full max-w-xl overflow-auto rounded-2xl bg-white shadow-2xl dark:bg-zinc-900">
				<div className="sticky top-0 flex items-center justify-between border-b border-zinc-200 bg-white px-5 py-3.5 dark:border-zinc-800 dark:bg-zinc-900">
					<h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
						{isEdit ? `编辑存储 · ${initial!.name}` : "添加存储"}
					</h3>
					<button type="button" className="btn-ghost !px-1.5" onClick={onClose}>
						<CloseIcon className="h-4 w-4" />
					</button>
				</div>

				<form className="space-y-4 px-5 py-4" onSubmit={handleSubmit}>
					{/* 类型 */}
					<div>
						<label className="mb-1.5 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
							存储类型
						</label>
						<div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
							{STORAGE_TYPE_OPTIONS.map((option) => (
								<button
									key={option.value}
									type="button"
									disabled={isEdit}
									onClick={() => setType(option.value)}
									className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors ${
										type === option.value
											? "border-accent-500 bg-accent-50 text-accent-700 dark:bg-accent-950/40 dark:text-accent-300"
											: "border-zinc-200 text-zinc-600 hover:border-zinc-300 dark:border-zinc-700 dark:text-zinc-400"
									} ${isEdit ? "cursor-not-allowed opacity-60" : ""}`}
									title={option.hint}
								>
									<StorageIcon type={option.value} className="h-4 w-4 shrink-0" />
									<span className="font-medium">{option.label}</span>
								</button>
							))}
						</div>
					</div>

					{/* 名称 */}
					<div>
						<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
							名称
						</label>
						<input
							className="input"
							value={form.name}
							onChange={(event) => set("name", event.target.value)}
							placeholder="我的存储"
							required
						/>
					</div>

					{/* S3 / WebDAV 连接字段 */}
					{(isS3 || isWebdav) && (
						<>
							<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
								<div className={isS3 ? "" : "sm:col-span-2"}>
									<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
										{isS3 ? "Endpoint" : "WebDAV 地址"}
									</label>
									<input
										className="input"
										value={form.endpoint}
										onChange={(event) => set("endpoint", event.target.value)}
										placeholder={
											isS3
												? "https://s3.us-east-005.backblazeb2.com"
												: "https://dav.teracloud.jp/dav/"
										}
										required
									/>
								</div>
								{isS3 && (
									<div>
										<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
											Region
										</label>
										<input
											className="input"
											value={form.region}
											onChange={(event) => set("region", event.target.value)}
											placeholder="auto"
										/>
									</div>
								)}
							</div>
							<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
								<div>
									<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
										{isS3 ? "Access Key ID" : "用户名"}
									</label>
									<input
										className="input"
										value={form.accessKeyId}
										onChange={(event) => set("accessKeyId", event.target.value)}
										required={!isEdit}
										placeholder={isEdit ? "留空保持不变" : ""}
										autoComplete="off"
									/>
								</div>
								<div>
									<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
										{isS3 ? "Secret Access Key" : "密码"}
									</label>
									<input
										className="input"
										type="password"
										value={form.secretAccessKey}
										onChange={(event) =>
											set("secretAccessKey", event.target.value)
										}
										placeholder={isEdit ? "留空保持不变" : ""}
										autoComplete="new-password"
									/>
								</div>
							</div>
							{isS3 && (
								<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
									<div>
										<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
											Bucket
										</label>
										<input
											className="input"
											value={form.bucket}
											onChange={(event) => set("bucket", event.target.value)}
											required
										/>
									</div>
									<div>
										<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
											Base Path（可选）
										</label>
										<input
											className="input"
											value={form.basePath}
											onChange={(event) => set("basePath", event.target.value)}
											placeholder="留空为整个 bucket"
										/>
									</div>
								</div>
							)}
							{isS3 && (
								<label className="flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400">
									<input
										type="checkbox"
										checked={form.forcePathStyle}
										onChange={(event) => set("forcePathStyle", event.target.checked)}
										className="h-4 w-4"
									/>
									强制 Path-Style 访问（MinIO 等无泛域名解析的私有存储开启；阿里云 OSS / AWS S3 / R2 保持关闭）
								</label>
							)}
							{isWebdav && (
								<div>
									<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
										Base Path（可选）
									</label>
									<input
										className="input"
										value={form.basePath}
										onChange={(event) => set("basePath", event.target.value)}
										placeholder="留空为根目录"
									/>
								</div>
							)}
						</>
					)}

					{/* 网盘扩展配置 */}
					{isWorkersAssets && (
						<div className="space-y-3">
							<p className="rounded-xl border border-accent-200 bg-accent-50 p-3 text-xs leading-6 text-accent-800 dark:border-accent-800 dark:bg-accent-950 dark:text-accent-200">
								文件按 20 MiB 分片，保存在专用 Worker 的静态资源中。首次上传会创建 Worker；每个分片上传后会发布新版本，速度取决于 Cloudflare。文件清单保存在本站 D1，请同时备份 D1 数据库。
							</p>
							<div>
								<label htmlFor="wa-account-id" className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">Cloudflare Account ID</label>
								<input id="wa-account-id" className="input" value={form.accessKeyId} onChange={(event) => set("accessKeyId", event.target.value.trim())} required maxLength={32} placeholder="32 位账户 ID" autoComplete="off" />
							</div>
							<div>
								<label htmlFor="wa-api-token" className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">Cloudflare API Token</label>
								<input id="wa-api-token" type="password" className="input" value={form.secretAccessKey} onChange={(event) => set("secretAccessKey", event.target.value.trim())} required={!isEdit} placeholder={isEdit ? "留空保持不变" : "具有该账户 Workers Scripts 编辑权限的 Token"} autoComplete="new-password" />
							</div>
							<div>
								<label htmlFor="wa-worker-name" className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">专用 Worker 名称</label>
								<input id="wa-worker-name" className="input" value={form.bucket} onChange={(event) => set("bucket", event.target.value.trim())} required pattern="wlist-assets-[a-z0-9-]{1,40}" placeholder="wlist-assets-my-drive" />
							</div>
							<div>
								<label htmlFor="wa-worker-endpoint" className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">专用 Worker 地址</label>
								<input id="wa-worker-endpoint" type="url" className="input" value={form.endpoint} onChange={(event) => set("endpoint", event.target.value.trim())} required placeholder="https://wlist-assets-my-drive.你的子域.workers.dev" />
							</div>
							<div>
								<label htmlFor="wa-asset-limit" className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">资源数量上限</label>
								<select id="wa-asset-limit" className="input" value={form.assetLimit} onChange={(event) => set("assetLimit", event.target.value)}>
									<option value="20000">20,000 个（免费套餐）</option>
									<option value="100000">100,000 个（付费套餐）</option>
								</select>
							</div>
							<p className="text-xs leading-5 text-zinc-500">使用新的专用名称，避免与其他 Worker 共用。已有文件的存储盘请保留原账户和地址；更换 API Token 可直接保存。此存储存在套餐容量及请求配额限制。<button type="button" onClick={() => setShowWorkersDoc(true)} className="ml-1 text-accent-600 underline dark:text-accent-300">配置与提取说明</button></p>
						</div>
						)}
					{isDrive && (
						<div>
							<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
								扩展配置（JSON）
							</label>
							<textarea
								className="input min-h-[120px] font-mono text-xs"
								value={form.configJson}
								onChange={(event) => set("configJson", event.target.value)}
								placeholder={JSON.stringify(
									DRIVE_CONFIG_TEMPLATES[type] || { refresh_token: "必填" },
									null,
									2
								)}
							/>
							<p className="mt-1 text-[11px] text-zinc-500">
								至少包含 refresh_token；可选 client_id / client_secret（本地刷新）、
								{Object.values(DRIVE_CONFIG_TEMPLATES[type] || {})
									.filter((v) => !v.startsWith("必填"))
									.join(" / ")}
							</p>
						</div>
					)}

					{/* 桶配额：用于统计弹窗算「剩余空间」。S3/云盘协议无剩余容量接口，靠已用 vs 配额 */}
					<div>
						<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
							容量配额（GB，可选）
						</label>
						<input
							className="input"
							type="number"
							min="0"
							step="0.1"
							value={form.quotaGb}
							onChange={(event) => set("quotaGb", event.target.value)}
							placeholder="留空 = 不限"
						/>
						<p className="mt-1 text-[11px] text-zinc-500">
							填了桶的总容量，统计弹窗会显示「已用 / 剩余」进度条；不填则只显示已用大小
						</p>
					</div>

					{/* 权限 */}
					<div className="rounded-xl border border-zinc-200 p-3 dark:border-zinc-800">
						<div className="mb-2 text-xs font-semibold text-zinc-700 dark:text-zinc-300">
							访问控制
						</div>
						<div className="grid grid-cols-2 gap-2">
							{(
								[
									["isPublic", "公开存储"],
									["guestList", "访客浏览"],
									["guestDownload", "访客下载"],
									["guestUpload", "访客上传"],
								] as const
							).map(([key, label]) => (
								<label
									key={key}
									className="flex cursor-pointer items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300"
								>
									<input
										type="checkbox"
										className="h-4 w-4 rounded border-zinc-300 accent-blue-600"
										checked={form[key]}
										onChange={(event) => set(key, event.target.checked)}
									/>
									{label}
								</label>
							))}
						</div>
					</div>

					{error && (
						<p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-950/40 dark:text-red-400">
							{error}
						</p>
					)}

					<div className="flex justify-end gap-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
						<button type="button" className="btn-ghost" onClick={onClose}>
							取消
						</button>
						<button
							type="submit"
							className="btn-primary"
							disabled={loading || !form.name}
						>
							{loading && <SpinnerIcon className="h-4 w-4 animate-spin" />}
							{isEdit ? "保存修改" : "添加"}
						</button>
					</div>
				</form>
			</div>
			{showWorkersDoc && <DocDialog doc="workers-assets.md" onClose={() => setShowWorkersDoc(false)} />}
		</div>
	);
}

// ---------- 用户管理 ----------

export interface AdminUserRow {
	id: number;
	username: string;
	displayName: string;
	bio: string;
	avatarUrl: string;
	role: "admin" | "user";
	githubLogin: string | null;
	isDisabled: boolean;
	hasPassword?: boolean;
	folders?: Array<{
		folderId: number;
		canList: boolean;
		canDownload: boolean;
		canUpload: boolean;
	}>;
}

/** 目录树节点（分配用） */
export interface AdminFolderNode {
	id: number;
	name: string;
	isPublic?: boolean;
	/** 桶 ID（单独存储） */
	storageId?: number;
	/** 桶内路径 */
	storagePath?: string;
	/** normal = 单独存储；pool = 分开存储（跨桶分片） */
	mode?: "normal" | "pool";
	/** 聚合盘成员桶 ID；空 = 全部 S3 桶 */
	poolMembers?: number[];
	/** 访客上传 */
	guestUpload?: boolean;
	children: AdminFolderNode[];
}

function FolderAssignItem({
	node,
	depth,
	perms,
	toggleFolder,
	setPerm,
}: {
	node: AdminFolderNode;
	depth: number;
	perms: Map<number, { list: boolean; download: boolean; upload: boolean }>;
	toggleFolder: (folderId: number, on: boolean) => void;
	setPerm: (
		folderId: number,
		key: "list" | "download" | "upload",
		value: boolean
	) => void;
}) {
	const p = perms.get(node.id);
	return (
		<div>
			<div
				className="card flex flex-wrap items-center gap-3 px-3 py-2"
				style={{ marginLeft: `${depth * 12}px` }}
			>
				<label className="flex min-w-36 items-center gap-2 text-sm text-zinc-800 dark:text-zinc-200">
					<input
						type="checkbox"
						className="h-4 w-4 accent-blue-600"
						checked={!!p}
						onChange={(event) => toggleFolder(node.id, event.target.checked)}
					/>
					{node.children.length > 0 ? "📂" : "📄"}
					<span className="truncate">{node.name}</span>
					{node.isPublic && (
						<span className="badge bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-400">
							公开
						</span>
					)}
				</label>
				{p && (
					<div className="flex items-center gap-3 text-xs text-zinc-600 dark:text-zinc-400">
						{(
							[
								["list", "浏览", p.list],
								["download", "下载", p.download],
								["upload", "上传", p.upload],
							] as const
						).map(([key, label, checked]) => (
							<label key={key} className="flex items-center gap-1">
								<input
									type="checkbox"
									className="h-3.5 w-3.5 accent-blue-600"
									checked={checked}
									onChange={(event) =>
										setPerm(node.id, key, event.target.checked)
									}
								/>
								{label}
							</label>
						))}
					</div>
				)}
			</div>
			{node.children.map((child) => (
				<FolderAssignItem
					key={child.id}
					node={child}
					depth={depth + 1}
					perms={perms}
					toggleFolder={toggleFolder}
					setPerm={setPerm}
				/>
			))}
		</div>
	);
}

/** 盘管理行：展示一个盘的存储方式与目标桶，递归子盘 */
function FolderRow({
	node,
	depth,
	storageNameById,
	storages,
	onShowStats,
}: {
	node: AdminFolderNode;
	depth: number;
	storageNameById: Map<number, string>;
	storages: StorageInfo[];
	onShowStats: (storage: StorageInfo) => void;
}) {
	const isPool = node.mode === "pool";
	// 目标桶名（们）
	const targetBuckets = isPool
		? node.poolMembers && node.poolMembers.length > 0
			? node.poolMembers
					.map((sid) => storageNameById.get(sid) || `#${sid}`)
					.join(" + ")
			: "全部桶平均分配"
		: storageNameById.get(node.storageId || -1) || `存储 #${node.storageId}`;
	// 统计入口：单独盘 → 主桶；聚合盘 → 第一个成员桶（或第一个 S3 桶）
	const statsStorageId = isPool
		? (node.poolMembers && node.poolMembers.length > 0
				? node.poolMembers[0]
				: storages.find((s) => s.type === "s3")?.id)
		: node.storageId;
	const statsStorage = statsStorageId
		? storages.find((s) => s.id === statsStorageId)
		: undefined;

	return (
		<div>
			<div
				className="card flex flex-wrap items-center gap-3 px-3 py-2"
				style={{ marginLeft: `${depth * 12}px` }}
			>
				<span className="text-sm" aria-hidden>
					{node.children.length > 0 ? "📂" : "📄"}
				</span>
				<div className="min-w-0 flex-1">
					<div className="flex flex-wrap items-center gap-1.5">
						<span className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
							{node.name}
						</span>
						<span
							className={`badge ${
								isPool
									? "bg-violet-100 text-violet-700 dark:bg-violet-950 dark:text-violet-400"
									: "bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-400"
							}`}
						>
							{isPool ? "分开" : "单独"}
						</span>
						{node.isPublic && (
							<span className="badge bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-400">
								公开
							</span>
						)}
						{node.guestUpload && (
							<span className="badge bg-accent-100 text-accent-700 dark:bg-accent-950 dark:text-accent-400">
								访客可传
							</span>
						)}
					</div>
					<div className="mt-0.5 truncate text-xs text-zinc-500">
						{isPool && <span aria-hidden>📦 </span>}
						{targetBuckets}
						{node.storagePath ? ` · /${node.storagePath}` : ""}
					</div>
				</div>
				<div className="flex shrink-0 items-center gap-1">
					{statsStorage && (
						<button
							type="button"
							className="btn-ghost !px-2"
							title={`统计「${statsStorage.name}」桶`}
							onClick={() => onShowStats(statsStorage)}
						>
							<StatsIcon className="h-4 w-4" />
						</button>
					)}
				</div>
			</div>
			{node.children.map((child) => (
				<FolderRow
					key={child.id}
					node={child}
					depth={depth + 1}
					storageNameById={storageNameById}
					storages={storages}
					onShowStats={onShowStats}
				/>
			))}
		</div>
	);
}

export function UserFormDialog({
	initial,
	folderTree,
	currentUserId,
	onSaved,
	onClose,
}: {
	initial: AdminUserRow | null;
	folderTree: AdminFolderNode[];
	currentUserId: number;
	onSaved: () => void;
	onClose: () => void;
}) {
	const isEdit = !!initial;
	const [username, setUsername] = useState(initial?.username || "");
	const [password, setPassword] = useState("");
	const [role, setRole] = useState<"admin" | "user">(initial?.role || "user");
	const [isDisabled, setIsDisabled] = useState(initial?.isDisabled || false);
	// folderId → 权限
	const [perms, setPerms] = useState<
		Map<number, { list: boolean; download: boolean; upload: boolean }>
	>(() => {
		const map = new Map<
			number,
			{ list: boolean; download: boolean; upload: boolean }
		>();
		for (const p of initial?.folders || []) {
			map.set(p.folderId, {
				list: p.canList,
				download: p.canDownload,
				upload: p.canUpload,
			});
		}
		return map;
	});
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const toggleFolder = (folderId: number, on: boolean) => {
		setPerms((prev) => {
			const next = new Map(prev);
			if (on) {
				next.set(folderId, { list: true, download: true, upload: false });
			} else {
				next.delete(folderId);
			}
			return next;
		});
	};

	const setPerm = (
		folderId: number,
		key: "list" | "download" | "upload",
		value: boolean
	) => {
		setPerms((prev) => {
			const next = new Map(prev);
			const current = next.get(folderId) || {
				list: true,
				download: true,
				upload: false,
			};
			next.set(folderId, { ...current, [key]: value });
			return next;
		});
	};

	const handleSubmit = async (event: React.FormEvent) => {
		event.preventDefault();
		setSaving(true);
		setError(null);
		try {
			const folderAssignments = Array.from(perms.entries()).map(
				([folderId, p]) => ({
					folderId,
					canList: p.list,
					canDownload: p.download,
					canUpload: p.upload,
				})
			);
			let response: Response;
			if (isEdit) {
				response = await fetch("/api/users", {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						id: initial!.id,
						role,
						isDisabled,
						...(password ? { password } : {}),
						folders: folderAssignments,
					}),
				});
			} else {
				response = await fetch("/api/users", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						username,
						password,
						role,
						folders: folderAssignments,
					}),
				});
			}
			const data = (await response.json()) as { error?: string };
			if (!response.ok) {
				throw new Error(data.error || "保存失败");
			}
			onSaved();
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : "保存失败");
		} finally {
			setSaving(false);
		}
	};

	return (
		<div
			className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
			onClick={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<div className="max-h-[88vh] w-full max-w-xl overflow-auto rounded-2xl bg-white shadow-2xl dark:bg-zinc-900">
				<div className="sticky top-0 flex items-center justify-between border-b border-zinc-200 bg-white px-5 py-3.5 dark:border-zinc-800 dark:bg-zinc-900">
					<h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
						{isEdit ? `编辑用户 · ${initial!.username}` : "添加用户"}
					</h3>
					<button type="button" className="btn-ghost !px-1.5" onClick={onClose}>
						<CloseIcon className="h-4 w-4" />
					</button>
				</div>
				<form className="space-y-4 px-5 py-4" onSubmit={handleSubmit}>
					<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
						<div>
							<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
								用户名
							</label>
							<input
								className="input"
								value={username}
								onChange={(event) => setUsername(event.target.value)}
								disabled={isEdit}
								required={!isEdit}
								autoComplete="off"
							/>
						</div>
						<div>
							<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
								{isEdit ? "重置密码（留空不改）" : "密码（至少 6 位）"}
							</label>
							<input
								className="input"
								type="password"
								value={password}
								onChange={(event) => setPassword(event.target.value)}
								required={!isEdit}
								minLength={6}
								autoComplete="new-password"
							/>
						</div>
					</div>
					<div className="flex flex-wrap items-center gap-4">
						<div>
							<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
								角色
							</label>
							<select
								className="input !w-36"
								value={role}
								onChange={(event) =>
									setRole(event.target.value as "admin" | "user")
								}
							>
								<option value="user">普通用户</option>
								<option value="admin">管理员</option>
							</select>
						</div>
						{isEdit && (
							<label className="flex items-center gap-2 pt-4 text-sm text-zinc-700 dark:text-zinc-300">
								<input
									type="checkbox"
									className="h-4 w-4 accent-blue-600"
									checked={isDisabled}
									onChange={(event) => setIsDisabled(event.target.checked)}
								/>
								禁用账号
							</label>
						)}
					</div>

					<div>
						<label className="mb-1.5 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
							分配目录（勾选父目录即包含子目录；公开目录无需分配）
						</label>
						{folderTree.length === 0 ? (
							<p className="text-xs text-zinc-500">还没有目录。先到首页创建主目录再分配。</p>
						) : (
							<div className="space-y-2">
								{folderTree.map((node) => (
									<FolderAssignItem
										key={node.id}
										node={node}
										depth={0}
										perms={perms}
										toggleFolder={toggleFolder}
										setPerm={setPerm}
									/>
								))}
							</div>
						)}
					</div>

					{error && (
						<p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-950/40 dark:text-red-400">
							{error}
						</p>
					)}
					<div className="flex justify-end gap-2 border-t border-zinc-200 pt-3 dark:border-zinc-800">
						<button type="button" className="btn-ghost" onClick={onClose}>
							取消
						</button>
						<button type="submit" className="btn-primary" disabled={saving}>
							{saving && <SpinnerIcon className="h-4 w-4 animate-spin" />}
							{isEdit ? "保存修改" : "创建用户"}
						</button>
					</div>
				</form>
			</div>
		</div>
	);
}

// ---------- 管理面板主组件 ----------

type AdminTab = "storages" | "folders" | "users" | "shares" | "backup" | "audit" | "webdav" | "pet";

export function AdminPanel({
	storages,
	webdavEnabled,
	currentUserId,
	onStoragesChanged,
	onClose,
	onShowStats,
	onEditStorage,
	onAddStorage,
	onPetModelChanged,
}: {
	storages: StorageInfo[];
	webdavEnabled: boolean;
	/** 当前登录管理员（用于防止误操作自己） */
	currentUserId: number;
	onStoragesChanged: () => void;
	onClose: () => void;
	onShowStats: (storage: StorageInfo) => void;
	onEditStorage: (storage: StorageInfo) => void;
	onAddStorage: () => void;
	/** 守盘助手形象已切换 → 页面当场换人（不必手动刷新） */
	onPetModelChanged?: () => void;
}) {
	const [tab, setTab] = useState<AdminTab>("storages");
	const [shares, setShares] = useState<ShareInfo[]>([]);
	const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
	const [auditAction, setAuditAction] = useState("");
	const [importMode, setImportMode] = useState<"merge" | "replace">("merge");
	const [importResult, setImportResult] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const fileInputRef = useRef<HTMLInputElement>(null);

	// 用户管理
	const [users, setUsers] = useState<AdminUserRow[]>([]);
	const [editingUser, setEditingUser] = useState<AdminUserRow | null>(null);
	const [showAddUser, setShowAddUser] = useState(false);
	const [folderTree, setFolderTree] = useState<AdminFolderNode[]>([]);

	// 小猫 AI 配置
	const [petForm, setPetForm] = useState({
		baseUrl: "https://api.deepseek.com/v1",
		model: "deepseek-chat",
		apiKey: "",
		systemPrompt: "",
	});
	const [petConfigured, setPetConfigured] = useState(false);
	const [petModel, setPetModel] = useState("shizuku");
	const [petSaving, setPetSaving] = useState(false);
	const [petTesting, setPetTesting] = useState(false);
	const [petMessage, setPetMessage] = useState<string | null>(null);
	const [petModelMessage, setPetModelMessage] = useState<string | null>(null);
	/** 上游体检结果：从本站服务器把各协议各打一遍的逐条状态 */
	const [petDiag, setPetDiag] = useState<{
		baseUrl: string;
		model: string;
		checks: Array<{ name: string; status: number; ms: number; text: string }>;
	} | null>(null);

	// 拉取分享 / 审计 / 用户 / 小猫配置 + 目录树
	useEffect(() => {
		if (tab === "users" || tab === "folders") {
			fetch("/api/folders")
				.then((response) => response.json() as Promise<{ folders?: AdminFolderNode[] }>)
				.then((data) => setFolderTree(data.folders || []))
				.catch(() => setFolderTree([]));
		}
		if (tab === "users") {
			fetch("/api/users")
				.then((response) => response.json() as Promise<{ users?: AdminUserRow[] }>)
				.then((data) => setUsers(data.users || []))
				.catch(() => setUsers([]));
		}
		if (tab === "shares") {
			fetch("/api/shares")
				.then((response) => response.json() as Promise<{ shares?: ShareInfo[] }>)
				.then((data) => setShares(data.shares || []))
				.catch(() => setShares([]));
		}
		if (tab === "audit") {
			const params = new URLSearchParams({ limit: "200" });
			if (auditAction.trim()) {
				params.set("action", auditAction.trim());
			}
			fetch(`/api/audit?${params}`)
				.then((response) => response.json() as Promise<{ logs?: AuditLog[] }>)
				.then((data) => setAuditLogs(data.logs || []))
				.catch(() => setAuditLogs([]));
		}
		if (tab === "pet") {
			fetch("/api/pet")
				.then((response) =>
					response.json() as Promise<{
						configured?: boolean;
						petModel?: string;
						baseUrl?: string;
						model?: string;
						systemPrompt?: string;
					}>
				)
				.then((data) => {
					setPetConfigured(!!data.configured);
					if (data.petModel) setPetModel(data.petModel);
					if (data.baseUrl && data.model) {
						// key 永不回传：留空 = 保存时沿用
						setPetForm((prev) => ({
							...prev,
							baseUrl: data.baseUrl!,
							model: data.model!,
							apiKey: "",
							systemPrompt: data.systemPrompt || "",
						}));
					}
				})
				.catch(() => { /* 读取失败按默认表单 */ });
		}
	}, [tab, auditAction]);

	const handleSwitchPetModel = async (key: string) => {
		setPetModel(key);
		setPetModelMessage(null);
		try {
			const response = await fetch("/api/pet", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ petModel: key }),
			});
			if (!response.ok) throw new Error("切换失败");
			setPetModelMessage("已切换，守盘助手马上换装 ✨");
			// 通知页面重新读取形象并当场加载新的（不用手动刷新）
			onPetModelChanged?.();
		} catch (err) {
			setPetModelMessage(err instanceof Error ? err.message : "切换失败");
		}
	};

	const handleSavePetConfig = async (event: React.FormEvent) => {
		event.preventDefault();
		setPetSaving(true);
		setPetMessage(null);
		try {
			const response = await fetch("/api/pet", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(petForm),
			});
			const data = (await response.json().catch(() => ({}))) as { error?: string };
			if (!response.ok) throw new Error(data.error || "保存失败");
			setPetConfigured(true);
			setPetForm((prev) => ({ ...prev, apiKey: "" }));
			setPetMessage("已保存！刷新页面后，右下角小猫就能聊天了 🐱");
		} catch (err) {
			setPetMessage(err instanceof Error ? err.message : "保存失败");
		} finally {
			setPetSaving(false);
		}
	};

	// 测试连接：真发一条消息给上游，验证 baseUrl/model/key 是否可用
	const handleTestPet = async () => {
		setPetTesting(true);
		setPetMessage(null);
		try {
			const response = await fetch("/api/pet", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					messages: [{ role: "user", content: "连通测试：请只回复两个字「在的」" }],
				}),
			});
			const data = (await response.json().catch(() => ({}))) as {
				reply?: string;
				error?: string;
			};
			if (!response.ok || !data.reply) {
				throw new Error(data.error || "测试失败");
			}
			setPetMessage(`✓ 模型连通：${data.reply.slice(0, 60)}`);
		} catch (err) {
			setPetMessage(err instanceof Error ? err.message : "测试失败");
		} finally {
			setPetTesting(false);
		}
	};

	// 列出上游可用模型（配错模型名的救命稻草：id 以中转方为准）
	const [petModelList, setPetModelList] = useState<string[]>([]);
	const handleListModels = async () => {
		setPetTesting(true);
		setPetMessage(null);
		try {
			const response = await fetch("/api/pet?models=1");
			const data = (await response.json().catch(() => ({}))) as {
				models?: string[];
				error?: string;
			};
			if (!response.ok || !data.models) {
				throw new Error(data.error || "获取失败");
			}
			setPetModelList(data.models);
			if (!petForm.model && data.models?.[0]) {
				setPetForm((p) => ({ ...p, model: data.models![0] }));
			}
			setPetMessage(`共 ${data.models.length} 个可用，点模型名即可切换`);
		} catch (err) {
			setPetMessage(err instanceof Error ? err.message : "获取失败");
		} finally {
			setPetTesting(false);
		}
	};

	// 上游体检：让本站服务器把「模型清单 / Chat / Responses / Messages」各打一遍，
	// 逐条报状态码——到底哪条路通、哪条路被上游拒，一眼看清
	const handleDiag = async () => {
		setPetTesting(true);
		setPetMessage(null);
		setPetDiag(null);
		try {
			const response = await fetch("/api/pet?diag=1");
			const data = (await response.json().catch(() => ({}))) as {
				baseUrl?: string;
				model?: string;
				checks?: Array<{ name: string; status: number; ms: number; text: string }>;
				error?: string;
			};
			if (!response.ok || !data.checks) {
				throw new Error(data.error || "体检失败");
			}
			setPetDiag({
				baseUrl: data.baseUrl || "",
				model: data.model || "",
				checks: data.checks,
			});
			const ok = data.checks.filter((c) => c.status === 200).length;
			setPetMessage(
				ok > 0
					? `✓ 体检完成：${ok} 条路可通`
					: "✗ 体检完成：四条路全不通（看下方逐条结果）"
			);
		} catch (err) {
			setPetMessage(err instanceof Error ? err.message : "体检失败");
		} finally {
			setPetTesting(false);
		}
	};

	// 点选切换模型：沿用已存 key，只改 model 字段
	const handleSwitchLlmModel = async (modelId: string) => {
		if (modelId === petForm.model) return;
		setPetTesting(true);
		setPetMessage(null);
		try {
			const response = await fetch("/api/pet", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					baseUrl: petForm.baseUrl,
					model: modelId,
					apiKey: "", // 留空 = 沿用已存 key
				}),
			});
			const data = (await response.json().catch(() => ({}))) as { error?: string };
			if (!response.ok) throw new Error(data.error || "切换失败");
			setPetForm((prev) => ({ ...prev, model: modelId }));
			setPetMessage(`✓ 已切换到 ${modelId}，现在就能和她聊`);
		} catch (err) {
			setPetMessage(err instanceof Error ? err.message : "切换失败");
		} finally {
			setPetTesting(false);
		}
	};

	const handleDisablePet = async () => {
		if (!window.confirm("断开 AI 对话？小猫会回到纯戳一戳模式。")) return;
		setPetSaving(true);
		setPetMessage(null);
		try {
			const response = await fetch("/api/pet", { method: "DELETE" });
			if (!response.ok) throw new Error("断开失败");
			setPetConfigured(false);
			setPetMessage("已断开。");
		} catch (err) {
			setPetMessage(err instanceof Error ? err.message : "断开失败");
		} finally {
			setPetSaving(false);
		}
	};

	const handleDeleteStorage = async (storage: StorageInfo) => {
		if (
			!window.confirm(
				`确定删除存储「${storage.name}」吗？相关的分享链接也会一并删除。`
			)
		) {
			return;
		}
		setBusy(true);
		try {
			const response = await fetch(
				`/api/storages?id=${storage.id}`,
				{ method: "DELETE" }
			);
			if (!response.ok) {
				const data = (await response.json()) as { error?: string };
				throw new Error(data.error || "删除失败");
			}
			onStoragesChanged();
		} catch (err) {
			window.alert(err instanceof Error ? err.message : "删除失败");
		} finally {
			setBusy(false);
		}
	};

	const handleDeleteShare = async (share: ShareInfo) => {
		if (!window.confirm(`确定删除分享「${share.shareToken}」吗？`)) return;
		await fetch(`/api/shares?id=${share.id}`, { method: "DELETE" });
		setShares((prev) => prev.filter((s) => s.id !== share.id));
	};

	const refreshUsers = () => {
		fetch("/api/users")
			.then((response) => response.json() as Promise<{ users?: AdminUserRow[] }>)
			.then((data) => setUsers(data.users || []))
			.catch(() => setUsers([]));
	};

	const handleDeleteUser = async (user: AdminUserRow) => {
		if (
			!window.confirm(
				`确定删除用户「${user.username}」吗？其会话与存储分配将一并清除。`
			)
		) {
			return;
		}
		const response = await fetch(`/api/users?id=${user.id}`, {
			method: "DELETE",
		});
		if (!response.ok) {
			const data = (await response.json()) as { error?: string };
			window.alert(data.error || "删除失败");
			return;
		}
		refreshUsers();
	};

	const handleExportBackup = async () => {
		setBusy(true);
		try {
			const response = await fetch("/api/storages", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "export-backup" }),
			});
			const data = (await response.json()) as {
				error?: string;
				backup: unknown;
			};
			if (!response.ok) {
				throw new Error(data.error || "导出失败");
			}
			const blob = new Blob([JSON.stringify(data.backup, null, 2)], {
				type: "application/json",
			});
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = `wlist-backup-${new Date().toISOString().slice(0, 10)}.json`;
			link.click();
			URL.revokeObjectURL(url);
		} catch (err) {
			window.alert(err instanceof Error ? err.message : "导出失败");
		} finally {
			setBusy(false);
		}
	};

	const handleImportBackup = async (
		event: React.ChangeEvent<HTMLInputElement>
	) => {
		const file = event.target.files?.[0];
		if (!file) return;
		setBusy(true);
		setImportResult(null);
		try {
			const backup = JSON.parse(await file.text());
			const response = await fetch("/api/storages", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "import-backup", backup, mode: importMode }),
			});
			const data = (await response.json()) as {
				error?: string;
				imported: number;
				skipped: number;
				errors?: string[];
			};
			if (!response.ok) {
				throw new Error(data.error || "导入失败");
			}
			setImportResult(
				`导入成功：新增 ${data.imported} 个，跳过同名 ${data.skipped} 个${
					data.errors?.length ? `；错误：${data.errors.join("; ")}` : ""
				}`
			);
			onStoragesChanged();
		} catch (err) {
			setImportResult(`导入失败：${err instanceof Error ? err.message : "未知错误"}`);
		} finally {
			setBusy(false);
			if (fileInputRef.current) {
				fileInputRef.current.value = "";
			}
		}
	};

	const storageNameById = useMemo(() => {
		const map = new Map<number, string>();
		for (const storage of storages) {
			map.set(storage.id, storage.name);
		}
		return map;
	}, [storages]);

	const tabs: Array<{ key: AdminTab; label: string }> = [
		{ key: "storages", label: `存储 (${storages.length})` },
		{ key: "folders", label: "盘" },
		{ key: "users", label: "用户" },
		{ key: "shares", label: "分享" },
		{ key: "backup", label: "备份" },
		{ key: "audit", label: "审计" },
		{ key: "webdav", label: "WebDAV" },
		{ key: "pet", label: "守盘助手" },
	];

	return (
		<div
			className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
			onClick={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<div className="flex h-[82vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl dark:bg-zinc-900">
				{/* 头部 */}
				<div className="flex items-center justify-between border-b border-zinc-200 px-5 py-3.5 dark:border-zinc-800">
					<div className="flex items-center gap-2">
						<ShieldIcon className="h-4 w-4 text-accent-600" />
						<h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
							管理面板
						</h3>
					</div>
					<button type="button" className="btn-ghost !px-1.5" onClick={onClose}>
						<CloseIcon className="h-4 w-4" />
					</button>
				</div>

				{/* 标签页 */}
				<div className="flex gap-1 border-b border-zinc-200 px-4 pt-2 dark:border-zinc-800">
					{tabs.map((item) => (
						<button
							key={item.key}
							type="button"
							onClick={() => setTab(item.key)}
							className={`rounded-t-lg px-3.5 py-2 text-sm font-medium transition-colors ${
								tab === item.key
									? "border-b-2 border-accent-600 text-accent-600 dark:text-accent-400"
									: "text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-300"
							}`}
						>
							{item.label}
						</button>
					))}
				</div>

				<div className="min-h-0 flex-1 overflow-auto p-4">
					{/* 存储管理 */}
					{tab === "storages" && (
						<div className="space-y-2">
							<div className="flex justify-end">
								<button type="button" className="btn-primary" onClick={onAddStorage}>
									添加存储
								</button>
							</div>
							{storages.length === 0 && (
								<p className="py-10 text-center text-sm text-zinc-500">
									还没有存储，点击「添加存储」开始
								</p>
							)}
							{storages.map((storage) => (
								<div
									key={storage.id}
									className="card flex items-center gap-3 px-4 py-3"
								>
									<StorageIcon type={storage.type} className="h-5 w-5 shrink-0" />
									<div className="min-w-0 flex-1">
										<div className="flex flex-wrap items-center gap-1.5">
											<span className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
												{storage.name}
											</span>
											<span className="badge bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
												{storage.type}
											</span>
											{storage.isPublic && (
												<span className="badge bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-400">
													公开
												</span>
											)}
											{storage.guestUpload && (
												<span className="badge bg-accent-100 text-accent-700 dark:bg-accent-950 dark:text-accent-400">
													访客可传
												</span>
											)}
										</div>
										<div className="truncate text-xs text-zinc-500">
											{storage.type === "s3"
												? `${storage.endpoint} / ${storage.bucket}`
												: storage.endpoint || "云盘驱动"}
											{storage.basePath ? ` · /${storage.basePath}` : ""}
										</div>
									</div>
									<div className="flex shrink-0 items-center gap-1">
										<button
											type="button"
											className="btn-ghost !px-2"
											title="统计"
											onClick={() => onShowStats(storage)}
										>
											<StatsIcon className="h-4 w-4" />
										</button>
										<button
											type="button"
											className="btn-ghost !px-2"
											title="编辑"
											onClick={() => onEditStorage(storage)}
										>
											<RenameIcon />
										</button>
										<button
											type="button"
											className="btn-ghost !px-2 text-red-500 hover:bg-red-50 dark:hover:bg-red-950/40"
											title="删除"
											disabled={busy}
											onClick={() => handleDeleteStorage(storage)}
										>
											<TrashIcon className="h-4 w-4" />
										</button>
									</div>
								</div>
							))}
						</div>
					)}

					{/* 盘管理：每个盘是单独存储还是分开存储、存到哪个桶 */}
					{tab === "folders" && (
						<div className="space-y-2">
							<p className="px-1 text-xs text-zinc-500">
								每个盘的存储方式与目标桶。「单独」= 整个盘挂在一个桶；「分开」= 大文件切片分布到多个桶。
							</p>
							{folderTree.length === 0 && (
								<p className="py-10 text-center text-sm text-zinc-500">
									还没有盘。在侧边栏点 📁 新建目录时选择存储模式
								</p>
							)}
							{folderTree.map((node) => (
								<FolderRow
									key={node.id}
									node={node}
									depth={0}
									storageNameById={storageNameById}
									storages={storages}
									onShowStats={onShowStats}
								/>
							))}
						</div>
					)}

					{/* 用户管理 */}
					{tab === "users" && (
						<div className="space-y-2">
							<div className="flex justify-end">
								<button
									type="button"
									className="btn-primary"
									onClick={() => setShowAddUser(true)}
								>
									添加用户
								</button>
							</div>
							{users.length === 0 && (
								<p className="py-10 text-center text-sm text-zinc-500">
									还没有用户，点击「添加用户」创建
								</p>
							)}
							{users.map((user) => (
								<div
									key={user.id}
									className="card flex items-center gap-3 px-4 py-3"
								>
									<img
										src={
											user.avatarUrl ||
											`https://github.com/${user.username}.png`
										}
										alt=""
										className="h-9 w-9 shrink-0 rounded-full border border-zinc-200 object-cover dark:border-zinc-700"
										onError={(event) => {
											event.currentTarget.style.visibility = "hidden";
										}}
									/>
									<div className="min-w-0 flex-1">
										<div className="flex flex-wrap items-center gap-1.5">
											<span className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
												{user.displayName || user.username}
											</span>
											<span className="text-xs text-zinc-400">
												@{user.username}
											</span>
											{user.role === "admin" && (
												<span className="badge bg-accent-100 text-accent-700 dark:bg-accent-950 dark:text-accent-400">
													管理员
												</span>
											)}
											{user.isDisabled && (
												<span className="badge bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400">
													已禁用
												</span>
											)}
											{user.githubLogin && (
												<span className="badge bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400">
													GitHub
												</span>
											)}
										</div>
										<div className="truncate text-xs text-zinc-500">
											{user.folders && user.folders.length > 0
												? `已分配 ${user.folders.length} 个目录`
												: "未分配目录（仅公开目录可见）"}
										</div>
									</div>
									<div className="flex shrink-0 items-center gap-1">
										<button
											type="button"
											className="btn-ghost !px-2"
											title="编辑 / 分配存储"
											onClick={() => setEditingUser(user)}
										>
											<RenameIcon />
										</button>
										<button
											type="button"
											className="btn-ghost !px-2 text-red-500 hover:bg-red-50 dark:hover:bg-red-950/40"
											title="删除"
											onClick={() => handleDeleteUser(user)}
										>
											<TrashIcon className="h-4 w-4" />
										</button>
									</div>
								</div>
							))}
						</div>
					)}

					{/* 分享管理 */}
					{tab === "shares" && (
						<div className="space-y-2">
							{shares.length === 0 && (
								<p className="py-10 text-center text-sm text-zinc-500">
									暂无分享链接
								</p>
							)}
							{shares.map((share) => (
								<div
									key={share.id}
									className="card flex items-center gap-3 px-4 py-3"
								>
									<ShareIcon className="h-4 w-4 shrink-0 text-zinc-400" />
									<div className="min-w-0 flex-1">
										<div className="flex flex-wrap items-center gap-1.5 text-sm">
											<span className="truncate font-medium text-zinc-900 dark:text-zinc-100">
												{storageNameById.get(share.storageId) ||
													`存储 ${share.storageId}`}
												: /{share.filePath}
												{share.isDirectory ? "/" : ""}
											</span>
											{share.hasPassword && (
												<span className="badge bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400">
													加密
												</span>
											)}
										</div>
										<div className="text-xs text-zinc-500">
											令牌 {share.shareToken} · 创建于{" "}
											{new Date(share.createdAt).toLocaleString("zh-CN")}
											{share.expiresAt
												? ` · 过期于 ${new Date(share.expiresAt).toLocaleString("zh-CN")}`
												: " · 永久"}
										</div>
									</div>
									<div className="flex shrink-0 items-center gap-1">
										<button
											type="button"
											className="btn-ghost !px-2"
											title="复制链接"
											onClick={() => {
												navigator.clipboard
													.writeText(
														`${window.location.origin}/share?token=${share.shareToken}`
													)
													.catch(() => {});
											}}
										>
											<LinkIcon className="h-4 w-4" />
										</button>
										<button
											type="button"
											className="btn-ghost !px-2 text-red-500 hover:bg-red-50 dark:hover:bg-red-950/40"
											title="删除"
											onClick={() => handleDeleteShare(share)}
										>
											<TrashIcon className="h-4 w-4" />
										</button>
									</div>
								</div>
							))}
						</div>
					)}

					{/* 备份 */}
					{tab === "backup" && (
						<div className="mx-auto max-w-lg space-y-4 py-4">
							<div className="card space-y-3 p-4">
								<h4 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
									导出备份
								</h4>
								<p className="text-xs text-zinc-500">
									导出全部存储配置（包含访问密钥），请妥善保管备份文件。
								</p>
								<button
									type="button"
									className="btn-primary"
									disabled={busy}
									onClick={handleExportBackup}
								>
									{busy ? (
										<SpinnerIcon className="h-4 w-4 animate-spin" />
									) : (
										<CheckIcon className="h-4 w-4" />
									)}
									导出 JSON
								</button>
							</div>

							<div className="card space-y-3 p-4">
								<h4 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
									导入备份
								</h4>
								<p className="text-xs text-zinc-500">
									支持 WList 备份格式，兼容 CList 导出的备份文件。
								</p>
								<div className="flex gap-3 text-sm">
									<label className="flex cursor-pointer items-center gap-1.5">
										<input
											type="radio"
											name="import-mode"
											checked={importMode === "merge"}
											onChange={() => setImportMode("merge")}
											className="accent-blue-600"
										/>
										合并（跳过同名）
									</label>
									<label className="flex cursor-pointer items-center gap-1.5">
										<input
											type="radio"
											name="import-mode"
											checked={importMode === "replace"}
											onChange={() => setImportMode("replace")}
											className="accent-blue-600"
										/>
										替换（清空现有）
									</label>
								</div>
								<input
									ref={fileInputRef}
									type="file"
									accept=".json,application/json"
									className="hidden"
									onChange={handleImportBackup}
								/>
								<button
									type="button"
									className="btn-outline"
									disabled={busy}
									onClick={() => fileInputRef.current?.click()}
								>
									<UploadIcon className="h-4 w-4" />
									选择备份文件
								</button>
								{importResult && (
									<p className="rounded-lg bg-zinc-100 px-3 py-2 text-xs text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
										{importResult}
									</p>
								)}
							</div>
						</div>
					)}

					{/* 审计日志 */}
					{tab === "audit" && (
						<div className="space-y-3">
							<div className="flex items-center gap-2">
								<HistoryIcon className="h-4 w-4 text-zinc-400" />
								<input
									className="input max-w-xs"
									placeholder="按 action 过滤，如 file.download"
									value={auditAction}
									onChange={(event) => setAuditAction(event.target.value)}
								/>
								<span className="text-xs text-zinc-500">
									{auditLogs.length} 条记录
								</span>
							</div>
							<div className="overflow-x-auto rounded-xl border border-zinc-200 dark:border-zinc-800">
								<table className="w-full text-left text-xs">
									<thead className="bg-zinc-50 dark:bg-zinc-800/50">
										<tr>
											<th className="table-head">时间</th>
											<th className="table-head">操作</th>
											<th className="table-head">用户</th>
											<th className="table-head">路径</th>
											<th className="table-head">IP</th>
											<th className="table-head">详情</th>
										</tr>
									</thead>
									<tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
										{auditLogs.map((log) => (
											<tr key={log.id} className="text-zinc-600 dark:text-zinc-400">
												<td className="whitespace-nowrap px-3 py-1.5">
													{new Date(log.createdAt + "Z").toLocaleString("zh-CN")}
												</td>
												<td className="whitespace-nowrap px-3 py-1.5 font-mono">
													{log.action}
												</td>
												<td className="px-3 py-1.5">
													<span
														className={`badge ${
															log.userType === "admin"
																? "bg-accent-100 text-accent-700 dark:bg-accent-950 dark:text-accent-400"
																: log.userType === "share"
																	? "bg-purple-100 text-purple-700 dark:bg-purple-950 dark:text-purple-400"
																	: "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400"
														}`}
													>
														{log.userType}
													</span>
												</td>
												<td className="max-w-[220px] truncate px-3 py-1.5">
													{log.path || "-"}
												</td>
												<td className="whitespace-nowrap px-3 py-1.5">
													{log.ip || "-"}
												</td>
												<td className="max-w-[260px] truncate px-3 py-1.5 text-zinc-500">
													{log.detail || "-"}
												</td>
											</tr>
										))}
									</tbody>
								</table>
								{auditLogs.length === 0 && (
									<p className="py-8 text-center text-sm text-zinc-500">
										暂无日志
									</p>
								)}
							</div>
						</div>
					)}

					{/* WebDAV */}
					{tab === "webdav" && (
						<div className="mx-auto max-w-lg py-4">
							<div className="card space-y-3 p-4 text-sm">
								<div className="flex items-center gap-2">
									<GlobeIcon className="h-4 w-4 text-sky-500" />
									<h4 className="font-semibold text-zinc-900 dark:text-zinc-100">
										WebDAV 服务
									</h4>
									<span
										className={`badge ${
											webdavEnabled
												? "bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-400"
												: "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
										}`}
									>
										{webdavEnabled ? "已启用" : "未启用"}
									</span>
								</div>
								<p className="text-xs text-zinc-500">
									在 wrangler.jsonc 中设置{" "}
									<code className="rounded bg-zinc-100 px-1 font-mono dark:bg-zinc-800">
										WEBDAV_ENABLED="true"
									</code>{" "}
									并配置独立 WebDAV 账号后重新部署即可开启。
								</p>
								<div className="space-y-1.5 rounded-lg bg-zinc-50 p-3 text-xs text-zinc-600 dark:bg-zinc-800/50 dark:text-zinc-400">
									<div>
										全部存储根：
										<code className="font-mono">https://你的域名/dav/0/</code>
									</div>
									<div>
										指定存储：
										<code className="font-mono">https://你的域名/dav/&lt;存储ID&gt;/</code>
									</div>
									<div>
										Windows：资源管理器 → 映射网络驱动器；macOS：Finder →
										连接服务器
									</div>
								</div>
							</div>
						</div>
					)}

					{/* 守盘助手：形象 + AI 两件独立的事，各自保存互不相干 */}
					{tab === "pet" && (
						<div className="mx-auto max-w-lg space-y-4 py-4">
							{/* ---- 形象选择：点谁存谁，跟 AI 配置无关 ---- */}
							<div className="card space-y-3 p-4 text-sm">
								<div className="flex items-center gap-2">
									<span aria-hidden>🌸</span>
									<h4 className="font-semibold text-zinc-900 dark:text-zinc-100">
										守盘助手形象
									</h4>
								</div>
								<p className="text-xs text-zinc-500">
									点选即保存、刷新页面生效（不涉及任何 AI 配置）。形象为 Live2D
									官方示例模型，© Live2D Inc.（免费素材许可，已在 README 致谢）
								</p>
								<div className="grid grid-cols-2 gap-1.5">
									{[
										["shizuku", "小滴 しずく"],
										["tororo", "山药猫 とろろ"],
										["hijiki", "小黑狗 ひじき"],
										["rice", "小饭团 ライス"],
										["hiyori", "桃濑日和 ひより"],
									].map(([key, label]) => (
										<button
											key={key}
											type="button"
											className={`rounded-lg border px-2 py-1.5 text-left text-xs transition ${
												petModel === key
													? "border-amber-500 bg-amber-50 font-medium text-amber-700 dark:border-amber-600 dark:bg-amber-950/40 dark:text-amber-300"
													: "border-zinc-200 text-zinc-600 hover:border-zinc-300 dark:border-zinc-700 dark:text-zinc-300 dark:hover:border-zinc-600"
											}`}
											onClick={() => handleSwitchPetModel(key)}
										>
											{label}
										</button>
									))}
								</div>
								{petModelMessage && (
									<p
										className={`rounded-lg px-3 py-2 text-xs ${
											petModelMessage.includes("已切换")
												? "bg-green-50 text-green-700 dark:bg-green-950/40 dark:text-green-400"
												: "bg-red-50 text-red-600 dark:bg-red-950/40 dark:text-red-400"
										}`}
									>
										{petModelMessage}
									</p>
								)}
							</div>

							{/* ---- AI 对话：可选功能，独立配置独立保存 ---- */}
							<div className="card space-y-3 p-4 text-sm">
								<div className="flex items-center gap-2">
									<span aria-hidden>💬</span>
									<h4 className="font-semibold text-zinc-900 dark:text-zinc-100">
										AI 对话（可选）
									</h4>
									<span
										className={`badge ${
											petConfigured
												? "bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-400"
												: "bg-zinc-100 text-zinc-500 dark:bg-zinc-800 dark:text-zinc-400"
										}`}
									>
										{petConfigured ? "已接入" : "未接入"}
									</span>
								</div>
								<p className="text-xs leading-relaxed text-zinc-500">
									填一个 OpenAI 兼容接口，守盘助手就能聊天。不配置也不影响形象展示；
									API Key 只存在服务端（D1），浏览器全程接触不到。每 IP 10 分钟 15 条、
									单条回复 480 token 封顶，防止被薅。
								</p>
								<form className="space-y-3" onSubmit={handleSavePetConfig}>
									<div>
										<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
											API Base URL（OpenAI 兼容）
										</label>
										<input
											className="input"
											placeholder="https://api.deepseek.com/v1"
											value={petForm.baseUrl}
											onChange={(e) => setPetForm((p) => ({ ...p, baseUrl: e.target.value }))}
										/>
										<p className="mt-1 text-[11px] text-zinc-400">
											DeepSeek / GLM / Kimi / OpenAI / 自建 Ollama / 各类中转均可；一般以 /v1 结尾（漏了会自动补试一次）
										</p>
									</div>
									<div>
										<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
											模型名（可不填：保存时自动用清单里第一个）
										</label>
										<input
											className="input"
											placeholder="deepseek-chat / glm-4.5 …"
											value={petForm.model}
											onChange={(e) => setPetForm((p) => ({ ...p, model: e.target.value }))}
										/>
										{/* 点「可用模型」后：这里变成可点击切换的模型清单 */}
										{petModelList.length > 0 && (
											<div className="mt-1.5 flex flex-wrap gap-1">
												{petModelList.map((id) => (
													<button
														key={id}
														type="button"
														className={`rounded-full border px-2 py-0.5 font-mono text-[11px] transition ${
															petForm.model === id
																? "border-accent-500 bg-accent-50 font-semibold text-accent-700 dark:border-accent-500 dark:bg-accent-950/50 dark:text-accent-300"
																: "border-zinc-200 text-zinc-600 hover:border-accent-300 hover:text-accent-600 dark:border-zinc-700 dark:text-zinc-300 dark:hover:border-accent-600 dark:hover:text-accent-300"
														}`}
														disabled={petTesting}
														onClick={() => handleSwitchLlmModel(id)}
													>
														{id}
														{petForm.model === id ? " ✓" : ""}
													</button>
												))}
											</div>
										)}
									</div>
									<div>
										<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
											API Key{petConfigured ? "（留空 = 沿用已保存的）" : ""}
										</label>
										<input
											className="input"
											type="password"
											placeholder={petConfigured ? "••••••••（已保存）" : "sk-…"}
											autoComplete="new-password"
											value={petForm.apiKey}
											onChange={(e) => setPetForm((p) => ({ ...p, apiKey: e.target.value }))}
										/>
									</div>
									<div>
										<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
											人设提示词（System Prompt，可改）
										</label>
										<textarea
											className="input h-28 resize-y font-mono text-xs"
											value={petForm.systemPrompt}
											onChange={(e) => setPetForm((p) => ({ ...p, systemPrompt: e.target.value }))}
										/>
									</div>
									{petMessage && (
										<p
											className={`rounded-lg px-3 py-2 text-xs ${
												(petConfigured && petMessage.includes("已保存")) || petMessage.includes("✓")
													? "bg-green-50 text-green-700 dark:bg-green-950/40 dark:text-green-400"
													: "bg-red-50 text-red-600 dark:bg-red-950/40 dark:text-red-400"
											}`}
										>
											{petMessage}
										</p>
									)}
									{petDiag && (
										<div className="rounded-lg border border-zinc-200 p-2.5 text-[11px] dark:border-zinc-700">
											<p className="mb-1.5 font-medium text-zinc-600 dark:text-zinc-300">
												从本站服务器出发，逐条路实测：
											</p>
											<ul className="space-y-1">
													{petDiag.checks.map((c) => (
														<li key={c.name} className="flex flex-wrap items-baseline gap-x-2">
															<span
																	className={
																			c.status === 200
																					? "font-semibold text-emerald-600 dark:text-emerald-400"
																						: c.status === 401 || c.status === 400
																							? "font-semibold text-amber-600 dark:text-amber-400"
																							: "font-semibold text-red-600 dark:text-red-400"
																		}
															>
																	{c.name}
																</span>
																<span className="text-zinc-500 dark:text-zinc-400">
																	{c.status === 0 ? "连不上" : `HTTP ${c.status}`} · {c.ms}ms
																	</span>
																{c.text && (
																	<span className="w-full break-all text-zinc-400 dark:text-zinc-500">
																		{c.text.slice(0, 110)}
																	</span>
															)}
														</li>
													))}
											</ul>
											<p className="mt-1.5 text-[10.5px] leading-relaxed text-zinc-400 dark:text-zinc-500">
												绿 = 通；黄 = 路是通的、只是测试用的假请求被拒（真实聊天可用）；
											红 = 这条路不通。四条全红且是 520/403：该接口不接受网站服务器调用，
											只允许 Codex / Claude Code 这类客户端从电脑直连——换一个标准 OpenAI 兼容接口即可。
										</p>
									</div>
									)}
									<div className="flex gap-2">
										<button type="submit" className="btn-primary flex-1" disabled={petSaving}>
											{petSaving && <SpinnerIcon className="h-4 w-4 animate-spin" />}
											保存配置
										</button>
										{petConfigured && (
											<>
												<button
													type="button"
													className="btn-outline flex-1"
													disabled={petTesting}
													onClick={handleDiag}
												>
													{petTesting && <SpinnerIcon className="h-4 w-4 animate-spin" />}
													上游体检
												</button>
												<button
													type="button"
													className="btn-outline flex-1"
													disabled={petTesting}
													onClick={handleListModels}
												>
													{petTesting && <SpinnerIcon className="h-4 w-4 animate-spin" />}
													可用模型
												</button>
												<button
													type="button"
													className="btn-outline flex-1"
													disabled={petTesting}
													onClick={handleTestPet}
												>
													{petTesting && <SpinnerIcon className="h-4 w-4 animate-spin" />}
													测试连接
												</button>
												<button
													type="button"
													className="btn-danger flex-1"
													disabled={petSaving}
													onClick={handleDisablePet}
												>
													断开 AI
												</button>
											</>
										)}
									</div>
								</form>
							</div>
						</div>
					)}
				</div>
			</div>

				{/* 用户编辑 / 新建弹窗 */}
				{editingUser && (
					<UserFormDialog
						initial={editingUser}
						folderTree={folderTree}
						currentUserId={currentUserId}
						onSaved={refreshUsers}
						onClose={() => setEditingUser(null)}
					/>
				)}
				{showAddUser && (
					<UserFormDialog
						initial={null}
						folderTree={folderTree}
						currentUserId={currentUserId}
						onSaved={refreshUsers}
						onClose={() => setShowAddUser(false)}
					/>
				)}
		</div>
	);
}

// RenameIcon 在本文件内使用，简单内联一份避免循环依赖
function RenameIcon() {
	return (
		<svg
			className="h-4 w-4"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.8}
			strokeLinecap="round"
			strokeLinejoin="round"
		>
			<path d="M12 20h9" />
			<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
		</svg>
	);
}
