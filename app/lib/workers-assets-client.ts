import type { ListObjectsResult, S3Object } from "./s3-client";
import { WORKERS_ASSETS_GATEWAY } from "./workers-assets-gateway";

export const WORKERS_ASSET_CHUNK_SIZE = 20 * 1024 * 1024;
const MAX_PARTS = 1024;
const LEASE_MS = 10 * 60 * 1000;

interface AssetsConfig {
	storageId: number;
	db: D1Database;
	accountId: string;
	apiToken: string;
	workerName: string;
	endpoint: string;
	assetLimit?: number;
}

interface ObjectRow {
	id: string;
	object_key: string;
	size: number;
	chunk_size: number;
	content_type: string;
	status: string;
	created_at: string;
}

interface PartRow {
	part_number: number;
	asset_path: string;
	asset_hash: string;
	checksum: string;
	size: number;
}

interface StateRow {
	owner_tag: string;
	read_key: string;
}

interface ApiEnvelope<Result> {
	success: boolean;
	result: Result;
	errors?: { code?: number; message?: string }[];
}

export function validateWorkersAssetsConfig(input: {
	accessKeyId?: string;
	secretAccessKey?: string;
	bucket?: string;
	endpoint?: string;
	basePath?: string;
	config?: Record<string, unknown>;
}): void {
	if (!/^[a-f0-9]{32}$/i.test(input.accessKeyId || "")) throw new Error("Account ID 必须是 32 位十六进制字符");
	if (!input.secretAccessKey?.trim()) throw new Error("请填写具有 Workers Scripts 编辑权限的 Cloudflare API Token");
	if (!/^wlist-assets-[a-z0-9-]{1,40}$/.test(input.bucket || "")) throw new Error("专用 Worker 名称须以 wlist-assets- 开头，只能包含小写字母、数字和连字符");
	let endpoint: URL;
	try { endpoint = new URL(input.endpoint || ""); } catch { throw new Error("请填写专用 Worker 的 workers.dev 地址"); }
	if (endpoint.protocol !== "https:" || !endpoint.hostname.startsWith(`${input.bucket}.`) || !endpoint.hostname.endsWith(".workers.dev") || endpoint.port || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== "/") {
		throw new Error("Worker 地址应为 https://Worker名称.你的子域.workers.dev");
	}
	if (input.basePath) throw new Error("Workers 静态资源盘请通过虚拟目录设置路径，Base Path 留空");
	if (input.config?.assetLimit !== undefined && ![20000, 100000].includes(Number(input.config.assetLimit))) throw new Error("资源数量上限只能是 20000（免费）或 100000（付费）");
}

