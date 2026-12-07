import { WORKERS_ASSETS_SCHEMA } from "./workers-assets-schema";
import { validateWorkersAssetsConfig } from "./workers-assets-client";

export interface Storage {
	id: number;
	name: string;
	type: string;
	endpoint: string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
	bucket: string;
	basePath: string;
	config: Record<string, any>;
	saving: Record<string, any>;
	isPublic: boolean;
	guestList: boolean;
	guestDownload: boolean;
	guestUpload: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface StorageInput {
	name: string;
	type?: string;
	endpoint?: string;
	region?: string;
	accessKeyId?: string;
	secretAccessKey?: string;
	bucket?: string;
	basePath?: string;
	config?: Record<string, any>;
	saving?: Record<string, any>;
	isPublic?: boolean;
	guestList?: boolean;
	guestDownload?: boolean;
	guestUpload?: boolean;
}

/** 支持的存储后端类型 */
export const STORAGE_TYPES = [
	"s3",
	"webdav",
	"onedrive",
	"gdrive",
	"baiduyun",
	"alicloud",
	"workers_assets",
] as const;

export type StorageType = (typeof STORAGE_TYPES)[number];

interface StorageRow {
	id: number;
	name: string;
	type: string;
	endpoint: string;
	region: string;
	access_key_id: string;
	secret_access_key: string;
	bucket: string;
	base_path: string;
	config_json: string | null;
	saving_json: string | null;
	is_public: number;
	guest_list: number | null;
	guest_download: number | null;
	guest_upload: number | null;
	created_at: string;
	updated_at: string;
}

function safeParseJson(value: string | null): Record<string, any> {
	if (!value) {
		return {};
	}
	try {
		const parsed = JSON.parse(value) as Record<string, any>;
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

function rowToStorage(row: StorageRow): Storage {
	return {
		id: row.id,
		name: row.name?.trim() || "",
		type: row.type?.trim() || "s3",
		endpoint: row.endpoint?.trim() || "",
		region: row.region?.trim() || "",
		accessKeyId: row.access_key_id?.trim() || "",
		secretAccessKey: row.secret_access_key?.trim() || "",
		bucket: row.bucket?.trim() || "",
		basePath: row.base_path?.trim() || "",
		config: safeParseJson(row.config_json),
		saving: safeParseJson(row.saving_json),
		isPublic: row.is_public === 1,
		guestList:
			row.guest_list === 1 ||
			(row.guest_list === null && row.is_public === 1),
		guestDownload:
			row.guest_download === 1 ||
			(row.guest_download === null && row.is_public === 1),
		guestUpload: row.guest_upload === 1,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	};
}

export async function getAllStorages(db: D1Database): Promise<Storage[]> {
	const result = await db
		.prepare("SELECT * FROM storages ORDER BY name")
		.all<StorageRow>();

	return (result.results ?? []).map(rowToStorage);
}

/** 访客可见：开启任一访客权限（浏览/下载/上传）或标记为公开的存储 */
export async function getPublicStorages(db: D1Database): Promise<Storage[]> {
	const result = await db
		.prepare(
			"SELECT * FROM storages WHERE guest_list = 1 OR guest_download = 1 OR guest_upload = 1 OR is_public = 1 ORDER BY name"
		)
		.all<StorageRow>();

	return (result.results ?? []).map(rowToStorage);
}

export async function getStorageById(
	db: D1Database,
	id: number
): Promise<Storage | null> {
	const result = await db
		.prepare("SELECT * FROM storages WHERE id = ?")
		.bind(id)
		.first<StorageRow>();

	return result ? rowToStorage(result) : null;
}

export async function getStorageByName(
	db: D1Database,
	name: string
): Promise<Storage | null> {
	const result = await db
		.prepare("SELECT * FROM storages WHERE name = ?")
		.bind(name)
		.first<StorageRow>();

	return result ? rowToStorage(result) : null;
}

export async function createStorage(
	db: D1Database,
	input: StorageInput
): Promise<Storage> {
	// 统一 trim，防止隐藏空白字符导致签名失败
	const name = input.name.trim();
	const type = (input.type || "s3").trim();
	if (type === "workers_assets") validateWorkersAssetsConfig(input);
	const endpoint = input.endpoint || "";
	const region = input.region || "us-east-1";
	const accessKeyId = input.accessKeyId || "";
	const secretAccessKey = input.secretAccessKey || "";
	const bucket = input.bucket || "";
	const basePath = input.basePath || "";
	const configJson = JSON.stringify(input.config || {});
	const savingJson = JSON.stringify(input.saving || {});
	const isPublic = input.isPublic ? 1 : 0;
	const guestList =
		input.guestList !== undefined ? (input.guestList ? 1 : 0) : isPublic;
	const guestDownload =
		input.guestDownload !== undefined
			? input.guestDownload
				? 1
				: 0
			: isPublic;
	const guestUpload = input.guestUpload ? 1 : 0;

	const result = await db
		.prepare(
			`INSERT INTO storages (name, type, endpoint, region, access_key_id, secret_access_key, bucket, base_path, config_json, saving_json, is_public, guest_list, guest_download, guest_upload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`
		)
		.bind(
			name,
			type,
			endpoint,
			region,
			accessKeyId,
			secretAccessKey,
			bucket,
			basePath,
			configJson,
			savingJson,
			isPublic,
			guestList,
			guestDownload,
			guestUpload
		)
		.first<StorageRow>();

	if (!result) {
		throw new Error("Failed to create storage");
	}

	return rowToStorage(result);
}

export async function updateStorage(
	db: D1Database,
	id: number,
	input: Partial<StorageInput>
): Promise<Storage | null> {
	const existing = await getStorageById(db, id);
	if (!existing) {
		return null;
	}
	if (existing.type === "workers_assets" || input.type === "workers_assets") {
		if (input.type !== undefined && input.type !== existing.type) throw new Error("不能直接切换 Workers 静态资源盘的存储类型");
		validateWorkersAssetsConfig({ ...existing, ...input, config: { ...existing.config, ...input.config } });
		if ((["accessKeyId", "bucket", "endpoint", "basePath"] as const).some((field) => input[field] !== undefined && input[field] !== existing[field])) {
			const state = await db.prepare("SELECT storage_id FROM wa_state WHERE storage_id = ?").bind(id).first();
			if (state) throw new Error("已经使用的静态资源盘不能更换账户、Worker 名称或地址，请新增存储盘");
		}
	}

	const updates: string[] = [];
	const values: (string | number)[] = [];

	if (input.name !== undefined) {
		updates.push("name = ?");
		values.push(input.name.trim());
	}
	if (input.type !== undefined) {
		updates.push("type = ?");
		values.push(input.type.trim());
	}
	if (input.endpoint !== undefined) {
		updates.push("endpoint = ?");
		values.push(input.endpoint);
	}
	if (input.region !== undefined) {
		updates.push("region = ?");
		values.push(input.region);
	}
	if (input.accessKeyId !== undefined) {
		updates.push("access_key_id = ?");
		values.push(input.accessKeyId);
	}
	if (input.secretAccessKey !== undefined) {
		updates.push("secret_access_key = ?");
		values.push(input.secretAccessKey);
	}
	if (input.bucket !== undefined) {
		updates.push("bucket = ?");
		values.push(input.bucket);
	}
	if (input.basePath !== undefined) {
		updates.push("base_path = ?");
		values.push(input.basePath);
	}
	if (input.config !== undefined) {
		const mergedConfig = {
			...(existing.config || {}),
			...(input.config || {}),
		};
		updates.push("config_json = ?");
		values.push(JSON.stringify(mergedConfig));
	}
	if (input.saving !== undefined) {
		updates.push("saving_json = ?");
		values.push(JSON.stringify(input.saving || {}));
	}
	if (input.isPublic !== undefined) {
		updates.push("is_public = ?");
		values.push(input.isPublic ? 1 : 0);
	}
	if (input.guestList !== undefined) {
		updates.push("guest_list = ?");
		values.push(input.guestList ? 1 : 0);
	}
	if (input.guestDownload !== undefined) {
		updates.push("guest_download = ?");
		values.push(input.guestDownload ? 1 : 0);
	}
	if (input.guestUpload !== undefined) {
		updates.push("guest_upload = ?");
		values.push(input.guestUpload ? 1 : 0);
	}

	if (updates.length === 0) {
		return existing;
	}

	updates.push("updated_at = datetime('now')");
	values.push(id);

	const result = await db
		.prepare(
			`UPDATE storages SET ${updates.join(", ")} WHERE id = ? RETURNING *`
		)
		.bind(...values)
		.first<StorageRow>();

	return result ? rowToStorage(result) : null;
}

export async function deleteStorage(
	db: D1Database,
	id: number
): Promise<boolean> {
	const result = await db
		.prepare("DELETE FROM storages WHERE id = ?")
		.bind(id)
		.run();

	return (result.meta?.changes ?? 0) > 0;
}

/** 建表 + 旧库补列（D1 exec 按行分割语句，故逐条执行） */
let schemaInitialized = false;

export async function initDatabase(db: D1Database): Promise<void> {
	// 每个实例只跑一次：DDL 幂等，重复执行白白多十几条 D1 往返
	if (schemaInitialized) return;
	const ddl = [
		`CREATE TABLE IF NOT EXISTS storages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL DEFAULT 's3',
      endpoint TEXT NOT NULL,
      region TEXT NOT NULL DEFAULT 'us-east-1',
      access_key_id TEXT NOT NULL,
      secret_access_key TEXT NOT NULL,
      bucket TEXT NOT NULL,
      base_path TEXT DEFAULT '',
      config_json TEXT DEFAULT '{}',
      saving_json TEXT DEFAULT '{}',
      is_public INTEGER DEFAULT 0,
      guest_list INTEGER DEFAULT 1,
      guest_download INTEGER DEFAULT 1,
      guest_upload INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )`,
		`CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_type TEXT NOT NULL DEFAULT 'guest',
      user_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    )`,
		`CREATE TABLE IF NOT EXISTS api_keys (
			id TEXT PRIMARY KEY,
			user_id INTEGER NOT NULL,
			name TEXT NOT NULL,
			key_hash TEXT NOT NULL UNIQUE,
			created_at TEXT DEFAULT (datetime('now')),
			expires_at TEXT
		)`,
		`CREATE INDEX IF NOT EXISTS idx_api_keys_user_id ON api_keys(user_id)`,
		`CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT,
      display_name TEXT DEFAULT '',
      bio TEXT DEFAULT '',
      avatar_url TEXT DEFAULT '',
      role TEXT NOT NULL DEFAULT 'user',
      github_id TEXT,
      github_login TEXT,
      is_disabled INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )`,
		`CREATE TABLE IF NOT EXISTS user_storages (
      user_id INTEGER NOT NULL,
      storage_id INTEGER NOT NULL,
      can_list INTEGER DEFAULT 1,
      can_download INTEGER DEFAULT 1,
      can_upload INTEGER DEFAULT 0,
      PRIMARY KEY (user_id, storage_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (storage_id) REFERENCES storages(id) ON DELETE CASCADE
    )`,
		`CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      parent_id INTEGER,
      storage_id INTEGER NOT NULL,
      storage_path TEXT DEFAULT '',
      is_public INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (parent_id) REFERENCES folders(id) ON DELETE CASCADE,
      FOREIGN KEY (storage_id) REFERENCES storages(id) ON DELETE CASCADE
    )`,
		`CREATE TABLE IF NOT EXISTS user_folders (
      user_id INTEGER NOT NULL,
      folder_id INTEGER NOT NULL,
      can_list INTEGER DEFAULT 1,
      can_download INTEGER DEFAULT 1,
      can_upload INTEGER DEFAULT 0,
      PRIMARY KEY (user_id, folder_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE
    )`,
		`CREATE TABLE IF NOT EXISTS shares (
      id TEXT PRIMARY KEY,
      storage_id INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      is_directory INTEGER DEFAULT 0,
      share_token TEXT NOT NULL UNIQUE,
      expires_at TEXT,
      password_hash TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (storage_id) REFERENCES storages(id) ON DELETE CASCADE
    )`,
		`CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      storage_id INTEGER,
      path TEXT,
      user_type TEXT NOT NULL DEFAULT 'guest',
      ip TEXT,
      user_agent TEXT,
      detail TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (storage_id) REFERENCES storages(id) ON DELETE SET NULL
    )`,
		// 聚合盘：大文件切片分布到多个桶，清单存 D1
		`CREATE TABLE IF NOT EXISTS pool_files (
      id TEXT PRIMARY KEY,
      folder_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      chunk_size INTEGER NOT NULL DEFAULT 0,
      content_type TEXT DEFAULT 'application/octet-stream',
      status TEXT NOT NULL DEFAULT 'uploading',
      chunks TEXT NOT NULL DEFAULT '[]',
      created_at TEXT DEFAULT (datetime('now')),
      uploader_id INTEGER,
      FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE
    )`,
		`CREATE INDEX IF NOT EXISTS idx_pool_files_folder ON pool_files(folder_id)`,
		// Telegram 盘：对象本体是 TG 消息，这里存元数据（file_id/message_id）
		`CREATE TABLE IF NOT EXISTS tg_objects (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      storage_id INTEGER NOT NULL,
      object_key TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      message_id INTEGER NOT NULL,
      file_id TEXT NOT NULL,
      file_unique_id TEXT,
      size INTEGER DEFAULT 0,
      content_type TEXT DEFAULT 'application/octet-stream',
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(storage_id, object_key),
      FOREIGN KEY (storage_id) REFERENCES storages(id) ON DELETE CASCADE
    )`,
		// 杂项设置（键值对）：如守盘助手的 AI 接入配置。敏感值（API key）只存服务端
		...WORKERS_ASSETS_SCHEMA,
		`CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`,
		// 守盘助手聊天用量：每个身份（登录用户/访客IP）累计次数，上限见 api.pet
		`CREATE TABLE IF NOT EXISTS pet_chat_usage (
      k TEXT PRIMARY KEY,
      n INTEGER NOT NULL DEFAULT 0
    )`,
		// 用户自接的 AI 模型（BYOK：接入自己的 key 后无限畅聊）
		`CREATE TABLE IF NOT EXISTS pet_user_config (
      user_id INTEGER PRIMARY KEY,
      json TEXT NOT NULL
    )`,
		`CREATE INDEX IF NOT EXISTS idx_tg_objects_storage ON tg_objects(storage_id)`,
		`CREATE INDEX IF NOT EXISTS idx_storages_is_public ON storages(is_public)`,
		`CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at)`,
		`CREATE INDEX IF NOT EXISTS idx_shares_token ON shares(share_token)`,
		`CREATE INDEX IF NOT EXISTS idx_shares_storage_id ON shares(storage_id)`,
	];
	for (const stmt of ddl) {
		await db.prepare(stmt).run();
	}

	// 迁移：为旧版 storages 表补 config_json / saving_json 列
	const cols = await db
		.prepare("PRAGMA table_info(storages)")
		.all<{ name: string }>();
	const names = new Set((cols.results ?? []).map((c) => c.name));
	if (names.size > 0) {
		if (!names.has("config_json")) {
			await db
				.prepare("ALTER TABLE storages ADD COLUMN config_json TEXT DEFAULT '{}'")
				.run();
		}
		if (!names.has("saving_json")) {
			await db
				.prepare("ALTER TABLE storages ADD COLUMN saving_json TEXT DEFAULT '{}'")
				.run();
		}
	}

	// 迁移：为旧版 shares 表补 password_hash 列（分享访问密码）
	const shareCols = await db
		.prepare("PRAGMA table_info(shares)")
		.all<{ name: string }>();
	const shareNames = new Set((shareCols.results ?? []).map((c) => c.name));
	if (shareNames.size > 0 && !shareNames.has("password_hash")) {
		await db.prepare("ALTER TABLE shares ADD COLUMN password_hash TEXT").run();
	}

	// 迁移：为旧版 sessions 表补 user_id 列
	const sessionCols = await db
		.prepare("PRAGMA table_info(sessions)")
		.all<{ name: string }>();
	const sessionNames = new Set((sessionCols.results ?? []).map((c) => c.name));
	if (sessionNames.size > 0 && !sessionNames.has("user_id")) {
		await db
			.prepare("ALTER TABLE sessions ADD COLUMN user_id INTEGER")
			.run();
	}

	// 迁移：folders 增加 聚合盘模式 mode / 访客上传 guest_upload / 池成员 pool_members
	const folderCols = await db
		.prepare("PRAGMA table_info(folders)")
		.all<{ name: string }>();
	const folderNames = new Set((folderCols.results ?? []).map((c) => c.name));
	if (folderNames.size > 0) {
		if (!folderNames.has("mode")) {
			await db
				.prepare("ALTER TABLE folders ADD COLUMN mode TEXT DEFAULT 'normal'")
				.run();
		}
		if (!folderNames.has("guest_upload")) {
			await db
				.prepare("ALTER TABLE folders ADD COLUMN guest_upload INTEGER DEFAULT 0")
				.run();
		}
		if (!folderNames.has("pool_members")) {
			await db
				.prepare("ALTER TABLE folders ADD COLUMN pool_members TEXT")
				.run();
		}
	}

	// 迁移：pool_files 增加上传者归属 uploader_id（删除/重命名的所有权校验）。
	// NULL = 访客上传或迁移前旧数据 —— 两者都只有管理员能删，语义一致无需回填
	const poolCols = await db
		.prepare("PRAGMA table_info(pool_files)")
		.all<{ name: string }>();
	const poolNames = new Set((poolCols.results ?? []).map((c) => c.name));
	if (poolNames.size > 0 && !poolNames.has("uploader_id")) {
		await db
			.prepare("ALTER TABLE pool_files ADD COLUMN uploader_id INTEGER")
			.run();
	}

	schemaInitialized = true;
}

// ---------- 备份/导入（兼容 CList 备份格式） ----------

export interface StorageBackupItem {
	name: string;
	type: string;
	endpoint: string;
	region: string;
	accessKeyId: string;
	secretAccessKey: string;
	bucket: string;
	basePath: string;
	config?: Record<string, any>;
	saving?: Record<string, any>;
	isPublic: boolean;
	guestList: boolean;
	guestDownload: boolean;
	guestUpload: boolean;
}

export interface BackupData {
	version: number;
	exportedAt: string;
	storages: StorageBackupItem[];
}

/** 导出全部存储配置（包含密钥） */
export async function exportStoragesForBackup(
	db: D1Database
): Promise<BackupData> {
	const storages = await getAllStorages(db);

	return {
		version: 1,
		exportedAt: new Date().toISOString(),
		storages: storages.map((s) => ({
			name: s.name,
			type: s.type,
			endpoint: s.endpoint,
			region: s.region,
			accessKeyId: s.accessKeyId,
			secretAccessKey: s.secretAccessKey,
			bucket: s.bucket,
			basePath: s.basePath,
			config: s.config || {},
			saving: s.saving || {},
			isPublic: s.isPublic,
			guestList: s.guestList,
			guestDownload: s.guestDownload,
			guestUpload: s.guestUpload,
		})),
	};
}

/** 从备份导入存储：merge 跳过同名，replace 清空后导入 */
export async function importStoragesFromBackup(
	db: D1Database,
	backup: BackupData,
	mode: "merge" | "replace"
): Promise<{ imported: number; skipped: number; errors: string[] }> {
	const errors: string[] = [];
	let imported = 0;
	let skipped = 0;

	if (mode === "replace") {
		await db.prepare("DELETE FROM storages").run();
	}

	for (const item of backup.storages) {
		try {
			const existing = await getStorageByName(db, item.name);

			if (existing && mode === "merge") {
				skipped++;
				continue;
			}

			await createStorage(db, {
				name: item.name,
				type: item.type,
				endpoint: item.endpoint,
				region: item.region,
				accessKeyId: item.accessKeyId,
				secretAccessKey: item.secretAccessKey,
				bucket: item.bucket,
				basePath: item.basePath,
				config: item.config || {},
				saving: item.saving || {},
				isPublic: item.isPublic,
				guestList: item.guestList,
				guestDownload: item.guestDownload,
				guestUpload: item.guestUpload,
			});
			imported++;
		} catch (err) {
			errors.push(
				`Failed to import "${item.name}": ${err instanceof Error ? err.message : "Unknown error"}`
			);
		}
	}

	return { imported, skipped, errors };
}
