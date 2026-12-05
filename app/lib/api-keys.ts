import { getUserById, type User } from "./users";

export interface ApiKeyInfo {
	id: string;
	name: string;
	createdAt: string;
	expiresAt: string | null;
}

export interface ApiKey extends ApiKeyInfo {
	userId: number;
}

function toHex(bytes: Uint8Array): string {
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hashApiKey(token: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return toHex(new Uint8Array(digest));
}

export async function createApiKey(
	db: D1Database,
	userId: number,
	name: string,
	expiresAt: string | null
): Promise<{ apiKey: ApiKeyInfo; token: string }> {
	const randomBytes = new Uint8Array(32);
	crypto.getRandomValues(randomBytes);
	const token = `wlist_${toHex(randomBytes)}`;
	const result = await db
		.prepare(
			"INSERT INTO api_keys (id, user_id, name, key_hash, expires_at) VALUES (?, ?, ?, ?, ?) RETURNING id, name, created_at, expires_at"
		)
		.bind(crypto.randomUUID(), userId, name, await hashApiKey(token), expiresAt)
		.first<{ id: string; name: string; created_at: string; expires_at: string | null }>();

	if (!result) throw new Error("创建 API 密钥失败");
	return {
		apiKey: {
			id: result.id,
			name: result.name,
			createdAt: result.created_at,
			expiresAt: result.expires_at,
		},
		token,
	};
}

export async function listApiKeys(
	db: D1Database,
	userId: number
): Promise<ApiKeyInfo[]> {
	const result = await db
		.prepare(
			"SELECT id, name, created_at AS createdAt, expires_at AS expiresAt FROM api_keys WHERE user_id = ? ORDER BY created_at DESC"
		)
		.bind(userId)
		.all<ApiKeyInfo>();
	return result.results ?? [];
}

export async function revokeApiKey(
	db: D1Database,
	userId: number,
	id: string
): Promise<boolean> {
	const result = await db
		.prepare("DELETE FROM api_keys WHERE id = ? AND user_id = ?")
		.bind(id, userId)
		.run();
	return (result.meta?.changes ?? 0) > 0;
}

export async function findApiKey(
	db: D1Database,
	token: string
): Promise<{ id: string; userId: number; expiresAt: string | null; user: User } | null> {
	if (!/^wlist_[0-9a-f]{64}$/.test(token)) return null;

	const result = await db
		.prepare(
			`SELECT api_keys.id, api_keys.user_id, api_keys.expires_at
			 FROM api_keys
			 INNER JOIN users ON users.id = api_keys.user_id
			 WHERE api_keys.key_hash = ?
			   AND users.is_disabled = 0
			   AND (api_keys.expires_at IS NULL OR api_keys.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now'))`
		)
		.bind(await hashApiKey(token))
		.first<{ id: string; user_id: number; expires_at: string | null }>();
	if (!result) return null;

	const user = await getUserById(db, result.user_id);
	if (!user || user.isDisabled) return null;

	return {
		id: result.id,
		userId: result.user_id,
		expiresAt: result.expires_at,
		user,
	};
}