async function sha256(bytes: Uint8Array): Promise<string> {
	const hash = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
	return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function base64Stream(bytes: Uint8Array): ReadableStream<Uint8Array> {
	let offset = 0;
	return new ReadableStream({
		pull(controller) {
			if (offset >= bytes.length) { controller.close(); return; }
			const block = bytes.subarray(offset, offset + 24576);
			offset += block.length;
			controller.enqueue(new TextEncoder().encode(btoa(String.fromCharCode(...block))));
		},
	});
}

async function assetHash(bytes: Uint8Array): Promise<string> {
	const stream = base64Stream(bytes);
	const streamCrypto: Crypto & { DigestStream?: typeof DigestStream } = crypto;
	if (typeof streamCrypto.DigestStream === "function") {
		const digest = new streamCrypto.DigestStream("SHA-256");
		await stream.pipeTo(digest, { preventClose: true });
		const writer = digest.getWriter();
		await writer.write(new TextEncoder().encode("bin"));
		await writer.close();
		return Array.from(new Uint8Array(await digest.digest), (byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32);
	}
	const encoded = await new Response(stream).text();
	return (await sha256(new TextEncoder().encode(encoded + "bin"))).slice(0, 32);
}

function uploadForm(hashes: string[], load: (hash: string) => Promise<Uint8Array>): { body: ReadableStream<Uint8Array>; contentType: string } {
	const boundary = `wlist-${crypto.randomUUID()}`;
	const encoder = new TextEncoder();
	let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	let index = 0;
	return {
		contentType: `multipart/form-data; boundary=${boundary}`,
		body: new ReadableStream({
			async pull(controller) {
				if (!reader && index < hashes.length) {
					const hash = hashes[index++];
					reader = base64Stream(await load(hash)).getReader();
					controller.enqueue(encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${hash}"; filename="${hash}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
					return;
				}
				if (reader) {
					const result = await reader.read();
					if (!result.done) { controller.enqueue(result.value); return; }
					reader.releaseLock(); reader = null;
					controller.enqueue(encoder.encode("\r\n"));
					return;
				}
				controller.enqueue(encoder.encode(`--${boundary}--\r\n`));
				controller.close();
			},
			cancel: (reason) => reader?.cancel(reason),
		}),
	};
}

async function readBounded(body: ReadableStream<Uint8Array>, maximum: number): Promise<Uint8Array<ArrayBuffer>> {
	const reader = body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const result = await reader.read();
			if (result.done) break;
			size += result.value.byteLength;
			if (size > maximum) throw new Error("Workers 静态资源单片最多 20 MiB，请使用分块上传");
			chunks.push(result.value);
		}
	} catch (error) {
		await reader.cancel().catch(() => {});
		throw error;
	} finally { reader.releaseLock(); }
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
	return bytes;
}

export class WorkersAssetsClient {
	private config: AssetsConfig;
	constructor(config: AssetsConfig) {
		validateWorkersAssetsConfig({ accessKeyId: config.accountId, secretAccessKey: config.apiToken, bucket: config.workerName, endpoint: config.endpoint, config: { assetLimit: config.assetLimit ?? 20000 } });
		this.config = config;
	}

	private async api<Result>(path: string, init: RequestInit = {}, token = this.config.apiToken): Promise<Result> {
		const headers = new Headers(init.headers);
		headers.set("Authorization", `Bearer ${token}`);
		const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${this.config.accountId}/workers/${path}`, { ...init, headers, signal: AbortSignal.timeout(45000) });
		const body = await response.json().catch(() => null) as ApiEnvelope<Result> | null;
		if (!response.ok || !body?.success) {
			const codes = body?.errors?.map((entry) => entry.code).filter(Boolean).join(", ");
			throw new Error(`Cloudflare API 请求失败（HTTP ${response.status}${codes ? `，代码 ${codes}` : ""}），请检查 Token 权限、账户配额和 Worker 配置`);
		}
		return body.result;
	}

	private async state(): Promise<StateRow> {
		await this.config.db.prepare("INSERT OR IGNORE INTO wa_state (storage_id, owner_tag, read_key) VALUES (?, ?, ?)")
			.bind(this.config.storageId, `wlist-assets:${crypto.randomUUID()}`, crypto.randomUUID() + crypto.randomUUID()).run();
		const state = await this.config.db.prepare("SELECT owner_tag, read_key FROM wa_state WHERE storage_id = ?").bind(this.config.storageId).first<StateRow>();
		if (!state) throw new Error("存储状态不存在");
		return state;
	}

	private async locked<Result>(action: (state: StateRow, renew: () => Promise<void>) => Promise<Result>): Promise<Result> {
		const state = await this.state();
		const token = crypto.randomUUID();
		const result = await this.config.db.prepare("UPDATE wa_state SET lease_token = ?, lease_until = ? WHERE storage_id = ? AND lease_until < ?")
			.bind(token, Date.now() + LEASE_MS, this.config.storageId, Date.now()).run();
		if (!result.meta.changes) throw new Error("静态资源盘正在发布其他分片，请稍后重试");
		const renew = async () => {
			const updated = await this.config.db.prepare("UPDATE wa_state SET lease_until = ? WHERE storage_id = ? AND lease_token = ? AND lease_until > ?")
				.bind(Date.now() + LEASE_MS, this.config.storageId, token, Date.now()).run();
			if (!updated.meta.changes) throw new Error("发布锁已失效，请重试");
		};
		try { return await action(state, renew); }
		finally { await this.config.db.prepare("UPDATE wa_state SET lease_token = NULL, lease_until = 0 WHERE storage_id = ? AND lease_token = ?").bind(this.config.storageId, token).run(); }
	}

	private async assertOwned(state: StateRow): Promise<void> {
		const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${this.config.accountId}/workers/scripts/${this.config.workerName}/settings`, {
			headers: { Authorization: `Bearer ${this.config.apiToken}` }, signal: AbortSignal.timeout(15000),
		});
		const body = await response.json().catch(() => null) as ApiEnvelope<{ tags?: string[] }> | null;
		if (response.status === 404 && body?.errors?.some((error) => error.code === 10007)) return;
		if (!response.ok || !body?.success) throw new Error("无法读取专用 Worker 配置，请检查 Account ID 和 Workers Scripts 编辑权限");
		if (!body.result.tags?.includes(state.owner_tag)) throw new Error("这个 Worker 已存在且不属于当前静态资源盘，请更换 Worker 名称，避免覆盖已有服务");
	}

	private async parts(objectId: string): Promise<PartRow[]> {
		const result = await this.config.db.prepare("SELECT * FROM wa_parts WHERE object_id = ? ORDER BY part_number").bind(objectId).all<PartRow>();
		return result.results;
	}

	private async object(key: string, uploadId?: string): Promise<ObjectRow | null> {
		return uploadId
			? this.config.db.prepare("SELECT * FROM wa_objects WHERE storage_id = ? AND object_key = ? AND id = ?").bind(this.config.storageId, key, uploadId).first<ObjectRow>()
			: this.config.db.prepare("SELECT * FROM wa_objects WHERE storage_id = ? AND object_key = ? AND status = 'ready'").bind(this.config.storageId, key).first<ObjectRow>();
	}

	private async publish(state: StateRow, renew: () => Promise<void>, extra?: { path: string; bytes: Uint8Array; hash: string }): Promise<void> {
		await this.assertOwned(state);
		const rows = await this.config.db.prepare("SELECT p.*, o.id AS object_id FROM wa_parts p JOIN wa_objects o ON o.id = p.object_id WHERE o.storage_id = ?")
			.bind(this.config.storageId).all<PartRow & { object_id: string }>();
		const manifest: Record<string, { hash: string; size: number }> = {};
		for (const part of rows.results) {
			manifest[part.asset_path] = { hash: part.asset_hash, size: part.size };
		}
		if (extra) manifest[extra.path] = { hash: extra.hash, size: extra.bytes.byteLength };
		if (Object.keys(manifest).length > (this.config.assetLimit ?? 20000)) throw new Error("静态资源数量已达配置上限，请增加存储盘或清理文件");
		const session = await this.api<{ jwt: string; buckets: string[][] }>(`scripts/${this.config.workerName}/assets-upload-session`, {
			method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ manifest }),
		});
		let completion = session.buckets.length ? "" : session.jwt;
		let rawUpload = false;
		try { rawUpload = JSON.parse(atob(session.jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).wrangler_single_asset_uploads === true; } catch { rawUpload = false; }
		const pathsByHash = new Map(Object.entries(manifest).map(([path, part]) => [part.hash, path]));
		const load = async (hash: string): Promise<Uint8Array> => {
			await renew();
			const path = pathsByHash.get(hash);
			if (!path) throw new Error("Cloudflare 返回了未知资源哈希");
			if (extra?.hash === hash) return extra.bytes;
			const response = await this.readBatch(state, [{ path, start: 0, end: manifest[path].size - 1 }]);
			const bytes = await readBounded(response.body!, WORKERS_ASSET_CHUNK_SIZE);
			if (await assetHash(bytes) !== hash) throw new Error("旧分片读取校验失败，未发布新版本");
			return bytes;
		};
		const buckets = rawUpload ? session.buckets.flat().map((hash) => [hash]) : session.buckets;
		for (const bucket of buckets) {
			if (!bucket.length) continue;
			let result: { jwt?: string };
			if (rawUpload) {
				result = await this.api(`assets/upload/${bucket[0]}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: await load(bucket[0]) as Uint8Array<ArrayBuffer> }, session.jwt);
			} else {
				const form = uploadForm(bucket, load);
				result = await this.api("assets/upload?base64=true", { method: "POST", headers: { "Content-Type": form.contentType }, body: form.body }, session.jwt);
			}
			if (result.jwt) completion = result.jwt;
		}
		if (!completion) throw new Error("资源上传尚未完成，未发布新版本，请重试");
		await renew();
		const form = new FormData();
		form.set("metadata", new Blob([JSON.stringify({
			main_module: "gateway.js", compatibility_date: "2026-12-07", tags: [state.owner_tag],
			assets: { jwt: completion, config: { html_handling: "none", not_found_handling: "none", run_worker_first: true } },
			bindings: [{ name: "ASSETS", type: "assets" }, { name: "READ_KEY", type: "secret_text", text: state.read_key }, { name: "OWNER_TAG", type: "plain_text", text: state.owner_tag }],
			observability: { enabled: true, traces: { enabled: true } },
		})], { type: "application/json" }));
		form.set("gateway.js", new Blob([WORKERS_ASSETS_GATEWAY], { type: "application/javascript+module" }), "gateway.js");
		await this.api(`scripts/${this.config.workerName}`, { method: "PUT", body: form });
		await this.api(`scripts/${this.config.workerName}/subdomain`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: true, previews_enabled: false }) });
	}

	private async readBatch(state: StateRow, parts: { path: string; start: number; end: number }[]): Promise<Response> {
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 120000);
		try {
			const response = await fetch(`${this.config.endpoint.replace(/\/$/, "")}/read`, {
				method: "POST", headers: { Authorization: `Bearer ${state.read_key}`, "Content-Type": "application/json" }, body: JSON.stringify(parts), signal: controller.signal,
			});
			if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error(`分片读取失败（HTTP ${response.status}），发布传播可能尚未完成，请稍后重试`); }
			return response;
		} finally { clearTimeout(timeout); }
	}

	private async cleanup(state: StateRow, renew: () => Promise<void>): Promise<void> {
		try { await this.publish(state, renew); }
		catch { console.warn(JSON.stringify({ event: "workers_assets.cleanup_pending", storageId: this.config.storageId })); }
	}

	async listObjects(prefix = "", delimiter = "/", maxKeys = 1000, continuationToken?: string): Promise<ListObjectsResult> {
		const rows = await this.config.db.prepare("SELECT * FROM wa_objects WHERE storage_id = ? AND status = 'ready' ORDER BY object_key").bind(this.config.storageId).all<ObjectRow>();
		const normalized = prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix;
		const entries = new Map<string, S3Object>();
		for (const row of rows.results) {
			if (!row.object_key.startsWith(normalized)) continue;
			const rest = row.object_key.slice(normalized.length);
			if (!rest) continue;
			const slash = delimiter ? rest.indexOf(delimiter) : -1;
			const directory = slash >= 0;
			const key = directory ? normalized + rest.slice(0, slash + 1) : row.object_key;
			entries.set(key, { key, name: directory ? rest.slice(0, slash) : rest, isDirectory: directory || key.endsWith("/"), size: directory ? 0 : row.size, lastModified: row.created_at });
		}
		const all = [...entries.values()].sort((first, second) => first.key < second.key ? -1 : first.key > second.key ? 1 : 0).filter((entry) => !continuationToken || entry.key > continuationToken);
		const objects = all.slice(0, Math.max(1, Math.min(maxKeys, 1000)));
		return { objects, prefixes: objects.filter((entry) => entry.isDirectory).map((entry) => entry.key), isTruncated: all.length > objects.length, nextContinuationToken: all.length > objects.length ? objects.at(-1)?.key : undefined };
	}

	async initiateMultipartUpload(key: string, contentType = "application/octet-stream", options?: { size?: number; chunkSize?: number }): Promise<string> {
		const size = options?.size;
		const chunkSize = options?.chunkSize ?? WORKERS_ASSET_CHUNK_SIZE;
		if (!key || !Number.isSafeInteger(size) || size! < 0 || !Number.isSafeInteger(chunkSize) || chunkSize <= 0 || chunkSize > WORKERS_ASSET_CHUNK_SIZE || Math.ceil(size! / chunkSize) > MAX_PARTS) throw new Error("请提供有效文件大小与分片大小；每片不超过 20 MiB，每个文件最多 1024 片");
		const id = crypto.randomUUID();
		await this.config.db.prepare("INSERT INTO wa_objects (id, storage_id, object_key, size, chunk_size, content_type) VALUES (?, ?, ?, ?, ?, ?)").bind(id, this.config.storageId, key, size, chunkSize, contentType).run();
		return id;
	}

	async uploadPart(key: string, uploadId: string, partNumber: number, body: ReadableStream<Uint8Array>, _contentLength?: number): Promise<string> {
		return this.locked(async (state, renew) => {
			const object = await this.object(key, uploadId);
			if (!object || object.status !== "uploading") throw new Error("上传会话不存在或已结束");
			const bytes = await readBounded(body, WORKERS_ASSET_CHUNK_SIZE);
			const checksum = await sha256(bytes);
			const hash = await assetHash(bytes);
			const expectedSize = Math.min(object.chunk_size, object.size - (partNumber - 1) * object.chunk_size);
			if (!Number.isSafeInteger(partNumber) || partNumber < 1 || expectedSize <= 0 || bytes.byteLength !== expectedSize) throw new Error("分片编号或实际字节数与上传计划不一致");
			const existing = (await this.parts(uploadId)).find((part) => part.part_number === partNumber);
			if (existing?.checksum === checksum) return checksum;
			const path = `/.wlist-assets/${checksum}.bin`;
			await this.publish(state, renew, { path, bytes, hash });
			await renew();
			await this.config.db.prepare("INSERT INTO wa_parts (object_id, part_number, asset_path, asset_hash, checksum, size) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(object_id, part_number) DO UPDATE SET asset_path = excluded.asset_path, asset_hash = excluded.asset_hash, checksum = excluded.checksum, size = excluded.size")
				.bind(uploadId, partNumber, path, hash, checksum, bytes.byteLength).run();
			if (existing) await this.cleanup(state, renew);
			return checksum;
		});
	}

	async completeMultipartUpload(key: string, uploadId: string, submitted: { partNumber: number; etag: string }[]): Promise<void> {
		await this.locked(async (state, renew) => {
			const object = await this.object(key, uploadId);
			if (!object) throw new Error("上传会话不存在");
			const parts = await this.parts(uploadId);
			if (parts.length !== Math.ceil(object.size / object.chunk_size) || submitted.length !== parts.length || new Set(submitted.map((part) => part.partNumber)).size !== parts.length || parts.some((part, index) => part.part_number !== index + 1 || !submitted.some((item) => item.partNumber === part.part_number && item.etag === part.checksum)) || parts.reduce((sum, part) => sum + part.size, 0) !== object.size) throw new Error("分片不完整或校验值不匹配，无法完成上传");
			if (object.status === "ready") return;
			const previous = await this.object(key);
			await this.config.db.batch([
				this.config.db.prepare("DELETE FROM wa_objects WHERE storage_id = ? AND object_key = ? AND status = 'ready' AND id != ?").bind(this.config.storageId, key, uploadId),
				this.config.db.prepare("UPDATE wa_objects SET status = 'ready' WHERE id = ?").bind(uploadId),
			]);
			if (previous?.size) await this.cleanup(state, renew);
		});
	}

	async putObject(key: string, body: ArrayBuffer | string | ReadableStream<Uint8Array>, contentType = "application/octet-stream"): Promise<void> {
		const stream = body instanceof ReadableStream ? body : new Response(body).body!;
		const bytes = await readBounded(stream, WORKERS_ASSET_CHUNK_SIZE);
		const id = await this.initiateMultipartUpload(key, contentType, { size: bytes.byteLength });
		try {
			const submitted = bytes.byteLength ? [{ partNumber: 1, etag: await this.uploadPart(key, id, 1, new Response(bytes).body!) }] : [];
			await this.completeMultipartUpload(key, id, submitted);
		} catch (error) {
			await this.abortMultipartUpload(key, id).catch(() => {});
			throw error;
		}
	}

	async getObject(key: string, rangeHeader?: string): Promise<Response> {
		const object = await this.object(key);
		if (!object) return new Response("Not found", { status: 404 });
		let start = 0;
		let end = object.size - 1;
		if (rangeHeader) {
			const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
			if (!match || (!match[1] && !match[2]) || !object.size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${object.size}` } });
			start = match[1] ? Number(match[1]) : Math.max(0, object.size - Number(match[2]));
			end = match[1] && match[2] ? Math.min(Number(match[2]), end) : end;
			if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= object.size) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${object.size}` } });
		}
		if (object.size === 0) return new Response(null, { headers: { "Content-Type": object.content_type, "Content-Length": "0", "Accept-Ranges": "bytes", "Cache-Control": "private, no-store" } });
		const parts = await this.parts(object.id);
		if (parts.reduce((sum, part) => sum + part.size, 0) !== object.size) throw new Error("文件清单不完整，请恢复 D1 备份");
		const selected = parts.flatMap((part) => {
			const offset = (part.part_number - 1) * object.chunk_size;
			return offset <= end && offset + part.size > start ? [{ path: part.asset_path, start: Math.max(0, start - offset), end: Math.min(part.size - 1, end - offset) }] : [];
		});
		const state = await this.state();
		const firstBatch = await this.readBatch(state, selected.slice(0, 32));
		let cursor = 32;
		let reader: ReadableStreamDefaultReader<Uint8Array> | null = firstBatch.body!.getReader();
		let canceled = false;
		const stream = new ReadableStream<Uint8Array>({
			pull: async (controller) => {
				try {
					while (!canceled) {
						if (!reader) {
							if (cursor >= selected.length) { controller.close(); return; }
							const response = await this.readBatch(state, selected.slice(cursor, cursor + 32));
							if (canceled) { await response.body?.cancel(); return; }
							cursor += 32;
							reader = response.body!.getReader();
						}
						const result = await reader.read();
						if (canceled) return;
						if (result.done) { reader.releaseLock(); reader = null; continue; }
						controller.enqueue(result.value);
						return;
					}
				} catch (error) { await reader?.cancel().catch(() => {}); if (!canceled) controller.error(error); }
			},
			cancel: async (reason) => { canceled = true; await reader?.cancel(reason); },
		});
		return new Response(stream, { status: rangeHeader ? 206 : 200, headers: {
			"Content-Type": object.content_type, "Content-Length": String(Math.max(0, end - start + 1)), "Accept-Ranges": "bytes", "Cache-Control": "private, no-store",
			...(rangeHeader ? { "Content-Range": `bytes ${start}-${end}/${object.size}` } : {}),
		} });
	}

	async headObject(key: string): Promise<{ contentLength: number; contentType: string; lastModified: string } | null> {
		const object = await this.object(key);
		return object ? { contentLength: object.size, contentType: object.content_type, lastModified: object.created_at } : null;
	}

	async fileManifest(key: string) {
		const object = await this.object(key);
		if (!object) throw new Error("文件不存在");
		return { name: key.split("/").pop(), size: object.size, chunkSize: object.chunk_size, parts: (await this.parts(object.id)).map((part) => ({ partNumber: part.part_number, size: part.size, sha256: part.checksum })) };
	}

	async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
		await this.locked(async (state, renew) => {
			const object = await this.object(key, uploadId);
			if (!object || object.status === "ready") return;
			const hasParts = (await this.parts(uploadId)).length > 0;
			await this.config.db.prepare("DELETE FROM wa_objects WHERE id = ?").bind(uploadId).run();
			if (hasParts) await this.cleanup(state, renew);
		});
	}

	async deleteObject(key: string): Promise<void> { await this.deleteObjects([key]); }
	async deleteObjects(keys: string[]): Promise<number> {
		return this.locked(async (state, renew) => {
			const rows = await this.config.db.prepare("SELECT id, object_key FROM wa_objects WHERE storage_id = ? AND status = 'ready'").bind(this.config.storageId).all<{ id: string; object_key: string }>();
			const ids = rows.results.filter((row) => keys.includes(row.object_key)).map((row) => row.id);
			if (!ids.length) return 0;
			const count = await this.config.db.prepare("SELECT COUNT(*) AS count FROM wa_parts p JOIN wa_objects o ON o.id = p.object_id WHERE o.storage_id = ?").bind(this.config.storageId).first<{ count: number }>();
			for (let offset = 0; offset < ids.length; offset += 50) await this.config.db.batch(ids.slice(offset, offset + 50).map((id) => this.config.db.prepare("DELETE FROM wa_objects WHERE id = ?").bind(id)));
			if (count?.count) await this.cleanup(state, renew);
			return ids.length;
		});
	}

	async createFolder(key: string): Promise<void> {
		const folderKey = key.endsWith("/") ? key : `${key}/`;
		await this.config.db.prepare("INSERT OR IGNORE INTO wa_objects (id, storage_id, object_key, size, chunk_size, content_type, status) VALUES (?, ?, ?, 0, ?, 'application/x-directory', 'ready')").bind(crypto.randomUUID(), this.config.storageId, folderKey, WORKERS_ASSET_CHUNK_SIZE).run();
	}

	async copyObject(source: string, destination: string): Promise<void> {
		await this.locked(async (state, renew) => {
			const object = await this.object(source);
			if (!object) throw new Error("源文件不存在");
			if (source === destination) return;
			const previous = await this.object(destination);
			const id = crypto.randomUUID();
			await this.config.db.batch([
				this.config.db.prepare("DELETE FROM wa_objects WHERE storage_id = ? AND object_key = ? AND status = 'ready'").bind(this.config.storageId, destination),
				this.config.db.prepare("INSERT INTO wa_objects (id, storage_id, object_key, size, chunk_size, content_type, status) VALUES (?, ?, ?, ?, ?, ?, 'ready')").bind(id, this.config.storageId, destination, object.size, object.chunk_size, object.content_type),
				this.config.db.prepare("INSERT INTO wa_parts (object_id, part_number, asset_path, asset_hash, checksum, size) SELECT ?, part_number, asset_path, asset_hash, checksum, size FROM wa_parts WHERE object_id = ?").bind(id, object.id),
			]);
			if (previous?.size) await this.cleanup(state, renew);
		});
	}

	async getSignedUrl(): Promise<string> { throw new Error("静态资源盘通过本站鉴权下载，请使用代理下载接口"); }
	async getSignedPutUrl(): Promise<string> { throw new Error("静态资源盘使用分片代理上传"); }
	async getSignedUploadPartUrl(): Promise<string> { throw new Error("静态资源盘使用分片代理上传"); }
}
