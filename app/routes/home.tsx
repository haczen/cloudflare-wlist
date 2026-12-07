import type { Route } from "./+types/home";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Link, useRevalidator } from "react-router";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { requireAuth } from "~/lib/auth";
import { getAllStorages, initDatabase } from "~/lib/storage";
import {
	getAllFolders,
	getUserFolders,
	buildFolderTree,
	computeVisibleFolders,
	computeFolderAccess,
	type Folder,
} from "~/lib/folders";
import {
	uploadManager,
	filesFromDataTransfer,
	migrateLegacyUploads,
	type EnqueueEntry,
} from "~/lib/upload-manager";
import { UploadTaskPanel } from "~/components/UploadTaskPanel";
import Live2DHome from "~/components/Live2DHome";
import WelcomeDialog from "~/components/WelcomeDialog";

// ---------- 带权限的目录树节点 ----------

export interface FolderNode extends Folder {
	children: FolderNode[];
	access: { list: boolean; download: boolean; upload: boolean };
}

/** 浏览/移动组件实际用到的桶信息（非管理员的 loader 不下发连接配置） */
type BrowserStorage = Pick<StorageInfo, "id" | "name" | "type">;

function enrichFolderTree(
	nodes: ReturnType<typeof buildFolderTree>,
	accessMap: Map<number, { list: boolean; download: boolean; upload: boolean }>
): FolderNode[] {
	return nodes.map((node) => ({
		...node,
		access:
			accessMap.get(node.id) || { list: false, download: false, upload: false },
		children: enrichFolderTree(node.children, accessMap),
	}));
}

// ---------- 网格缩略图：签名直链加载（并发受限），失败回退代理 ----------

/** 同时在途的签名 URL 请求上限：直链省 Workers 流量，但每个缩略图都要 worker 签一次名，限流避免打爆 */
const THUMB_CONCURRENCY = 4;
let thumbActive = 0;
const thumbQueue: Array<() => void> = [];

async function withThumbSlot<T>(fn: () => Promise<T>): Promise<T> {
	while (thumbActive >= THUMB_CONCURRENCY) {
		await new Promise<void>((resolve) => thumbQueue.push(resolve));
	}
	thumbActive++;
	try {
		return await fn();
	} finally {
		thumbActive--;
		thumbQueue.shift()?.();
	}
}

async function fetchThumbSignedUrl(
	storageId: number,
	key: string
): Promise<string | null> {
	try {
		return await withThumbSlot(async () => {
			const res = await fetch(
				apiFileUrl(storageId, key, {
					action: "signed-url",
					thumb: "1",
				})
			);
			if (!res.ok) return null;
			const data = (await res.json()) as { url?: string };
			return data.url || null;
		});
	} catch {
		return null;
	}
}

function ThumbImage({
	storageId,
	objKey,
	name,
}: {
	storageId: number;
	objKey: string;
	name: string;
}) {
	const [signed, setSigned] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		let alive = true;
		void fetchThumbSignedUrl(storageId, objKey).then((url) => {
			if (alive) setSigned(url);
		});
		return () => {
			alive = false;
		};
	}, [storageId, objKey]);

	if (!signed && !failed) {
		return (
			<div className="h-20 w-20 animate-pulse rounded-lg bg-zinc-200 dark:bg-zinc-800" />
		);
	}
	// 签名直链加载失败（如存储端 CORS/网络）→ 回退 Worker 代理
	return (
		<img
			className="h-20 w-20 rounded-lg object-cover"
			src={failed ? apiFileUrl(storageId, objKey) : signed!}
			alt={name}
			loading="lazy"
			onError={() => setFailed(true)}
		/>
	);
}
import { getFileType } from "~/lib/file-utils";
import { apiFileUrl } from "~/lib/api-path";
import { FilePreview } from "~/components/FilePreview";
import {
	AdminPanel,
	StorageFormDialog,
	type StorageInfo,
} from "~/components/admin-panel";
import {
	ConfirmDialog,
	EditFolderDialog,
	LoginDialog,
	NewFolderDialog,
	OfflineDownloadDialog,
	ProfileDialog,
	PromptDialog,
	ShareDialog,
	StatsDialog,
	TextEditorDialog,
	type CurrentUser,
	type EditableFolder,
	type StorageOption,
} from "~/components/dialogs";
import {
	CheckIcon,
	ChevronRightIcon,
	CloseIcon,
	CloudIcon,
	CodeIcon,
	DownloadIcon,
	EyeIcon,
	FileTypeIcon,
	FolderIcon,
	FolderPlusIcon,
	GlobeIcon,
	HomeIcon,
	LinkIcon,
	LoginIcon,
	LogoutIcon,
	MoonIcon,
	MoveIcon,
	MoreIcon,
	RefreshIcon,
	RenameIcon,
	SearchIcon,
	ShareIcon,
	ShieldIcon,
	SpinnerIcon,
	StatsIcon,
	SunIcon,
	StorageIcon,
	TrashIcon,
	UploadIcon,
} from "~/components/icons";

marked.setOptions({ gfm: true, breaks: true });

// ---------- 路由：元信息 + 数据加载 ----------

export function meta({ data }: Route.MetaArgs) {
	const title = data?.siteTitle || "WList";
	return [
		{ title: `${title} - 存储中心` },
		{ name: "description", content: "多网盘聚合的私有存储中心" },
	];
}

export async function loader({ request, context }: Route.LoaderArgs) {
	const db = context.cloudflare.env.DB;
	const siteTitle = context.cloudflare.env.SITE_TITLE || "WList";
	const siteAnnouncement = context.cloudflare.env.SITE_ANNOUNCEMENT || "";
	const chunkSizeMB = parseInt(context.cloudflare.env.CHUNK_SIZE_MB || "10", 10);
	const webdavEnabled =
		(context.cloudflare.env.WEBDAV_ENABLED as string | undefined) === "true";

	if (!db) {
		return {
			isAdmin: false,
			user: null,
			githubEnabled: false,
			folders: [],
			storages: [],
			siteTitle,
			siteAnnouncement,
			chunkSizeMB,
			webdavEnabled: false,
			petModel: "shizuku",
			petAiConfigured: false,
		};
	}

	await initDatabase(db);

	const { user, isAdmin } = await requireAuth(request, db);
	const githubEnabled = !!context.cloudflare.env.GITHUB_CLIENT_ID;
	const identity = user ? { id: user.id, role: user.role } : null;

	// 目录与授权一次取齐，内存计算可见性与权限（逐目录查库是 2N 次 D1 往返）
	const allFolders = await getAllFolders(db);
	const assignedPerms = identity
		? await getUserFolders(db, identity.id)
		: [];

	// 虚拟目录树：管理员全部；用户/访客 = 公开 ∪ 被授权（含子树与祖先链）
	const folders = isAdmin
		? allFolders
		: computeVisibleFolders(allFolders, assignedPerms);

	// 每个目录对当前身份的实际权限
	const accessMap = new Map<
		number,
		{ list: boolean; download: boolean; upload: boolean }
	>();
	if (isAdmin) {
		for (const folder of folders) {
			accessMap.set(folder.id, { list: true, download: true, upload: true });
		}
	} else {
		for (const folder of folders) {
			const access = computeFolderAccess(
				allFolders,
				assignedPerms,
				folder.storageId,
				folder.storagePath
			);
			accessMap.set(folder.id, {
				list: access.list,
				download: access.download,
				upload: access.upload,
			});
		}
	}

	const storages = await getAllStorages(db);

	// 看板娘形象与 AI 开关服务端直读，随 SSR 下发——前端不再发探测请求，
	// 形象加载的串行链少一个往返（这是「出场慢」的主因之一）
	const { getPetModel, readPetAiConfig } = await import("~/lib/pet");
	const [petModel, petAi] = await Promise.all([
		getPetModel(db),
		readPetAiConfig(db),
	]);

	return {
		isAdmin,
		user: user
			? {
					id: user.id,
					username: user.username,
					displayName: user.displayName,
					bio: user.bio,
					avatarUrl: user.avatarUrl,
					role: user.role,
					githubLogin: user.githubLogin,
				}
			: null,
		githubEnabled,
		siteTitle,
		siteAnnouncement,
		chunkSizeMB,
		webdavEnabled,
		petModel,
		petAiConfigured: !!petAi,
		folders: enrichFolderTree(buildFolderTree(folders), accessMap),
		// 桶连接信息（endpoint/AK/桶名等）只给管理员；
		// 其余身份只拿到 UI 所需的 {id, name, type}（loaderData 会随 SSR HTML 下发）
		storages: storages.map((s) =>
			isAdmin
				? {
						id: s.id,
						name: s.name,
						type: s.type,
						endpoint: s.endpoint,
						region: s.region,
						accessKeyId: s.accessKeyId,
						bucket: s.bucket,
						basePath: s.basePath,
						config: s.config,
						isPublic: s.isPublic,
						guestList: s.guestList,
						guestDownload: s.guestDownload,
						guestUpload: s.guestUpload,
						access: { list: true, download: true, upload: true },
					}
				: {
						id: s.id,
						name: s.name,
						type: s.type,
						access: { list: false, download: false, upload: false },
					}
		),
	};
}

// ---------- 类型与工具 ----------

interface S3Object {
	key: string;
	name: string;
	size: number;
	lastModified: string;
	isDirectory: boolean;
	/** 聚合盘文件：key 为 pool:<fileId>，操作走 /api/pool */
	pool?: boolean;
	fileId?: string;
	/** 聚合盘分片分布摘要（如 "6 片 · 3 盘"），title 显示明细 */
	poolBuckets?: string;
	poolDetail?: string;
	/** 聚合盘：当前登录用户是否上传者（删除/重命名入口依据，访客恒 false） */
	mine?: boolean;
	/** 聚合盘：上传者显示名（仅管理员列表数据里有） */
	uploader?: string;
}

/** 除百度网盘（不支持分块）外全部支持 */
function supportsMultipart(type?: string): boolean {
	return type !== "baiduyun";
}

