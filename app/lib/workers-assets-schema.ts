export const WORKERS_ASSETS_SCHEMA = [
	`CREATE TABLE IF NOT EXISTS wa_state (
		storage_id INTEGER PRIMARY KEY REFERENCES storages(id) ON DELETE CASCADE,
		owner_tag TEXT NOT NULL,
		read_key TEXT NOT NULL,
		lease_token TEXT,
		lease_until INTEGER NOT NULL DEFAULT 0
	)`,
	`CREATE TABLE IF NOT EXISTS wa_objects (
		id TEXT PRIMARY KEY,
		storage_id INTEGER NOT NULL REFERENCES storages(id) ON DELETE CASCADE,
		object_key TEXT NOT NULL,
		size INTEGER NOT NULL,
		chunk_size INTEGER NOT NULL,
		content_type TEXT NOT NULL,
		status TEXT NOT NULL DEFAULT 'uploading',
		created_at TEXT NOT NULL DEFAULT (datetime('now'))
	)`,
	`CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_ready_key ON wa_objects(storage_id, object_key) WHERE status = 'ready'`,
	`CREATE INDEX IF NOT EXISTS idx_wa_objects_storage ON wa_objects(storage_id, status)`,
	`CREATE TABLE IF NOT EXISTS wa_parts (
		object_id TEXT NOT NULL REFERENCES wa_objects(id) ON DELETE CASCADE,
		part_number INTEGER NOT NULL,
		asset_path TEXT NOT NULL,
		asset_hash TEXT NOT NULL,
		checksum TEXT NOT NULL,
		size INTEGER NOT NULL,
		PRIMARY KEY(object_id, part_number)
	)`,
];