function formatBytes(bytes: number): string {
	if (!bytes || bytes <= 0) return "-";
	const units = ["B", "KB", "MB", "GB", "TB"];
	let i = 0;
	let v = bytes;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDate(dateStr: string): string {
	if (!dateStr) return "-";
	const date = new Date(dateStr);
	if (Number.isNaN(date.getTime())) return "-";
	return date.toLocaleString("zh-CN", { hour12: false });
}

/** 目录 key 去掉尾部斜杠用于导航；文件 key 原样 */
function normalizeDirPath(key: string): string {
	return key.replace(/\/+$/, "");
}

// ---------- 本地弹窗外壳（与 dialogs.tsx 的 ModalShell 同款式） ----------

function Modal({
	title,
	onClose,
	children,
	footer,
	width = "max-w-md",
}: {
	title: string;
	onClose: () => void;
	children: React.ReactNode;
	footer?: React.ReactNode;
	width?: string;
}) {
	useEffect(() => {
		const handler = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		window.addEventListener("keydown", handler);
		return () => window.removeEventListener("keydown", handler);
	}, [onClose]);

	return (
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
			onClick={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<div
				className={`w-full ${width} overflow-hidden rounded-2xl bg-white shadow-2xl dark:bg-zinc-900`}
			>
				<div className="flex items-center justify-between border-b border-zinc-200 px-5 py-3.5 dark:border-zinc-800">
					<h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
						{title}
					</h3>
					<button type="button" className="btn-ghost !px-1.5" onClick={onClose}>
						<CloseIcon className="h-4 w-4" />
					</button>
				</div>
				<div className="max-h-[70vh] overflow-auto px-5 py-4">{children}</div>
				{footer && (
					<div className="flex justify-end gap-2 border-t border-zinc-200 px-5 py-3 dark:border-zinc-800">
						{footer}
					</div>
				)}
			</div>
		</div>
	);
}

// ---------- 移动到指定文件夹 ----------

function MoveDialog({
	storage,
	obj,
	rootPath,
	onMoved,
	onClose,
}: {
	storage: BrowserStorage;
	obj: S3Object;
	/** 当前虚拟目录的桶内根路径（移动目标限制在该目录树内，避免暴露桶内原始路径） */
	rootPath: string;
	onMoved: () => void;
	onClose: () => void;
}) {
	const [folders, setFolders] = useState<string[] | null>(null);
	const [dest, setDest] = useState(rootPath);
	const [moving, setMoving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// 递归枚举虚拟目录内的全部文件夹作为目标选项
	useEffect(() => {
		let cancelled = false;
		const collected: string[] = [];
		const walk = async (prefix: string) => {
			if (cancelled) return;
			try {
				const res = await fetch(
					apiFileUrl(storage.id, prefix, { action: "list" })
				);
				if (!res.ok) return;
				const data = (await res.json()) as { objects?: S3Object[] };
				for (const item of data.objects || []) {
					if (item.isDirectory) {
						const clean = normalizeDirPath(item.key);
						collected.push(clean);
						if (collected.length < 500) {
							await walk(clean);
						}
					}
				}
			} catch {
				// 单个目录失败忽略
			}
		};
		(async () => {
			await walk(rootPath);
			if (!cancelled) setFolders(collected);
		})();
		return () => {
			cancelled = true;
		};
	}, [storage.id, rootPath]);

	const currentDir = normalizeDirPath(obj.key).split("/").slice(0, -1).join("/");
	// 显示名：去掉虚拟目录根前缀，用户看到的是目录树视角而非桶内原始路径
	const rel = (p: string) =>
		rootPath && (p === rootPath || p.startsWith(rootPath + "/"))
			? p.slice(rootPath.length + 1) || "/"
			: p;

	const handleMove = async (event: React.FormEvent) => {
		event.preventDefault();
		setMoving(true);
		setError(null);
		try {
			const res = await fetch(
				apiFileUrl(storage.id, obj.key, { action: "move" }),
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ destPath: dest }),
				}
			);
			if (!res.ok) {
				const data = (await res.json()) as { error?: string };
				throw new Error(data.error || "移动失败");
			}
			onMoved();
			onClose();
		} catch (err) {
			setError(err instanceof Error ? err.message : "移动失败");
		} finally {
			setMoving(false);
		}
	};

	return (
		<Modal
			title={`移动「${obj.name}」`}
			onClose={onClose}
			footer={
				<>
					<button type="button" className="btn-ghost" onClick={onClose}>
						取消
					</button>
					<button
						type="submit"
						form="wlist-move-form"
						className="btn-primary"
						disabled={moving || folders === null}
					>
						{moving && <SpinnerIcon className="h-4 w-4 animate-spin" />}
						移动
					</button>
				</>
			}
		>
			<form id="wlist-move-form" className="space-y-3" onSubmit={handleMove}>
				<div>
					<label className="mb-1 block text-xs font-medium text-zinc-600 dark:text-zinc-400">
						目标文件夹
					</label>
					{folders === null ? (
						<div className="flex items-center gap-2 py-2 text-sm text-zinc-500">
							<SpinnerIcon className="h-4 w-4 animate-spin" />
							正在枚举文件夹…
						</div>
					) : (
						<select
							className="input"
							value={dest}
							onChange={(event) => setDest(event.target.value)}
						>
							<option value={rootPath}>
								/（{rootPath ? "当前目录" : "桶根目录"}）
							</option>
							{folders.map((folder) => (
								<option key={folder} value={folder}>
									/{rel(folder)}
								</option>
							))}
						</select>
					)}
				</div>
				{currentDir && currentDir !== rootPath && (
					<p className="text-xs text-zinc-500">当前位于 /{rel(currentDir)}</p>
				)}
				{error && (
					<p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600 dark:bg-red-950/40 dark:text-red-400">
						{error}
					</p>
				)}
			</form>
		</Modal>
	);
}

// ---------- 文件浏览器 ----------

/** 上次聚合盘上传「云桶+TG」的选择（模块级：会话内记住，下次默认同选项） */
let lastPoolWithTg = false;

function FileBrowser({
	storage,
	isAdmin,
	chunkSizeMB,
	initialPath,
	rootLabel,
	currentFolderId,
	folderAccess,
	folderMode,
	isTransferDisk,
	tgPoolOption,
	storageOptions,
	onFoldersChanged,
}: {
	storage: BrowserStorage;
	isAdmin: boolean;
	chunkSizeMB: number;
	/** 侧边栏进入时的起始路径 */
	initialPath: string;
	/** 面包屑根名称（目录名或桶名） */
	rootLabel: string;
	/** 当前所在虚拟目录 ID（用于在其下建子目录），浏览桶根时为 null */
	currentFolderId: number | null;
	/** 当前虚拟目录的访问权限（管理员忽略） */
	folderAccess: { list: boolean; download: boolean; upload: boolean };
	/** 聚合盘目录：列表/上传/下载/删除全部走聚合通道 */
	folderMode: "normal" | "pool";
	/** 传输盘（pool + 公开 + 访客可传）：只有这类目录展示「公共传输盘」横幅并参与 7 天保留 */
	isTransferDisk: boolean;
	/** 聚合盘上传时可勾选「包含 Telegram」（已配置 TG 盘且已登录；访客为 false） */
	tgPoolOption: boolean;
	/** 当前用户可上传的桶（供"新建文件"对话框选择目标） */
	storageOptions: StorageOption[];
	/** 目录树变更后刷新侧边栏 */
	onFoldersChanged: () => void;
}) {
	// 权限：管理员全通；否则来自所在虚拟目录
	const canList = isAdmin || folderAccess.list;
	const canDownload = isAdmin || folderAccess.download;
	const canUpload = isAdmin || folderAccess.upload;
	// 重命名 / 移动 / 删除 / 离线下载仅管理员
	const canManage = isAdmin;

	// 浏览状态
	const [path, setPath] = useState(
		(initialPath || "").replace(/^\/+|\/+$/g, "")
	);
	const [objects, setObjects] = useState<S3Object[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");

	// 界面状态
	const [searchQuery, setSearchQuery] = useState("");
	const [deepSearch, setDeepSearch] = useState(false);
	const [deepResults, setDeepResults] = useState<S3Object[] | null>(null);
	const [deepLoading, setDeepLoading] = useState(false);
	const [viewMode, setViewMode] = useState<"list" | "grid">("list");
	// 排序：默认按修改时间倒序（传输盘找刚传的文件），选择持久化到 localStorage
	const [sortKey, setSortKey] = useState<"name" | "size" | "lastModified">(
		() =>
			(["name", "size", "lastModified"] as const).includes(
				localStorage.getItem("wlist-sort-key") as "name" | "size" | "lastModified"
			)
				? (localStorage.getItem("wlist-sort-key") as "name" | "size" | "lastModified")
				: "lastModified"
	);
	const [sortDir, setSortDir] = useState<"asc" | "desc">(
		() =>
			localStorage.getItem("wlist-sort-dir") === "asc" ? "asc" : "desc"
	);
	useEffect(() => {
		try {
			localStorage.setItem("wlist-sort-key", sortKey);
			localStorage.setItem("wlist-sort-dir", sortDir);
		} catch {
			/* 隐私模式等场景忽略 */
		}
	}, [sortKey, sortDir]);
	const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());
	const [cursor, setCursor] = useState(-1);
	const [contextMenu, setContextMenu] = useState<{
		x: number;
		y: number;
		obj: S3Object;
	} | null>(null);
	const [dragOver, setDragOver] = useState(false);
	const [readme, setReadme] = useState<string | null>(null);

	// 上传
	const fileInputRef = useRef<HTMLInputElement>(null);

	// 弹窗
	const [previewFile, setPreviewFile] = useState<S3Object | null>(null);
	const [confirmState, setConfirmState] = useState<{
		title: string;
		message: React.ReactNode;
		confirmText?: string;
		onConfirm: () => void | Promise<void>;
	} | null>(null);
	const [promptState, setPromptState] = useState<{
		title: string;
		label?: string;
		initialValue?: string;
		placeholder?: string;
		confirmText?: string;
		onSubmit: (value: string) => void | Promise<void>;
	} | null>(null);
	const [moveTarget, setMoveTarget] = useState<S3Object | null>(null);
	const [shareTarget, setShareTarget] = useState<S3Object | null>(null);
	const [showStats, setShowStats] = useState(false);
	const [showOffline, setShowOffline] = useState(false);
	/** null=关闭；{existing}=编辑已有文件；{}=新建 */
	const [editorState, setEditorState] = useState<{
		existing?: S3Object;
	} | null>(null);
	const [showNewFolder, setShowNewFolder] = useState(false);

	// 切换存储时重置（组件本身按 storageId+path 重挂载，这里兜底）
	useEffect(() => {
		setSearchQuery("");
		setDeepResults(null);
		setDeepSearch(false);
		setReadme(null);
	}, [storage.id, initialPath]);

	// 列表请求序号：快速切换目录时丢弃过期响应（A 的慢响应不得覆盖 B 的列表）
	const listSeqRef = useRef(0);

	const loadFiles = useCallback(async () => {
		const seq = ++listSeqRef.current;
		if (!canList) {
			setLoading(false);
			return;
		}
		setLoading(true);
		setError("");
		try {
			// 聚合盘目录：清单来自 D1（pool_files），不列桶
			if (folderMode === "pool" && currentFolderId !== null) {
				const res = await fetch(
					`/api/pool?folderId=${currentFolderId}`,
					{ cache: "no-store" }
				);
				if (seq !== listSeqRef.current) return;
				if (res.ok) {
					const data = (await res.json()) as {
						files?: Array<{
							id: string;
							name: string;
							size: number;
							chunks: number;
							createdAt: string;
							buckets?: Array<{ name: string; count: number }>;
							mine?: boolean;
							uploader?: string;
						}>;
					};
					setObjects(
						(data.files || []).map((f) => ({
							key: `pool:${f.id}`,
							fileId: f.id,
							pool: true,
							name: f.name,
							size: f.size,
							lastModified: f.createdAt,
							isDirectory: false,
							mine: f.mine === true,
							uploader: f.uploader,
							poolBuckets:
								f.buckets && f.buckets.length > 0
									? `${f.chunks} 片 · ${f.buckets.length} 盘`
									: undefined,
							poolDetail:
								f.buckets && f.buckets.length > 0
									? `分片分布：${f.buckets
											.map((b) => `${b.name} ×${b.count}`)
											.join("、")}${f.uploader ? ` · 上传者：${f.uploader}` : ""}`
									: undefined,
						}))
					);
				} else {
					const data = (await res.json().catch(() => ({}))) as { error?: string };
					setObjects([]);
					setError(data.error || "加载失败");
				}
				return;
			}
			const res = await fetch(apiFileUrl(storage.id, path, { action: "list" }));
			if (seq !== listSeqRef.current) return;
			if (res.ok) {
				const data = (await res.json()) as { objects?: S3Object[] };
				if (seq !== listSeqRef.current) return;
				setObjects(data.objects || []);
			} else {
				const data = (await res.json()) as { error?: string };
				if (seq !== listSeqRef.current) return;
				setObjects([]);
				setError(data.error || "加载失败");
			}
		} catch {
			if (seq !== listSeqRef.current) return;
			setObjects([]);
			setError("网络错误");
		} finally {
			if (seq === listSeqRef.current) {
				setLoading(false);
			}
		}
	}, [storage.id, path, canList, folderMode, currentFolderId]);

	useEffect(() => {
		loadFiles();
		setSelectedKeys(new Set());
		setCursor(-1);
	}, [loadFiles]);

	// 目录 README.md 自动渲染
	useEffect(() => {
		setReadme(null);
		if (!objects.length) return;
		const readmeFile = objects.find(
			(obj) => !obj.isDirectory && /^readme\.md$/i.test(obj.name)
		);
		if (!readmeFile || !canDownload) return;
		let cancelled = false;
		(async () => {
			try {
				const res = await fetch(
					apiFileUrl(storage.id, readmeFile.key, {
						action: "download",
						inline: "1",
					})
				);
				if (!res.ok) return;
				const text = await res.text();
				const html = await marked.parse(text);
				if (!cancelled) {
					// marked 输出可能携带桶内文件自带的原始 HTML/脚本，注入前必须净化
					setReadme(
						typeof html === "string" ? DOMPurify.sanitize(html) : null
					);
				}
			} catch {
				// README 拉取失败静默忽略
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [objects, storage.id, canDownload]);

	// ---------- 导航 ----------

	const navigateTo = (newPath: string) => {
		setPath(newPath.replace(/^\/+/, "").replace(/\/+$/, ""));
	};

	const goUp = useCallback(() => {
		setPath((prev) => {
			const parts = prev.split("/").filter(Boolean);
			parts.pop();
			return parts.join("/");
		});
	}, []);

	// ---------- 过滤 / 排序 ----------

	const visibleObjects = useMemo(() => {
		const list = deepSearch && deepResults !== null ? deepResults : objects;
		const filtered = searchQuery.trim()
			? list.filter((obj) =>
					obj.name.toLowerCase().includes(searchQuery.trim().toLowerCase())
				)
			: list;
		const dir = sortDir === "asc" ? 1 : -1;
		return [...filtered].sort((a, b) => {
			// 文件夹永远排在文件前面
			if (a.isDirectory !== b.isDirectory) {
				return a.isDirectory ? -1 : 1;
			}
			let cmp = 0;
			if (sortKey === "name") {
				cmp = a.name.localeCompare(b.name, "zh-CN");
			} else if (sortKey === "size") {
				cmp = a.size - b.size;
			} else {
				cmp = (a.lastModified || "").localeCompare(b.lastModified || "");
			}
			return cmp * dir;
		});
	}, [objects, deepSearch, deepResults, searchQuery, sortKey, sortDir]);

	const allVisibleSelected =
		visibleObjects.length > 0 &&
		visibleObjects.every((obj) => selectedKeys.has(obj.key));

	// ---------- 深度搜索（递归遍历子目录） ----------

	const runDeepSearch = useCallback(
		async (query: string) => {
			if (!query.trim()) {
				setDeepResults(null);
				return;
			}
			setDeepLoading(true);
			const results: S3Object[] = [];
			let visitedDirs = 0;
			const walk = async (prefix: string) => {
				if (visitedDirs >= 300 || results.length >= 500) return;
				visitedDirs++;
				try {
					const res = await fetch(
						apiFileUrl(storage.id, prefix, { action: "list" })
					);
					if (!res.ok) return;
					const data = (await res.json()) as { objects?: S3Object[] };
					for (const obj of data.objects || []) {
						if (obj.isDirectory) {
							await walk(obj.key);
						} else if (
							obj.name.toLowerCase().includes(query.trim().toLowerCase())
						) {
							results.push(obj);
						}
					}
				} catch {
					// 单个目录失败忽略
				}
			};
			await walk(path);
			setDeepResults(results);
			setDeepLoading(false);
		},
		[storage.id, path]
	);

	// ---------- 上传 ----------
	// 统一走 uploadManager：多任务并发 + 断点续传 + 刷新恢复（lib/upload-manager.ts）
	// 聚合盘上传前先选分布方式（TG 按次勾选、记住上次选择；访客/未配置 TG 盘直接云桶平分）
	const pendingPoolUploadRef = useRef<EnqueueEntry[] | null>(null);
	const [poolPickOpen, setPoolPickOpen] = useState(false);
	const [poolPickCount, setPoolPickCount] = useState(0);
	const [poolWithTg, setPoolWithTg] = useState(lastPoolWithTg);
	/** 入队去重提示（同名同大小任务已在队列）：显示 8 秒自动消失 */
	const [uploadHint, setUploadHint] = useState("");
	useEffect(() => {
		if (!uploadHint) return;
		const t = setTimeout(() => setUploadHint(""), 8000);
		return () => clearTimeout(t);
	}, [uploadHint]);

	const doUpload = (entries: EnqueueEntry[], withTg: boolean) => {
		// R2/S3 分块最小 5MB，最大 5GB，夹紧到安全区间
		const chunkSize = Math.min(Math.max(chunkSizeMB, 5), storage.type === "workers_assets" ? 20 : 5120) * 1024 * 1024;
		const { skipped } = uploadManager.enqueue(entries, {
			storageId: storage.id,
			path,
			chunkSize,
			multipartSupported: supportsMultipart(storage.type),
			serialized: storage.type === "workers_assets",
			// 聚合盘目录：走跨桶分片通道（服务端决定分布）
			...(folderMode === "pool" && currentFolderId !== null
				? { pool: { folderId: currentFolderId, includeTg: withTg } }
				: {}),
		});
		// 同名同大小的任务已在队列（上传中/排队/暂停）：明确告知，避免「点了没反应」
		if (skipped.length > 0) {
			setUploadHint(
				`跳过 ${skipped.length} 个文件：${skipped.join("、")} —— 同名同大小的任务已在队列中（可暂停/取消原任务后再传）`
			);
		}
	};

	const enqueueUploads = (entries: EnqueueEntry[]) => {
		if (entries.length === 0 || !canUpload) return;
		if (folderMode === "pool" && tgPoolOption) {
			pendingPoolUploadRef.current = entries;
			setPoolPickCount(entries.length);
			setPoolPickOpen(true);
			return;
		}
		doUpload(entries, false);
	};

	const closePoolPick = () => {
		pendingPoolUploadRef.current = null;
		setPoolPickOpen(false);
	};
	const confirmPoolPick = () => {
		const entries = pendingPoolUploadRef.current ?? [];
		pendingPoolUploadRef.current = null;
		setPoolPickOpen(false);
		lastPoolWithTg = poolWithTg;
		doUpload(entries, poolWithTg);
	};

	const handleUploadInput = (event: React.ChangeEvent<HTMLInputElement>) => {
		const files = event.target.files;
		if (!files || files.length === 0) return;
		enqueueUploads(Array.from(files, (file) => ({ file })));
		event.target.value = "";
	};

	// Ctrl+V 粘贴文件直接上传到当前目录
	useEffect(() => {
		if (!canUpload) return;
		const onPaste = (event: ClipboardEvent) => {
			const files = event.clipboardData?.files;
			if (files && files.length > 0) {
				event.preventDefault();
				enqueueUploads(Array.from(files, (file) => ({ file })));
			}
		};
		document.addEventListener("paste", onPaste);
		return () => document.removeEventListener("paste", onPaste);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [canUpload, path, storage.id, storage.type, chunkSizeMB]);

	// 上传完成后刷新当前存储的文件列表（防抖合并连续完成；不打断在跑的其他任务）
	const loadFilesRef = useRef(loadFiles);
	useEffect(() => {
		loadFilesRef.current = loadFiles;
	});
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | null = null;
		const unsub = uploadManager.onFinish((task) => {
			if (task.storageId !== storage.id) return;
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => {
				timer = null;
				loadFilesRef.current();
			}, 400);
		});
		return () => {
			unsub();
			if (timer) clearTimeout(timer);
		};
	}, [storage.id]);

	// 拖拽上传（保留文件句柄，刷新后可一键恢复续传）
	const handleDrop = (event: React.DragEvent) => {
		event.preventDefault();
		setDragOver(false);
		if (!canUpload) return;
		void filesFromDataTransfer(event.dataTransfer).then(enqueueUploads);
	};

	// ---------- 文件操作 ----------

	const openObject = (obj: S3Object) => {
		if (obj.isDirectory) {
			navigateTo(normalizeDirPath(obj.key));
			return;
		}
		// 一切文件先开预览：已知类型按类型渲染，未知类型在预览内做内容嗅探
		// （文本就地显示，二进制给下载引导）——比点击直接下载更可控
		setPreviewFile(obj);
	};

	const downloadObject = (obj: S3Object) => {
		if (obj.isDirectory || !canDownload) return;
		// 聚合盘：Worker 顺序拼接各桶分片，直接下载
		if (obj.pool && obj.fileId) {
			window.location.href = `/api/pool/${obj.fileId}?download=1`;
			return;
		}
		const trigger = (href: string, fallbackName?: string) => {
			const link = document.createElement("a");
			link.href = href;
			if (fallbackName) link.download = fallbackName;
			document.body.appendChild(link);
			link.click();
			link.remove();
		};
		// 优先预签名直链（不占 Workers 流量、免费额度不消耗、无网关限速）；
		// 直链生成失败再回退 Workers 代理下载
		void (async () => {
			try {
				const res = await fetch(
					apiFileUrl(storage.id, obj.key, {
						action: "signed-url",
						disposition: "attachment",
					})
				);
				const data = (await res.json()) as { url?: string };
				if (res.ok && data.url) {
					trigger(data.url);
					return;
				}
			} catch {
				// 走代理
			}
			trigger(
				apiFileUrl(storage.id, obj.key, { action: "download" }),
				obj.name
			);
		})();
	};

	/** 复制预签名直链（仅文件） */
	const copySignedLink = async (obj: S3Object) => {
		if (obj.isDirectory) return;
		try {
			// 聚合盘：直接复制下载端点（公开目录访客也可用）
			if (obj.pool && obj.fileId) {
				await navigator.clipboard.writeText(
					`${window.location.origin}/api/pool/${obj.fileId}?download=1`
				);
				window.alert("下载链接已复制到剪贴板");
				return;
			}
			const res = await fetch(
				apiFileUrl(storage.id, obj.key, { action: "signed-url" })
			);
			const data = (await res.json()) as { url?: string; error?: string };
			if (!res.ok || !data.url) {
				throw new Error(data.error || "生成直链失败");
			}
			await navigator.clipboard.writeText(data.url);
			window.alert("直链已复制到剪贴板");
		} catch (err) {
			window.alert(err instanceof Error ? err.message : "复制失败");
		}
	};

	const deleteObject = (obj: S3Object) => {
		const isDir = obj.isDirectory;
		setConfirmState({
			title: isDir ? "删除文件夹" : "删除文件",
			confirmText: "删除",
			message: isDir
				? `确定删除文件夹「${obj.name}」及其全部内容？此操作不可恢复。`
				: `确定删除「${obj.name}」？此操作不可恢复。`,
			onConfirm: async () => {
				// 聚合盘：删各桶分片 + 清单
				if (obj.pool && obj.fileId) {
					const res = await fetch(`/api/pool/${obj.fileId}`, {
						method: "DELETE",
					});
					if (!res.ok) {
						const data = (await res.json().catch(() => ({}))) as { error?: string };
						window.alert(data.error || "删除失败");
						return;
					}
					loadFiles();
					return;
				}
				const res = await fetch(
					apiFileUrl(storage.id, obj.key, isDir ? { action: "rmdir" } : {}),
					{ method: "DELETE" }
				);
				if (!res.ok) {
					const data = (await res.json()) as { error?: string };
					window.alert(data.error || "删除失败");
					return;
				}
				loadFiles();
			},
		});
	};

	const renameObject = (obj: S3Object) => {
		setPromptState({
			title: "重命名",
			label: "新名称（不能包含 /）",
			initialValue: obj.name,
			confirmText: "重命名",
			onSubmit: async (newName) => {
				if (newName === obj.name) return;
				// 聚合盘：只改 D1 清单，零数据搬移
				if (obj.pool && obj.fileId) {
					const res = await fetch(
						`/api/pool/${obj.fileId}?action=rename`,
						{
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({ name: newName }),
						}
					);
					if (!res.ok) {
						const data = (await res.json().catch(() => ({}))) as { error?: string };
						window.alert(data.error || "重命名失败");
						return;
					}
					loadFiles();
					return;
				}
				const res = await fetch(
					apiFileUrl(storage.id, obj.key, { action: "rename" }),
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ newName }),
					}
				);
				if (!res.ok) {
					const data = (await res.json()) as { error?: string };
					window.alert(data.error || "重命名失败");
					return;
				}
				loadFiles();
			},
		});
	};

	const createFolder = () => {
		setShowNewFolder(true);
	};

	// ---------- 选择与批量操作 ----------

	const toggleSelect = (key: string) => {
		setSelectedKeys((prev) => {
			const next = new Set(prev);
			if (next.has(key)) {
				next.delete(key);
			} else {
				next.add(key);
			}
			return next;
		});
	};

	const toggleSelectAll = () => {
		setSelectedKeys((prev) => {
			const next = new Set(prev);
			if (allVisibleSelected) {
				for (const obj of visibleObjects) {
					next.delete(obj.key);
				}
			} else {
				for (const obj of visibleObjects) {
					next.add(obj.key);
				}
			}
			return next;
		});
	};

	const batchDelete = () => {
		const folders = objects.filter(
			(obj) => obj.isDirectory && selectedKeys.has(obj.key)
		);
		const files = objects.filter(
			(obj) => !obj.isDirectory && selectedKeys.has(obj.key)
		);
		if (folders.length + files.length === 0) return;
		setConfirmState({
			title: "批量删除",
			confirmText: "全部删除",
			message: `确定删除 ${files.length} 个文件和 ${folders.length} 个文件夹（含其中所有内容）？此操作不可恢复。`,
			onConfirm: async () => {
				let failed = 0;
				// 聚合盘文件走各自删除端点（每桶一次批量请求，服务端处理）。
				// 非管理员只能删自己上传的：别人的跳过并在结束后提示，避免逐个 403 弹窗
				const allPool = files.filter((f) => f.pool && f.fileId);
				const poolFiles = isAdmin ? allPool : allPool.filter((f) => f.mine);
				const skipped = allPool.length - poolFiles.length;
				for (const pf of poolFiles) {
					try {
						const res = await fetch(`/api/pool/${pf.fileId}`, {
							method: "DELETE",
						});
						if (!res.ok) failed++;
					} catch {
						failed++;
					}
				}
				const normalFiles = files.filter((f) => !(f.pool && f.fileId));
				for (const folder of folders) {
					try {
						const res = await fetch(
							apiFileUrl(storage.id, folder.key, { action: "rmdir" }),
							{ method: "DELETE" }
						);
						if (!res.ok) failed++;
					} catch {
						failed++;
					}
				}
				if (normalFiles.length > 0) {
					// 文件走批量删除端点：一次请求删全部（S3 单请求可删 1000 个 key）
					try {
						const res = await fetch(
							apiFileUrl(storage.id, "", { action: "batch-delete" }),
							{
								method: "POST",
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({
									paths: normalFiles.map((f) => f.key),
								}),
							}
						);
						if (!res.ok) failed += normalFiles.length;
					} catch {
						failed += normalFiles.length;
					}
				}
				if (failed > 0) {
					window.alert(`删除完成，${failed} 个项目失败`);
				} else if (skipped > 0) {
					window.alert(
						`已删除自己上传的 ${poolFiles.length} 个文件；另外 ${skipped} 个是别人上传的，不能删除`
					);
				}
				setSelectedKeys(new Set());
				loadFiles();
			},
		});
	};

	const batchDownload = () => {
		const files = objects.filter(
			(obj) => !obj.isDirectory && selectedKeys.has(obj.key)
		);
		files.forEach((file, index) => {
			setTimeout(() => downloadObject(file), index * 400);
		});
	};

	// ---------- 键盘流（列表无输入焦点时生效） ----------

	const anyModalOpen =
		!!previewFile ||
		!!confirmState ||
		!!promptState ||
		!!moveTarget ||
		!!shareTarget ||
		!!editorState ||
		showStats ||
		showOffline ||
		!!contextMenu;

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (anyModalOpen || !canList) return;
			const target = event.target as HTMLElement;
			if (
				target.tagName === "INPUT" ||
				target.tagName === "TEXTAREA" ||
				target.tagName === "SELECT" ||
				target.isContentEditable
			) {
				return;
			}
			if (visibleObjects.length === 0) return;

			const move = (delta: number) => {
				event.preventDefault();
				setCursor((prev) => {
					if (prev === -1) return delta > 0 ? 0 : visibleObjects.length - 1;
					return Math.min(Math.max(prev + delta, 0), visibleObjects.length - 1);
				});
			};

			switch (event.key) {
				case "j":
				case "ArrowDown":
					move(1);
					break;
				case "k":
				case "ArrowUp":
					move(-1);
					break;
				case "Enter": {
					if (cursor >= 0 && cursor < visibleObjects.length) {
						event.preventDefault();
						openObject(visibleObjects[cursor]);
					}
					break;
				}
				case " ": {
					if (cursor >= 0 && cursor < visibleObjects.length) {
						event.preventDefault();
						toggleSelect(visibleObjects[cursor].key);
					}
					break;
				}
				case "Backspace":
					event.preventDefault();
					if (!deepSearch) goUp();
					break;
				case "Escape":
					setSelectedKeys(new Set());
					setCursor(-1);
					break;
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [
		anyModalOpen,
		canList,
		visibleObjects,
		cursor,
		deepSearch,
		goUp,
	]);

	// 点击任意处关闭右键菜单
	useEffect(() => {
		if (!contextMenu) return;
		const close = () => setContextMenu(null);
		window.addEventListener("click", close);
		window.addEventListener("scroll", close, true);
		return () => {
			window.removeEventListener("click", close);
			window.removeEventListener("scroll", close, true);
		};
	}, [contextMenu]);

	// ---------- 渲染 ----------

	if (!canList && !canUpload) {
		return (
			<div className="flex flex-1 flex-col items-center justify-center gap-3 p-10 text-center">
				<ShieldIcon className="h-10 w-10 text-zinc-400" />
				<p className="text-sm text-zinc-500">该存储未开放访客访问</p>
			</div>
		);
	}

	const pathSegments = path ? path.split("/") : [];

	return (
		<div className="flex h-full min-h-0 flex-col">
			{/* 工具栏 */}
			<div className="flex flex-wrap items-center gap-2 border-b border-zinc-200 bg-white/80 px-4 py-2.5 backdrop-blur dark:border-zinc-800 dark:bg-zinc-900/80">
				{/* 返回上级 */}
				{(path !== "" || deepSearch) && (
					<button
						type="button"
						className="btn-ghost !px-2"
						title="返回上级 (Backspace)"
						onClick={() => {
							if (deepSearch) {
								setDeepSearch(false);
								setDeepResults(null);
								setSearchQuery("");
							} else {
								goUp();
							}
						}}
					>
						<ChevronRightIcon className="h-4 w-4 rotate-180" />
					</button>
				)}

				{/* 面包屑 */}
				<nav className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto text-sm">
					<button
						type="button"
						className="flex shrink-0 items-center gap-1 rounded px-1.5 py-1 font-medium text-zinc-700 hover:bg-zinc-200/70 dark:text-zinc-300 dark:hover:bg-zinc-800/70"
						onClick={() => {
							setDeepSearch(false);
							setDeepResults(null);
							navigateTo("");
						}}
					>
						<HomeIcon className="h-4 w-4" />
						{rootLabel}
					</button>
					{pathSegments.map((segment, index) => {
						const target = pathSegments.slice(0, index + 1).join("/");
						return (
							<span key={target} className="flex shrink-0 items-center gap-1">
								<ChevronRightIcon className="h-3.5 w-3.5 text-zinc-400" />
								<button
									type="button"
									className="rounded px-1.5 py-1 text-zinc-600 hover:bg-zinc-200/70 dark:text-zinc-400 dark:hover:bg-zinc-800/70"
									onClick={() => navigateTo(target)}
								>
									{segment}
								</button>
							</span>
						);
					})}
				</nav>

				{/* 搜索 */}
				<div className="relative">
					<SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-400" />
					<input
						className="input !w-44 !py-1 pl-8"
						placeholder={deepSearch ? "深度搜索本目录…" : "过滤当前目录…"}
						value={searchQuery}
						onChange={(event) => {
							setSearchQuery(event.target.value);
							if (deepSearch) setDeepResults(null);
						}}
						onKeyDown={(event) => {
							if (
								event.key === "Enter" &&
								deepSearch &&
								searchQuery.trim()
							) {
								runDeepSearch(searchQuery);
							}
						}}
					/>
				</div>
				<button
					type="button"
					className={`btn-ghost !px-2 !text-xs ${deepSearch ? "!text-accent-600 dark:!text-accent-400" : ""}`}
					title="深度搜索：递归遍历子目录查找（最多 300 个目录）"
					onClick={() => {
						setDeepSearch((prev) => !prev);
						setDeepResults(null);
					}}
				>
					{deepSearch ? "深度" : "过滤"}
				</button>
				{deepSearch && deepResults === null && searchQuery.trim() && (
					<button
						type="button"
						className="btn-outline !px-2 !py-1 !text-xs"
						onClick={() => runDeepSearch(searchQuery)}
					>
						{deepLoading ? (
							<SpinnerIcon className="h-3.5 w-3.5 animate-spin" />
						) : (
							"搜索"
						)}
					</button>
				)}

				{/* 视图切换 */}
				<div className="flex overflow-hidden rounded-lg border border-zinc-300 text-xs dark:border-zinc-700">
					{(["list", "grid"] as const).map((mode) => (
						<button
							key={mode}
							type="button"
							className={`px-2.5 py-1.5 transition-colors ${
								viewMode === mode
									? "bg-accent-600 text-white"
									: "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-400 dark:hover:bg-zinc-800"
							}`}
							onClick={() => setViewMode(mode)}
						>
							{mode === "list" ? "列表" : "网格"}
						</button>
					))}
				</div>

				<button
					type="button"
					className="btn-ghost !px-2"
					title="刷新"
					onClick={() => {
						setDeepResults(null);
						loadFiles();
					}}
				>
					<RefreshIcon className="h-4 w-4" />
				</button>

				{canManage && (
					<>
						<button
							type="button"
							className="btn-ghost !px-2"
							title="存储统计"
							onClick={() => setShowStats(true)}
						>
							<StatsIcon className="h-4 w-4" />
						</button>
						<button
							type="button"
							className="btn-ghost !px-2"
							title="离线下载（从 URL 转存）"
							onClick={() => setShowOffline(true)}
							hidden={folderMode === "pool"}
						>
							<LinkIcon className="h-4 w-4" />
						</button>
						<button
							type="button"
							className="btn-ghost !px-2"
							title="新建文件夹"
							onClick={createFolder}
							hidden={folderMode === "pool"}
						>
							<FolderPlusIcon className="h-4 w-4" />
						</button>
					</>
				)}
				{canUpload && (
					<button
						type="button"
						className="btn-outline !px-2 !text-xs"
						title="在线新建文本文件（.txt / .md / 代码…）"
						onClick={() => setEditorState({})}
					>
						+ 文件
					</button>
				)}
				{canUpload && (
					<button
						type="button"
						className="btn-primary"
						onClick={() => fileInputRef.current?.click()}
					>
						<UploadIcon className="h-4 w-4" />
						上传
					</button>
				)}
				<input
					ref={fileInputRef}
					type="file"
					multiple
					className="hidden"
					onChange={handleUploadInput}
				/>
			</div>

			{/* 聚合盘上传分布选择（Telegram 按次参与） */}
			{poolPickOpen && (
				<div
					className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
					onClick={closePoolPick}
				>
					<div
						className="w-full max-w-sm rounded-xl border border-zinc-200 bg-white p-4 shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
						onClick={(e) => e.stopPropagation()}
					>
						<h3 className="text-sm font-semibold text-zinc-800 dark:text-zinc-100">
							📦 分布方式
						</h3>
						<p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
							本次上传 {poolPickCount} 个文件，分片怎么放：
						</p>
						<div className="mt-3 space-y-2">
							<label
								className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition ${
									!poolWithTg
										? "border-accent-400 bg-accent-50/60 dark:border-accent-500 dark:bg-accent-500/10"
										: "border-zinc-200 dark:border-zinc-700"
								}`}
							>
								<input
									type="radio"
									name="pool-dist"
									className="mt-0.5 h-4 w-4 accent-blue-600"
									checked={!poolWithTg}
									onChange={() => setPoolWithTg(false)}
								/>
								<span>
									<span className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
										☁️ 全部云桶平分（推荐）
									</span>
									<span className="mt-0.5 block text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
										切片自适应大小、轮询平分到所有 B2 云桶，几十 GB 单文件也稳
									</span>
								</span>
							</label>
							<label
								className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 transition ${
									poolWithTg
										? "border-emerald-400 bg-emerald-50/60 dark:border-emerald-500 dark:bg-emerald-500/10"
										: "border-zinc-200 dark:border-zinc-700"
								}`}
							>
								<input
									type="radio"
									name="pool-dist"
									className="mt-0.5 h-4 w-4 accent-emerald-600"
									checked={poolWithTg}
									onChange={() => setPoolWithTg(true)}
								/>
								<span>
									<span className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
										📨 云桶 + Telegram
									</span>
									<span className="mt-0.5 block text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
										云桶照常平分，另有部分 15MB 片进 TG 收藏夹；单文件需 ≤600MB，超出自动只用云桶
									</span>
								</span>
							</label>
						</div>
						<div className="mt-4 flex justify-end gap-2">
							<button
								type="button"
								className="btn-outline !px-3 !py-1.5 !text-xs"
								onClick={closePoolPick}
							>
								取消
							</button>
							<button
								type="button"
								className="btn-primary !px-3 !py-1.5 !text-xs"
								onClick={confirmPoolPick}
							>
								开始上传
							</button>
						</div>
					</div>
				</div>
			)}

			{/* 传输盘介绍横幅（仅 pool + 公开 + 访客可传的传输盘；私有聚合盘不显示） */}
			{folderMode === "pool" && isTransferDisk && (
				<div className="border-b border-accent-200 bg-accent-50 px-4 py-3 dark:border-accent-900 dark:bg-zinc-900">
					<div className="flex items-start gap-3">
						<span className="mt-0.5 text-2xl" aria-hidden>
							📦
						</span>
						<div className="min-w-0 flex-1">
							<h3 className="text-sm font-semibold text-accent-900 dark:text-accent-200">
								{rootLabel} · 公共传输盘
							</h3>
							<p className="mt-1 text-xs leading-relaxed text-zinc-700 dark:text-zinc-300">
								面向所有用户的中转盘：<strong>无需登录</strong>
								即可上传、下载；登录用户可以删除<strong>自己上传</strong>的文件。
								大文件会自动切片分布到多个网盘，下载时自动拼回完整原件。
								<span className="ml-1 rounded-md bg-accent-100 px-1.5 py-0.5 font-medium text-accent-700 dark:bg-accent-950/60 dark:text-accent-300">
									⏰ 文件保留 7 天，到期自动清理
								</span>
								，重要内容请及时转存。
							</p>
							{canUpload && (
								<p className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
									💡 把文件拖到页面任意位置即可上传 · 支持 Ctrl+V 粘贴上传 · 断网刷新页面可续传
								</p>
							)}
						</div>
					</div>
				</div>
			)}

			{/* 批量操作条 */}
			{selectedKeys.size > 0 && (
				<div className="flex flex-wrap items-center gap-2 border-b border-accent-200 bg-accent-50 px-4 py-2 text-sm dark:border-accent-900 dark:bg-accent-950/40">
					<span className="text-accent-700 dark:text-accent-300">
						已选 {selectedKeys.size} 项
					</span>
					{canDownload && (
						<button
							type="button"
							className="btn-outline !py-1 !text-xs"
							onClick={batchDownload}
						>
							<DownloadIcon className="h-3.5 w-3.5" />
							批量下载
						</button>
					)}
					{/* 批量删除：管理员；或选中里含自己上传的聚合盘文件（非管理员的其余项会被服务端拒绝，提前过滤） */}
					{(canManage ||
						(folderMode === "pool" &&
							objects.some(
								(o) => o.pool && o.mine && selectedKeys.has(o.key)
							))) && (
						<button
							type="button"
							className="btn-danger !py-1 !text-xs"
							onClick={batchDelete}
						>
							<TrashIcon className="h-3.5 w-3.5" />
							批量删除
						</button>
					)}
					<button
						type="button"
						className="btn-ghost !py-1 !text-xs"
						onClick={() => setSelectedKeys(new Set())}
					>
						取消选择
					</button>
				</div>
			)}

			{/* 文件区 */}
			<div
				className="relative min-h-0 flex-1 overflow-auto bg-zinc-50/60 dark:bg-zinc-950/40"
				onDragOver={(event) => {
					if (!canUpload) return;
					event.preventDefault();
					setDragOver(true);
				}}
				onDragLeave={(event) => {
					if (event.currentTarget === event.target) setDragOver(false);
				}}
				onDrop={handleDrop}
			>
				{/* 拖拽遮罩 */}
				{dragOver && canUpload && (
					<div className="pointer-events-none absolute inset-3 z-10 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-accent-500 bg-accent-500/10 backdrop-blur-sm">
						<UploadIcon className="h-10 w-10 text-accent-600" />
						<p className="text-sm font-medium text-accent-700 dark:text-accent-300">
							松开鼠标上传到{path ? ` /${path}` : "根目录"}
						</p>
					</div>
				)}

				{/* 入队去重提示（同名任务已在队列） */}
				{uploadHint && (
					<div className="m-4 flex items-start gap-2 rounded-lg bg-accent-50 px-3 py-2 text-sm text-accent-600 dark:bg-accent-950/40 dark:text-accent-400">
						<span className="flex-1">{uploadHint}</span>
						<button
							type="button"
							className="shrink-0"
							onClick={() => setUploadHint("")}
						>
							<CloseIcon className="h-4 w-4" />
						</button>
					</div>
				)}

				{/* 错误提示 */}
				{error && (
					<div className="m-4 flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600 dark:bg-red-950/40 dark:text-red-400">
						<span className="flex-1">{error}</span>
						<button
							type="button"
							className="shrink-0"
							onClick={() => setError("")}
						>
							<CloseIcon className="h-4 w-4" />
						</button>
					</div>
				)}

				{!canList ? (
					<div className="flex flex-col items-center justify-center gap-3 p-10 text-center">
						<ShieldIcon className="h-10 w-10 text-zinc-400" />
						<p className="text-sm text-zinc-500">没有浏览权限，仅可上传</p>
					</div>
				) : loading ? (
					<div className="flex items-center justify-center gap-2 p-14 text-sm text-zinc-500">
						<SpinnerIcon className="h-5 w-5 animate-spin" />
						正在加载…
					</div>
				) : deepSearch && deepResults === null ? (
					<div className="flex flex-col items-center justify-center gap-2 p-14 text-center text-sm text-zinc-500">
						<SearchIcon className="h-8 w-8 text-zinc-400" />
						输入关键词后点击「搜索」，将递归查找子目录</div>
				) : visibleObjects.length === 0 ? (
					<div className="flex flex-col items-center justify-center gap-3 p-16 text-center">
						<div className="grid h-16 w-16 place-items-center rounded-2xl bg-zinc-100 text-3xl shadow-inner dark:bg-zinc-800">
							{searchQuery.trim() || deepSearch ? "🔍" : "📂"}
						</div>
						<p className="text-sm text-zinc-500">
							{searchQuery.trim()
								? "没有匹配的文件"
								: deepSearch
									? "深度搜索无结果"
									: "此目录为空"}
						</p>
						{canUpload && !searchQuery.trim() && !deepSearch && (
							<p className="text-xs text-zinc-400">
								{folderMode === "pool"
									? "把文件拖到这里，自动分片存入多个网盘"
									: "把文件拖到这里，或 Ctrl+V 粘贴上传"}
							</p>
						)}
					</div>
				) : viewMode === "list" ? (
					<table className="w-full border-collapse text-sm">
						<thead className="sticky top-0 z-[5] bg-white/95 backdrop-blur dark:bg-zinc-900/95">
							<tr className="border-b border-zinc-200 dark:border-zinc-800">
								<th className="table-head w-10">
									<input
										type="checkbox"
										className="h-3.5 w-3.5 accent-blue-600"
										checked={allVisibleSelected}
										onChange={toggleSelectAll}
									/>
								</th>
								<th className="table-head">
									<button
										type="button"
										className="flex items-center gap-1 uppercase tracking-wider hover:text-zinc-800 dark:hover:text-zinc-200"
										onClick={() => {
											setSortKey("name");
											setSortDir((prev) =>
												sortKey === "name" && prev === "asc" ? "desc" : "asc"
											);
										}}
									>
										名称
										{sortKey === "name" && (
											<span>{sortDir === "asc" ? "↑" : "↓"}</span>
										)}
									</button>
								</th>
								<th className="table-head w-24">
									<button
										type="button"
										className="flex items-center gap-1 uppercase tracking-wider hover:text-zinc-800 dark:hover:text-zinc-200"
										onClick={() => {
											setSortKey("size");
											setSortDir((prev) =>
												sortKey === "size" && prev === "asc" ? "desc" : "asc"
											);
										}}
									>
										大小
										{sortKey === "size" && (
											<span>{sortDir === "asc" ? "↑" : "↓"}</span>
										)}
									</button>
								</th>
								<th className="table-head w-40">
									<button
										type="button"
										className="flex items-center gap-1 uppercase tracking-wider hover:text-zinc-800 dark:hover:text-zinc-200"
										onClick={() => {
											setSortKey("lastModified");
											setSortDir((prev) =>
												sortKey === "lastModified" && prev === "asc"
													? "desc"
													: "asc"
											);
										}}
									>
										修改时间
										{sortKey === "lastModified" && (
											<span>{sortDir === "asc" ? "↑" : "↓"}</span>
										)}
									</button>
								</th>
								<th className="table-head w-28"></th>
							</tr>
						</thead>
						<tbody>
							{visibleObjects.map((obj, index) => (
								<tr
									key={obj.key}
									className={`group border-b border-zinc-100 transition-colors dark:border-zinc-800/60 ${
										cursor === index
											? "bg-accent-50 ring-1 ring-inset ring-accent-300 dark:bg-accent-950/40 dark:ring-accent-700"
											: "hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
									}`}
									onContextMenu={(event) => {
										event.preventDefault();
										setContextMenu({ x: event.clientX, y: event.clientY, obj });
									}}
								>
									<td className="px-3 py-1.5">
										<input
											type="checkbox"
											className="h-3.5 w-3.5 accent-blue-600"
											checked={selectedKeys.has(obj.key)}
											onChange={() => toggleSelect(obj.key)}
										/>
									</td>
									<td className="max-w-0 px-3 py-1.5">
										<button
											type="button"
											className="flex w-full items-center gap-2 text-left"
											onClick={() => openObject(obj)}
											title={obj.poolDetail || obj.name}
										>
											<FileTypeIcon
												name={obj.name}
												isDirectory={obj.isDirectory}
												className="h-4.5 w-4.5 shrink-0"
											/>
											<span className="truncate text-zinc-800 dark:text-zinc-200">
												{obj.isDirectory ? `${obj.name}/` : obj.name}
											</span>
											{obj.pool && obj.poolBuckets && (
												<span
													className="shrink-0 rounded bg-accent-100 px-1.5 py-0.5 text-[10px] font-medium leading-none text-accent-600 dark:bg-accent-950/60 dark:text-accent-300"
													title={obj.poolDetail}
												>
													📦 {obj.poolBuckets}
												</span>
											)}
											{obj.pool && obj.uploader && (
												<span
													className="shrink-0 truncate text-[10px] text-zinc-400 dark:text-zinc-500"
													title={`上传者：${obj.uploader}`}
												>
													{obj.uploader}
												</span>
											)}
										</button>
									</td>
									<td className="px-3 py-1.5 text-xs text-zinc-500">
										{obj.isDirectory ? "-" : formatBytes(obj.size)}
									</td>
									<td className="px-3 py-1.5 text-xs text-zinc-500">
										{obj.isDirectory ? "-" : formatDate(obj.lastModified)}
									</td>
									<td className="px-3 py-1.5">
										<div className="flex items-center justify-end gap-0.5">
											<div className="flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
												{!obj.isDirectory && (
													<button
														type="button"
														className="btn-ghost !px-1.5"
														title="预览"
														onClick={() => setPreviewFile(obj)}
													>
														<EyeIcon className="h-4 w-4" />
													</button>
												)}
												{!obj.isDirectory && canDownload && (
													<button
														type="button"
														className="btn-ghost !px-1.5"
														title="下载"
														onClick={() => downloadObject(obj)}
													>
														<DownloadIcon className="h-4 w-4" />
													</button>
												)}
											</div>
											{/* 三个点常驻显示，不跟随行悬停 */}
											<button
												type="button"
												className="btn-ghost !px-1.5"
												title="更多操作（重命名 / 移动 / 删除 / 分享）"
												onClick={(event) => {
													event.stopPropagation();
													const rect =
														event.currentTarget.getBoundingClientRect();
													setContextMenu({
														x: rect.left,
														y: rect.bottom + 4,
														obj,
													});
												}}
											>
												<MoreIcon className="h-4 w-4" />
											</button>
										</div>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				) : (
					<div className="grid grid-cols-2 gap-3 p-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
						{visibleObjects.map((obj, index) => (
							// div 而非 button：卡片内要嵌套勾选框和三个点按钮，button 嵌套 button 不合法
							<div
								key={obj.key}
								role="button"
								tabIndex={0}
								className={`card group relative flex cursor-pointer flex-col items-center gap-2 p-3 text-center transition-shadow hover:shadow-md ${
									cursor === index ? "ring-2 ring-accent-500" : ""
								}`}
								onClick={() => openObject(obj)}
								onKeyDown={(event) => {
									if (event.key === "Enter") openObject(obj);
								}}
								onContextMenu={(event) => {
									event.preventDefault();
									setContextMenu({ x: event.clientX, y: event.clientY, obj });
								}}
							>
								<span
									className={`absolute left-2 top-2 h-3.5 w-3.5 rounded border accent-blue-600 ${
										selectedKeys.has(obj.key)
											? "border-accent-600 bg-accent-600"
											: "border-zinc-300 bg-white/80 opacity-0 group-hover:opacity-100 dark:border-zinc-600 dark:bg-zinc-800"
									}`}
									onClick={(event) => {
										event.stopPropagation();
										toggleSelect(obj.key);
									}}
								>
									{selectedKeys.has(obj.key) && (
										<CheckIcon className="h-3 w-3 text-white" />
									)}
								</span>
								{/* 三个点常驻，菜单向左展开避免出屏 */}
								<button
									type="button"
									className="btn-ghost absolute right-1.5 top-1.5 !px-1"
									title="更多操作（重命名 / 移动 / 删除 / 分享）"
									onClick={(event) => {
										event.stopPropagation();
										const rect =
											event.currentTarget.getBoundingClientRect();
										setContextMenu({
											x: Math.max(rect.right - 176, 8),
											y: rect.bottom + 4,
											obj,
										});
									}}
								>
									<MoreIcon className="h-4 w-4" />
								</button>
								{!obj.isDirectory &&
								getFileType(obj.name) === "image" &&
								canDownload ? (
									<ThumbImage
										storageId={storage.id}
										objKey={obj.key}
										name={obj.name}
									/>
								) : (
									<FileTypeIcon
										name={obj.name}
										isDirectory={obj.isDirectory}
										className="h-14 w-14"
									/>
								)}
								<span
									className="w-full truncate text-xs text-zinc-700 dark:text-zinc-300"
									title={obj.name}
								>
									{obj.name}
								</span>
								<span className="text-[11px] text-zinc-400">
									{obj.isDirectory ? "文件夹" : formatBytes(obj.size)}
								</span>
							</div>
						))}
					</div>
				)}

				{/* README.md */}
				{readme && visibleObjects.length > 0 && (
					<details
						className="m-4 rounded-xl border border-zinc-200 bg-white p-4 open:pb-2 dark:border-zinc-800 dark:bg-zinc-900"
						open
					>
						<summary className="cursor-pointer select-none text-sm font-medium text-zinc-700 dark:text-zinc-300">
							README.md
						</summary>
						<div
							className="markdown-body mt-3"
							dangerouslySetInnerHTML={{ __html: readme }}
						/>
					</details>
				)}
			</div>

			{/* 右键菜单 */}
			{contextMenu && (
				<div
					className="fixed z-50 min-w-44 overflow-hidden rounded-xl border border-zinc-200 bg-white py-1 shadow-xl dark:border-zinc-700 dark:bg-zinc-900"
					style={{
						left: Math.min(contextMenu.x, window.innerWidth - 200),
						top: Math.min(contextMenu.y, window.innerHeight - 320),
					}}
					onClick={(event) => event.stopPropagation()}
				>
					<button
						type="button"
						className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
						onClick={() => {
							openObject(contextMenu.obj);
							setContextMenu(null);
						}}
					>
						{contextMenu.obj.isDirectory ? (
							<HomeIcon className="h-4 w-4" />
						) : (
							<EyeIcon className="h-4 w-4" />
						)}
						{contextMenu.obj.isDirectory ? "打开" : "预览"}
					</button>
					{!contextMenu.obj.isDirectory && canDownload && (
						<button
							type="button"
							className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
							onClick={() => {
								downloadObject(contextMenu.obj);
								setContextMenu(null);
							}}
						>
							<DownloadIcon className="h-4 w-4" />
							下载
						</button>
					)}
					{!contextMenu.obj.isDirectory && canDownload && (
						<button
							type="button"
							className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
							onClick={() => {
								copySignedLink(contextMenu.obj);
								setContextMenu(null);
							}}
						>
							<LinkIcon className="h-4 w-4" />
							复制直链
						</button>
					)}
					{/* 管理操作：管理员全通；聚合盘文件另开放给上传者本人（只能动自己的） */}
					{(canManage ||
						(contextMenu.obj.pool && contextMenu.obj.mine)) && (
						<>
							{!contextMenu.obj.isDirectory &&
								!contextMenu.obj.pool &&
								["text", "code", "markdown"].includes(
									getFileType(contextMenu.obj.name)
								) && (
									<button
										type="button"
										className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
										onClick={() => {
											setEditorState({ existing: contextMenu.obj });
											setContextMenu(null);
										}}
									>
										<RenameIcon className="h-4 w-4" />
										编辑
									</button>
								)}
							{(canManage || contextMenu.obj.pool) && (
								<button
									type="button"
									className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
									onClick={() => {
										renameObject(contextMenu.obj);
										setContextMenu(null);
									}}
								>
									<RenameIcon className="h-4 w-4" />
									重命名
								</button>
							)}
							{canManage && !contextMenu.obj.pool && (
								<button
									type="button"
									className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
									onClick={() => {
										setMoveTarget(contextMenu.obj);
										setContextMenu(null);
									}}
								>
									<MoveIcon className="h-4 w-4" />
									移动
								</button>
							)}
							<div className="my-1 border-t border-zinc-200 dark:border-zinc-700" />
							<button
								type="button"
								className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
								onClick={() => {
									deleteObject(contextMenu.obj);
									setContextMenu(null);
								}}
							>
								<TrashIcon className="h-4 w-4" />
								删除
							</button>
						</>
					)}
					{canManage && (
						<>
							<div className="my-1 border-t border-zinc-200 dark:border-zinc-700" />
							<button
								type="button"
								className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
								onClick={() => {
									setShareTarget(contextMenu.obj);
									setContextMenu(null);
								}}
							>
								<ShareIcon className="h-4 w-4" />
								创建分享
							</button>
						</>
					)}
				</div>
			)}

			{/* 弹窗们 */}
			{previewFile && (
				<FilePreview
					storageId={storage.id}
					path={previewFile.key}
					fileName={previewFile.name}
					size={previewFile.size}
					poolFileId={previewFile.pool ? previewFile.fileId : undefined}
					onClose={() => setPreviewFile(null)}
				/>
			)}
			{confirmState && (
				<ConfirmDialog
					title={confirmState.title}
					message={confirmState.message}
					confirmText={confirmState.confirmText}
					danger
					onConfirm={confirmState.onConfirm}
					onClose={() => setConfirmState(null)}
				/>
			)}
			{promptState && (
				<PromptDialog
					title={promptState.title}
					label={promptState.label}
					initialValue={promptState.initialValue}
					placeholder={promptState.placeholder}
					confirmText={promptState.confirmText}
					onSubmit={promptState.onSubmit}
					onClose={() => setPromptState(null)}
				/>
			)}
			{moveTarget && (
				<MoveDialog
					storage={storage}
					obj={moveTarget}
					rootPath={initialPath}
					onMoved={loadFiles}
					onClose={() => setMoveTarget(null)}
				/>
			)}
			{editorState && (
				<TextEditorDialog
					storageId={storage.id}
					storageName={rootLabel}
					currentDir={path}
					poolFolderId={
						folderMode === "pool" && currentFolderId !== null
							? currentFolderId
							: undefined
					}
					storageOptions={
						isAdmin && storageOptions.length > 0
							? storageOptions
							: [{ id: storage.id, name: storage.name }]
					}
					existingPath={editorState.existing?.key}
					existingName={editorState.existing?.name}
					onSaved={() => loadFiles()}
					onClose={() => setEditorState(null)}
				/>
			)}
			{showNewFolder && (
				<NewFolderDialog
					isAdmin={isAdmin}
					currentFolderId={currentFolderId}
					currentFolderName={rootLabel}
					storageOptions={storageOptions}
					// 桶根浏览时的顶层新建默认就落在本桶（与侧栏顶层入口 32d2060 的「普通单盘」一致；
					// 子目录场景选择器整块隐藏，这里只影响顶层）
					defaultMode="single"
					defaultStorageId={storage.id}
					onCreated={() => {
						loadFiles();
						onFoldersChanged();
					}}
					onClose={() => setShowNewFolder(false)}
				/>
			)}
			{shareTarget && (
				<ShareDialog
					storageId={storage.id}
					storageName={storage.name}
					path={shareTarget.key}
					fileName={shareTarget.name}
					isDirectory={shareTarget.isDirectory}
					onClose={() => setShareTarget(null)}
				/>
			)}
			{showStats && (
				<StatsDialog
					storageId={storage.id}
					storageName={storage.name}
					onClose={() => setShowStats(false)}
				/>
			)}
			{showOffline && (
				<OfflineDownloadDialog
					currentDir={path}
					onSubmit={async (url, filename) => {
						const res = await fetch(
							apiFileUrl(storage.id, path, { action: "fetch" }),
							{
								method: "POST",
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({ url, filename: filename || undefined }),
							}
						);
						if (!res.ok) {
							const data = (await res.json()) as { error?: string };
							throw new Error(data.error || "离线下载失败");
						}
						loadFiles();
					}}
					onClose={() => setShowOffline(false)}
				/>
			)}
		</div>
	);
}

// ---------- 主题：白 / 黑 / 暖 三选一循环，切换带雾化过渡 ----------

type ThemeMode = "light" | "dark" | "warm";

function useDarkMode() {
	const [mode, setMode] = useState<ThemeMode>("light");
	const [isDark, setIsDark] = useState(false);

	// 初始：读存储（旧值 auto 并入 light）
	useEffect(() => {
		const saved = localStorage.getItem("wlist-theme");
		const m: ThemeMode =
			saved === "dark" || saved === "warm" ? saved : "light";
		setMode(m);
		setIsDark(m === "dark");
	}, []);

	const cycle = useCallback((ev?: { clientX: number; clientY: number }) => {
		// 圆形转场原点 = 点击位置（CSS 里 clip-path circle 用）
		if (ev) {
			const root = document.documentElement;
			root.style.setProperty("--vt-x", `${ev.clientX}px`);
			root.style.setProperty("--vt-y", `${ev.clientY}px`);
		}
		setMode((prev) => {
			const next: ThemeMode =
				prev === "light" ? "dark" : prev === "dark" ? "warm" : "light";
			localStorage.setItem("wlist-theme", next);
			applyTheme(next, () => setIsDark(next === "dark"));
			return next;
		});
	}, []);

	useEffect(() => {
		// 挂载时也同步一次（刷新后 attr 与状态一致）
		syncThemeAttr(mode);
	}, [mode]);
	return { mode, isDark, toggle: cycle };
}

function syncThemeAttr(mode: ThemeMode): void {
	const root = document.documentElement;
	root.dataset.theme = mode;
	root.classList.toggle("dark", mode === "dark");
}

/** 换主题：优先雾化过渡（View Transitions，旧画面模糊淡出=雾散）；
 *  不支持的浏览器退回 CSS 色彩过渡（.theme-anim）。
 *  连点保护：新切换先 skip 掉未完成的旧过渡（否则旧 transition 的 promise
 *  以 AbortError 拒绝 → 控制台报未处理异常） */
let activeViewTransition: {
	skipTransition?: () => void;
	ready?: Promise<void>;
	finished?: Promise<void>;
	updateCallbackDone?: Promise<void>;
} | null = null;

function applyTheme(next: ThemeMode, apply: () => void): void {
	const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	const flip = () => flushSync(apply);
	const doc = document as Document & {
		startViewTransition?: (cb: () => void) => {
			skipTransition?: () => void;
			ready?: Promise<void>;
			finished?: Promise<void>;
			updateCallbackDone?: Promise<void>;
		};
	};
	if (typeof doc.startViewTransition === "function" && !reduced) {
		try {
			activeViewTransition?.skipTransition?.();
		} catch {
			/* 旧过渡可能已结束 */
		}
		const vt = doc.startViewTransition(flip);
		activeViewTransition = vt;
		for (const p of [vt.ready, vt.finished, vt.updateCallbackDone]) {
			p?.catch(() => {});
		}
		vt.finished?.finally(() => {
			if (activeViewTransition === vt) activeViewTransition = null;
		});
	} else {
		const root = document.documentElement;
		root.classList.add("theme-anim");
		window.setTimeout(() => root.classList.remove("theme-anim"), 650);
		flip();
	}
}

// ---------- 侧边栏目录树 ----------

function FolderTreeItem({
	node,
	depth,
	selectedFolderId,
	onSelect,
	isAdmin,
	storageLabel,
	onEdit,
	onChanged,
}: {
	node: FolderNode;
	depth: number;
	selectedFolderId: number | null;
	onSelect: (node: FolderNode) => void;
	isAdmin: boolean;
	/** 所属盘名（或聚合盘的桶数说明），显示在目录名下方 */
	storageLabel: string;
	/** 管理员编辑目录（改名 / 公开 / 访客上传 / 成员桶） */
	onEdit: (node: FolderNode) => void;
	onChanged: () => void;
}) {
	const [open, setOpen] = useState(false);
	const selected = selectedFolderId === node.id;

	const togglePublic = async () => {
		await fetch("/api/folders", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: node.id, isPublic: !node.isPublic }),
		});
		onChanged();
	};

	const toggleGuestUpload = async () => {
		await fetch("/api/folders", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id: node.id, guestUpload: !node.guestUpload }),
		});
		onChanged();
	};

	const removeFolder = async () => {
		if (
			!window.confirm(
				`确定删除目录「${node.name}」吗？桶内该目录下的所有文件都会被删除，且不可恢复。`
			)
		) {
			return;
		}
		const response = await fetch(`/api/folders?id=${node.id}`, {
			method: "DELETE",
		});
		if (!response.ok) {
			const data = (await response.json().catch(() => ({}))) as {
				error?: string;
			};
			window.alert(data.error || "删除失败");
			return;
		}
		onChanged();
	};

	return (
		<div>
			<div
				className={`group flex items-center gap-0.5 rounded-lg pr-1 transition-colors ${
					selected
						? "bg-accent-50 text-accent-700 ring-1 ring-accent-200 dark:bg-accent-950/50 dark:text-accent-300 dark:ring-accent-900"
						: "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
				}`}
				style={{ paddingLeft: `${depth * 14 + 6}px` }}
			>
				{node.children.length > 0 ? (
					<button
						type="button"
						className="shrink-0 rounded p-0.5 text-[10px] text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-700"
						onClick={() => setOpen((v) => !v)}
						title={open ? "收起" : "展开"}
					>
						{open ? "▾" : "▸"}
					</button>
				) : (
					<span className="w-4 shrink-0" />
				)}
				<button
					type="button"
					className="flex min-w-0 flex-1 flex-col items-start gap-0.5 py-1 text-left"
					onClick={() => onSelect(node)}
					title={`${node.name} · ${storageLabel}`}
				>
					<span className="flex w-full min-w-0 items-center gap-1.5">
						<FolderIcon className="h-4 w-4 shrink-0 text-accent-500" />
						<span className="min-w-0 flex-1 truncate text-sm">{node.name}</span>
						{node.isPublic && (
							<GlobeIcon className="h-3 w-3 shrink-0 text-emerald-500" />
						)}
						{node.isPublic && node.guestUpload && (
							<UploadIcon
								className="h-3 w-3 shrink-0 text-accent-500"
							/>
						)}
					</span>
					{/* 所属盘 / 聚合范围 */}
					<span className="flex w-full min-w-0 items-center gap-1 pl-[22px] text-[10px] leading-none text-zinc-400 dark:text-zinc-500">
						{node.mode === "pool" && <span aria-hidden>📦</span>}
						<span className="min-w-0 truncate">{storageLabel}</span>
					</span>
				</button>
				{isAdmin && (
					<span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
						<button
							type="button"
							className="rounded p-1 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-700 dark:hover:bg-zinc-700 dark:hover:text-zinc-200"
							title={node.isPublic ? "取消公开（仅自己和授权用户可见）" : "公开给所有人"}
							onClick={togglePublic}
						>
							<GlobeIcon className="h-3.5 w-3.5" />
						</button>
						{node.isPublic && (
							<button
								type="button"
								className={`rounded p-1 hover:bg-zinc-200 dark:hover:bg-zinc-700 ${
									node.guestUpload
										? "text-accent-500"
										: "text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
								}`}
								title={
									node.guestUpload
										? "关闭访客上传（访客仍可浏览/下载）"
										: "允许访客上传（传输盘模式：不登录可传可删）"
								}
								onClick={toggleGuestUpload}
							>
								<UploadIcon className="h-3.5 w-3.5" />
							</button>
						)}
						<button
							type="button"
							className="rounded p-1 text-zinc-400 hover:bg-accent-50 hover:text-accent-600 dark:hover:bg-accent-950/40"
							title="编辑目录（改名 / 公开 / 访客上传 / 成员桶）"
							onClick={() => onEdit(node)}
						>
							<RenameIcon className="h-3.5 w-3.5" />
						</button>
						<button
							type="button"
							className="rounded p-1 text-zinc-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40"
							title="删除目录（含桶内文件）"
							onClick={removeFolder}
						>
							<TrashIcon className="h-3.5 w-3.5" />
						</button>
					</span>
				)}
			</div>
			{open &&
				node.children.map((child) => (
					<FolderTreeItem
						key={child.id}
						node={child}
						depth={depth + 1}
						selectedFolderId={selectedFolderId}
						onSelect={onSelect}
						isAdmin={isAdmin}
						storageLabel={storageLabel}
						onEdit={onEdit}
						onChanged={onChanged}
					/>
				))}
		</div>
	);
}

// ---------- 页面外壳 ----------

export default function Home({ loaderData }: Route.ComponentProps) {
	const {
		isAdmin,
		user,
		githubEnabled,
		folders,
		storages,
		siteTitle,
		siteAnnouncement,
		chunkSizeMB,
		webdavEnabled,
		petModel,
		petAiConfigured,
	} = loaderData;
	const revalidator = useRevalidator();
	const { mode: themeMode, isDark, toggle: toggleDark } = useDarkMode();

	const [target, setTarget] = useState<{
		storageId: number;
		path: string;
		folderId: number | null;
	} | null>(null);
	const [showLogin, setShowLogin] = useState(false);
	const [showAdmin, setShowAdmin] = useState(false);
	const [showProfile, setShowProfile] = useState(false);
	const [userMenuOpen, setUserMenuOpen] = useState(false);
	const [editingStorage, setEditingStorage] = useState<StorageInfo | null>(null);
	const [showAddStorage, setShowAddStorage] = useState(false);
	const [statsStorage, setStatsStorage] = useState<StorageInfo | null>(null);
	/** 正在编辑的目录（盘）：改名 / 公开 / 访客上传 / 成员桶 */
	const [editingFolder, setEditingFolder] = useState<EditableFolder | null>(null);
	/** 新建顶层目录（与「资源存储」平级）：侧边栏「目录」+ 按钮 */
	const [showTopFolder, setShowTopFolder] = useState(false);

	// GitHub 登录失败提示（回调带回的 ?github_error=）
	const [githubError, setGithubError] = useState("");
	useEffect(() => {
		const params = new URLSearchParams(window.location.search);
		const err = params.get("github_error");
		if (err) {
			setGithubError(err);
			params.delete("github_error");
			const clean = params.toString();
			window.history.replaceState(
				{},
				"",
				window.location.pathname + (clean ? `?${clean}` : "")
			);
		}
	}, []);

	// 迁移旧版 wlist_multipart_* 上传残留为可恢复任务（一次性，键会被清除）
	useEffect(() => {
		migrateLegacyUploads(chunkSizeMB);
	}, [chunkSizeMB]);

	// 守盘小猫：有上传任务时切换台词
	const [uploadBusy, setUploadBusy] = useState(false);
	useEffect(() => {
		return uploadManager.subscribe(() => {
			const tasks = uploadManager.getSnapshot();
			setUploadBusy(
				tasks.some(
					(t) => t.status === "uploading" || t.status === "queued"
				)
			);
		});
	}, []);

	// 展平目录树（查当前目录 / 校验 target 有效性）
	const allFolderNodes = useMemo(() => {
		const list: FolderNode[] = [];
		const walk = (nodes: FolderNode[]) => {
			for (const node of nodes) {
				list.push(node);
				walk(node.children);
			}
		};
		walk(folders);
		return list;
	}, [folders]);

	// 默认/回退选中：第一个目录；管理员无目录时选第一个桶
	useEffect(() => {
		const targetValid =
			target !== null &&
			(target.folderId === null
				? storages.some((s) => s.id === target.storageId)
				: allFolderNodes.some((f) => f.id === target.folderId));
		if (targetValid) return;
		if (allFolderNodes.length > 0) {
			const first = allFolderNodes[0];
			setTarget({
				storageId: first.storageId,
				path: first.storagePath,
				folderId: first.id,
			});
		} else if (isAdmin && storages.length > 0) {
			setTarget({ storageId: storages[0].id, path: "", folderId: null });
		} else {
			setTarget(null);
		}
	}, [allFolderNodes, storages, isAdmin, target]);

	const activeStorage =
		storages.find((s) => s.id === target?.storageId) || null;
	const currentFolder =
		target?.folderId !== null && target?.folderId !== undefined
			? allFolderNodes.find((f) => f.id === target.folderId) || null
			: null;

	// 新建文件可选的桶（管理员；普通用户在当前目录内创建）
	const uploadableStorages: StorageOption[] = isAdmin
		? storages.map((s) => ({ id: s.id, name: s.name }))
		: [];

	// 聚合盘上传可选「包含 Telegram」：管理员专属（普通用户/访客一律云桶平分）
	const tgPoolOption =
		storages.some((s) => s.type === "telegram") && isAdmin;

	// 公告关闭状态（记录已读文本，公告变更后重新显示）。
	// null = 客户端还没读到 localStorage：SSR 渲染不了它，此时先不展示，
	// 否则已关闭过的用户会先看到公告、水合后再消失（「闪一秒就没」）。
	const [announcementDismissed, setAnnouncementDismissed] = useState<
		string | null
	>(null);
	useEffect(() => {
		setAnnouncementDismissed(
			localStorage.getItem("wlist-announcement-dismissed") || ""
		);
	}, []);
	const showAnnouncement =
		!!siteAnnouncement &&
		announcementDismissed !== null &&
		announcementDismissed !== siteAnnouncement;

	const handleLogout = async () => {
		await fetch("/api/storages", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "logout" }),
		});
		revalidator.revalidate();
	};

	const refreshStorages = useCallback(() => {
		revalidator.revalidate();
	}, [revalidator]);

	return (
		<div className="flex h-dvh flex-col overflow-hidden md:flex-row">
			{/* 侧边栏 */}
			<aside className="flex shrink-0 flex-col border-b border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-900 md:w-64 md:border-b-0 md:border-r">
				{/* 品牌区 */}
				<div className="border-b border-zinc-100 bg-zinc-50 px-4 py-3.5 dark:bg-zinc-900">
					<div className="flex items-center gap-2.5">
						{/* Logo：毛茸茸小狗坐在云上听音乐（与 favicon 同款） */}
						<img
							src="/favicon.svg"
							alt=""
							className="h-9 w-9 shrink-0 rounded-xl bg-white shadow-sm dark:bg-zinc-800"
						/>
						<div className="min-w-0 flex-1">
							<h1 className="truncate text-base font-bold text-zinc-800 dark:text-zinc-100">
								{siteTitle}
							</h1>
							<p className="truncate text-[10px] text-zinc-400 dark:text-zinc-500">
								多盘聚合 · 直链中转
							</p>
						</div>
						{isAdmin && (
							<span className="badge shrink-0 bg-accent-100 text-accent-700 dark:bg-accent-950 dark:text-accent-400">
								管理员
							</span>
						)}
					</div>
				</div>

				{/* 目录树（主内容）+ 管理员的存储后端 */}
				<nav className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-3 pb-2">
					<div className="flex items-center justify-between">
						<p className="px-2 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
							目录
						</p>
						{isAdmin && (
							<button
								type="button"
								className="mr-1 rounded p-1 text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-600 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
								title="新建顶层目录（与下方目录平级）"
								onClick={() => setShowTopFolder(true)}
							>
								<FolderPlusIcon className="h-4 w-4" />
							</button>
						)}
					</div>
					{folders.length === 0 && (
						<p className="px-2 py-6 text-center text-xs leading-relaxed text-zinc-500">
							{isAdmin
								? storages.length > 0
									? "还没有目录。右侧点 📁 新建第一个主目录"
									: "还没有桶。点击下方「管理面板」添加存储桶"
								: "管理员还没有创建任何目录"}
						</p>
					)}
					{folders.map((node) => (
						<FolderTreeItem
							key={node.id}
							node={node}
							depth={0}
							selectedFolderId={target?.folderId ?? null}
							onSelect={(n) =>
								setTarget({
									storageId: n.storageId,
									path: n.storagePath,
									folderId: n.id,
								})
							}
							isAdmin={isAdmin}
							storageLabel={
								node.mode === "pool"
									? node.poolMembers.length > 0
										? `分开 · ${node.poolMembers
												.map((sid) => storages.find((s) => s.id === sid)?.name || `#${sid}`)
												.join(" + ") || "聚合盘"}`
										: "分开 · 全部桶平均分配"
									: `单独 · ${storages.find((s) => s.id === node.storageId)?.name || `存储 #${node.storageId}`}`
							}
							onEdit={(n) =>
								setEditingFolder({
									id: n.id,
									name: n.name,
									isPublic: n.isPublic,
									guestUpload: n.guestUpload,
									mode: n.mode,
									poolMembers: n.poolMembers,
									storageId: n.storageId,
									storagePath: n.storagePath,
								})
							}
							onChanged={refreshStorages}
						/>
					))}

					{/* 存储后端（仅管理员）：直接浏览桶的原始内容 */}
					{isAdmin && storages.length > 0 && (
						<details className="mt-2 border-t border-zinc-200 pt-2 dark:border-zinc-800">
							<summary className="cursor-pointer select-none px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
								存储后端（{storages.length}）
							</summary>
							<div className="mt-1 space-y-0.5">
								{storages.map((storage) => (
									<button
										key={storage.id}
										type="button"
										className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
											target?.folderId === null &&
											target?.storageId === storage.id
												? "bg-zinc-100 font-medium text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100"
												: "text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
										}`}
										onClick={() =>
											setTarget({
												storageId: storage.id,
												path: "",
												folderId: null,
											})
										}
									>
										<StorageIcon
											type={storage.type}
											className="h-4 w-4 shrink-0"
										/>
										<span className="min-w-0 flex-1 truncate">
											{storage.name}
										</span>
									</button>
								))}
							</div>
						</details>
					)}
				</nav>
				<div className="shrink-0 border-t border-zinc-200 p-3 dark:border-zinc-800">
					<Link
						to="/settings/api"
						className="flex min-h-11 items-center gap-3 rounded-xl border border-accent-200 bg-accent-50 px-3 py-2 text-accent-800 transition-colors hover:bg-accent-100 focus-visible:outline-2 focus-visible:outline-accent-600 dark:border-accent-800 dark:bg-accent-950 dark:text-accent-200 dark:hover:bg-accent-900"
					>
						<CodeIcon className="h-5 w-5 shrink-0" />
						<div className="min-w-0 flex-1">
							<div className="text-sm font-semibold">API 管理</div>
							<div className="text-xs opacity-75">密钥管理 · 上传下载接口</div>
						</div>
						<ChevronRightIcon className="h-4 w-4 shrink-0" />
					</Link>
				</div>

				{/* 底部操作区：主题 + 用户 */}
				<div className="relative flex items-center gap-1 border-t border-zinc-200 px-3 py-2 dark:border-zinc-800">
					<button
						type="button"
						className="btn-ghost !px-2"
						title={
							themeMode === "light"
								? "主题：白（点切到黑）"
								: themeMode === "dark"
									? "主题：黑（点切到暖色）"
									: "主题：暖（点切到白）"
						}
						onClick={toggleDark}
					>
						{themeMode === "light" ? (
							<SunIcon className="h-4 w-4" />
						) : themeMode === "dark" ? (
							<MoonIcon className="h-4 w-4" />
						) : (
							<span className="text-sm leading-none" aria-hidden>
								☕
							</span>
						)}
					</button>

					{user ? (
						<>
							<button
								type="button"
								className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-zinc-100 dark:hover:bg-zinc-800"
								onClick={() => setUserMenuOpen((v) => !v)}
							>
								<img
									src={
										user.avatarUrl || `https://github.com/${user.username}.png`
									}
									alt=""
									className="h-6 w-6 shrink-0 rounded-full border border-zinc-200 object-cover dark:border-zinc-700"
									onError={(event) => {
										event.currentTarget.style.visibility = "hidden";
									}}
								/>
								<span className="min-w-0 flex-1 truncate text-xs font-medium text-zinc-800 dark:text-zinc-200">
									{user.displayName || user.username}
								</span>
								{user.role === "admin" && (
									<ShieldIcon className="h-3.5 w-3.5 shrink-0 text-accent-600" />
								)}
							</button>

							{userMenuOpen && (
								<>
									<div
										className="fixed inset-0 z-40"
										onClick={() => setUserMenuOpen(false)}
									/>
									<div className="absolute bottom-full left-2 right-2 z-50 mb-1 overflow-hidden rounded-xl border border-zinc-200 bg-white py-1 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
										<div className="border-b border-zinc-100 px-3 py-2 dark:border-zinc-800">
											<div className="truncate text-xs font-semibold text-zinc-900 dark:text-zinc-100">
												{user.displayName || user.username}
											</div>
											{user.bio && (
												<div className="truncate text-[11px] text-zinc-500">
													{user.bio}
												</div>
											)}
										</div>
										{isAdmin && (
											<button
												type="button"
												className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
												onClick={() => {
													setShowAdmin(true);
													setUserMenuOpen(false);
												}}
											>
												<ShieldIcon className="h-4 w-4" />
												管理面板
											</button>
										)}
										<button
											type="button"
											className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
											onClick={() => {
												setShowProfile(true);
												setUserMenuOpen(false);
											}}
										>
											<LoginIcon className="h-4 w-4" />
											个人资料
										</button>
										<button
											type="button"
											className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
											onClick={() => {
												setUserMenuOpen(false);
												handleLogout();
											}}
										>
											<LogoutIcon className="h-4 w-4" />
											退出登录
										</button>
									</div>
								</>
							)}
						</>
					) : (
						<button
							type="button"
							className="btn-outline flex-1 !py-1.5 !text-xs"
							onClick={() => setShowLogin(true)}
						>
							<LoginIcon className="h-4 w-4" />
							登录
						</button>
					)}
				</div>
			</aside>

			{/* 主内容区 */}
			<main className="flex min-h-0 min-w-0 flex-1 flex-col">
				{/* GitHub 登录错误提示 */}
				{githubError && (
					<div className="flex items-start gap-2 border-b border-red-200 bg-red-50 px-4 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-400">
						<p className="min-w-0 flex-1">{githubError}</p>
						<button
							type="button"
							className="shrink-0 rounded p-0.5 hover:bg-red-100 dark:hover:bg-red-900/50"
							onClick={() => setGithubError("")}
						>
							<CloseIcon className="h-4 w-4" />
						</button>
					</div>
				)}
				{/* 公告：跟随主题（比内容区底色稍深一档的 zinc） */}
				{showAnnouncement && (
					<div className="flex items-start gap-2 border-b border-zinc-200 bg-zinc-200/60 px-4 py-2 text-sm text-zinc-800 dark:border-zinc-700 dark:bg-zinc-800/70 dark:text-zinc-100">
						<p className="min-w-0 flex-1 whitespace-pre-wrap break-words">
							{siteAnnouncement}
						</p>
						<button
							type="button"
							className="shrink-0 rounded p-0.5 hover:bg-zinc-300/60 dark:hover:bg-zinc-700"
							title="关闭公告"
							onClick={() => {
								localStorage.setItem(
									"wlist-announcement-dismissed",
									siteAnnouncement
								);
								setAnnouncementDismissed(siteAnnouncement);
							}}
						>
							<CloseIcon className="h-4 w-4" />
						</button>
					</div>
				)}

				{activeStorage && target ? (
					<FileBrowser
						key={`${target.storageId}:${target.path}`}
						storage={activeStorage}
						isAdmin={isAdmin}
						chunkSizeMB={chunkSizeMB}
						initialPath={target.path}
						rootLabel={currentFolder ? currentFolder.name : activeStorage.name}
						currentFolderId={target.folderId}
						folderAccess={
							currentFolder?.access || {
								list: false,
								download: false,
								upload: false,
							}
						}
						folderMode={currentFolder?.mode === "pool" ? "pool" : "normal"}
						isTransferDisk={
							currentFolder?.mode === "pool" &&
							!!currentFolder.isPublic &&
							!!currentFolder.guestUpload
						}
						tgPoolOption={tgPoolOption}
						storageOptions={uploadableStorages}
						onFoldersChanged={refreshStorages}
					/>
				) : (
					<div className="flex flex-1 flex-col items-center justify-center gap-3 p-10 text-center">
						<FolderIcon className="h-14 w-14 text-zinc-300 dark:text-zinc-700" />
						<h2 className="text-lg font-semibold text-zinc-700 dark:text-zinc-300">
							{isAdmin ? "开始搭建你的目录" : "还没有可浏览的目录"}
						</h2>
						<p className="max-w-sm text-sm leading-relaxed text-zinc-500">
							{isAdmin
								? storages.length > 0
									? "桶已就绪。先添加一个存储桶，再创建主目录组织你的文件。"
									: "先在管理面板添加存储桶（R2 / B2 / OneDrive…），然后创建主目录组织你的文件。"
								: "等管理员创建并公开目录后，这里就会显示内容。"}
						</p>
						{isAdmin && storages.length === 0 && (
							<button
								type="button"
								className="btn-primary"
								onClick={() => setShowAddStorage(true)}
							>
								<UploadIcon className="h-4 w-4" />
								添加存储桶
							</button>
						)}
					</div>
				)}
			</main>

			{/* 全局上传任务面板（多任务并发 / 刷新恢复，独立于文件浏览生命周期） */}
			<UploadTaskPanel />

			{/* 登录弹窗 */}
			{/* 首次访问欢迎 */}
			<WelcomeDialog siteTitle={siteTitle} announcement={siteAnnouncement} />

			{/* 编辑目录（盘） */}
			{editingFolder && (
				<EditFolderDialog
					folder={editingFolder}
					storageOptions={storages.map((s) => ({ id: s.id, name: s.name }))}
					onUpdated={refreshStorages}
					onClose={() => setEditingFolder(null)}
				/>
			)}

			{/* 新建顶层目录（侧边栏「目录」+ 按钮） */}
			{showTopFolder && isAdmin && (
				<NewFolderDialog
					isAdmin={isAdmin}
					currentFolderId={null}
					currentFolderName=""
					storageOptions={storages.map((s) => ({ id: s.id, name: s.name }))}
					// 顶层新建像「资源存储」那样的普通目录默认单盘；要聚合盘自己再选
					defaultMode="single"
					onCreated={refreshStorages}
					onClose={() => setShowTopFolder(false)}
				/>
			)}

			{/* 守盘小猫：上传时说加油 */}
			<Live2DHome
				busy={uploadBusy}
				modelKey={petModel}
				aiConfigured={petAiConfigured}
				dark={isDark}
				userIdentity={user ? String(user.id) : null}
			/>

			{showLogin && (
				<LoginDialog
					onSuccess={refreshStorages}
					onClose={() => setShowLogin(false)}
				/>
			)}

			{/* 管理面板 */}
			{showAdmin && isAdmin && user && (
				<AdminPanel
					// 管理员分支下 loader 总是返回全量桶字段（非管理员已被裁剪）
					storages={storages as StorageInfo[]}
					webdavEnabled={webdavEnabled}
					currentUserId={user.id}
					onStoragesChanged={refreshStorages}
					onClose={() => setShowAdmin(false)}
					onShowStats={(storage) => setStatsStorage(storage)}
					onEditStorage={(storage) => setEditingStorage(storage)}
					onAddStorage={() => setShowAddStorage(true)}
					// 形象切换后重读 loader，守盘助手当场换人
					onPetModelChanged={() => revalidator.revalidate()}
				/>
			)}

			{/* 个人资料 */}
			{showProfile && user && (
				<ProfileDialog
					user={user as CurrentUser}
					onSaved={refreshStorages}
					onClose={() => setShowProfile(false)}
				/>
			)}

			{/* 编辑 / 新建存储表单 */}
			{editingStorage && (
				<StorageFormDialog
					initial={editingStorage}
					onSaved={refreshStorages}
					onClose={() => setEditingStorage(null)}
				/>
			)}
			{showAddStorage && (
				<StorageFormDialog
					initial={null}
					onSaved={refreshStorages}
					onClose={() => setShowAddStorage(false)}
				/>
			)}

			{/* 存储统计（管理面板入口） */}
			{statsStorage && (
				<StatsDialog
					storageId={statsStorage.id}
					storageName={statsStorage.name}
					quotaBytes={
						typeof statsStorage.config?.quotaBytes === "number"
							? statsStorage.config.quotaBytes
							: undefined
					}
					onClose={() => setStatsStorage(null)}
				/>
			)}
		</div>
	);
}







