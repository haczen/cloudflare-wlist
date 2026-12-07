import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || "";
const cloudflareToken = process.env.CLOUDFLARE_API_TOKEN || "";
const password = process.env.WLIST_ADMIN_PASSWORD || "";
const mainWorker = process.env.WLIST_MAIN_WORKER || "wlist";
const storageWorker = process.env.WLIST_STORAGE_WORKER || "wlist-assets-drive";
const storageName = process.env.WLIST_STORAGE_NAME || "Workers 存储";
const folderName = process.env.WLIST_FOLDER_NAME || "Workers 文件";
if (!/^[a-f0-9]{32}$/i.test(accountId) || !cloudflareToken || !password) throw new Error("缺少 Cloudflare 账户、API Token 或网站管理员密码配置");
if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(mainWorker) || !/^wlist-assets-[a-z0-9-]{1,40}$/.test(storageWorker) || mainWorker === storageWorker) throw new Error("请使用有效的主站名称和独立存储 Worker 名称");
if (!storageName.trim() || !folderName.trim() || /[\/\\\r\n]/.test(folderName) || /[\r\n]/.test(storageName)) throw new Error("存储和目录名称无效");

async function cloudflare(path, allowMissing = false) {
	const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/${path}`, {
		headers: { Authorization: `Bearer ${cloudflareToken}` }, redirect: "error", signal: AbortSignal.timeout(45000),
	});
	const body = await response.json().catch(() => null);
	if (allowMissing && response.status === 404 && body?.errors?.some((error) => error.code === 10007)) return null;
	if (!response.ok || !body?.success) throw new Error(`Cloudflare 配置检查失败（HTTP ${response.status}），请检查部署 Token 的 Workers Scripts 编辑权限`);
	return body.result;
}

const subdomain = await cloudflare("subdomain");
if (!/^[a-z0-9][a-z0-9-]*$/.test(subdomain.subdomain || "")) throw new Error("账户尚未配置 workers.dev 子域");
const siteUrl = `https://${mainWorker}.${subdomain.subdomain}.workers.dev`;
const storageEndpoint = `https://${storageWorker}.${subdomain.subdomain}.workers.dev`;
const mainSettings = await cloudflare(`scripts/${mainWorker}/settings`);
const username = mainSettings.bindings?.find((binding) => binding.name === "ADMIN_USERNAME")?.text || "admin";
let cookie = "";
const temporaryFiles = [];
const pendingUploads = [];

async function site(path, init = {}) {
	const headers = new Headers(init.headers);
	if (cookie) headers.set("Cookie", cookie);
	const response = await fetch(`${siteUrl}${path}`, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(180000) });
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`网站 ${init.method || "GET"} ${path.split("?")[0]} 失败（HTTP ${response.status}）`);
	}
	return response;
}

async function json(path, body, method = "POST") {
	return (await site(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
}

async function retryRead(action) {
	let failure;
	for (let attempt = 0; attempt < 12; attempt++) {
		try { return await action(); }
		catch (error) { failure = error; if (attempt < 11) await delay(5000); }
	}
	throw failure;
}

function fileUrl(storageId, path, action) {
	const pathname = `/api/files/${storageId}/${path.split("/").map(encodeURIComponent).join("/")}`;
	return action ? `${pathname}?action=${action}` : pathname;
}

try {
	const login = await site("/api/storages", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "login", username, password }) });
	cookie = login.headers.getSetCookie().map((entry) => entry.split(";")[0]).join("; ");
	if (!cookie) throw new Error("网站未返回管理员会话");
	const listing = await (await site("/api/storages")).json();
	if (!listing.isAdmin) throw new Error("需要网站管理员权限");
	let storage = listing.storages.find((entry) => entry.type === "workers_assets" && entry.bucket === storageWorker);
	if (storage && (storage.endpoint.replace(/\/$/, "") !== storageEndpoint || storage.accessKeyId !== accountId)) throw new Error("同名存储已指向其他账户或地址，未修改配置");
	if (!storage) {
		if (listing.storages.some((entry) => entry.name === storageName)) throw new Error("网站中已有同名存储，请选择其他名称");
		if (await cloudflare(`scripts/${storageWorker}/settings`, true)) throw new Error("这个 Worker 已存在，请使用一个新的专用存储 Worker 名称");
		storage = (await json("/api/storages", {
			name: storageName, type: "workers_assets", accessKeyId: accountId, secretAccessKey: cloudflareToken,
			bucket: storageWorker, endpoint: storageEndpoint, basePath: "", config: { assetLimit: 20000 },
			isPublic: false, guestList: false, guestDownload: false, guestUpload: false,
		})).storage;
		console.log(`已添加存储：${storage.name}（ID ${storage.id}）`);
	} else { console.log(`使用已有存储：${storage.name}（ID ${storage.id}）`); }
	const roots = (await (await site("/api/folders")).json()).folders;
	let folder = roots.find((entry) => entry.storageId === storage.id && entry.mode === "normal");
	if (!folder) {
		if (roots.some((entry) => entry.name === folderName)) throw new Error("网站中已有同名目录，请选择其他名称");
		folder = (await json("/api/folders", { name: folderName, storageId: storage.id, isPublic: false, guestUpload: false, mode: "normal" })).folder;
		console.log(`已添加私有目录：${folder.name}（ID ${folder.id}）`);
	} else { console.log(`使用已有目录：${folder.name}（ID ${folder.id}）`); }
	const prefix = folder.storagePath ? `${folder.storagePath}/` : "";
	const directPath = `${prefix}.wlist-setup-${randomUUID()}.txt`;
	const directUrl = fileUrl(storage.id, directPath);
	const directBytes = Buffer.from(`WList Workers storage verification ${randomUUID()}`);
	temporaryFiles.push(directUrl);
	await site(directUrl, { method: "PUT", headers: { "Content-Type": "text/plain" }, body: directBytes });
	await retryRead(async () => assert.deepEqual(Buffer.from(await (await site(`${directUrl}?action=download`)).arrayBuffer()), directBytes));
	console.log("直接上传与下载验证通过");
	const multipartPath = `${prefix}.wlist-setup-${randomUUID()}.bin`;
	const multipartUrl = fileUrl(storage.id, multipartPath);
	const bytes = randomBytes(1057);
	const chunkSize = 512;
	const { uploadId } = await json(`${multipartUrl}?action=multipart-init`, { size: bytes.length, chunkSize, contentType: "application/octet-stream" });
	pendingUploads.push({ url: multipartUrl, uploadId });
	temporaryFiles.push(multipartUrl);
	const submitted = [];
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		const partNumber = submitted.length + 1;
		const chunk = bytes.subarray(offset, offset + chunkSize);
		const part = await (await site(`${multipartUrl}?action=multipart-upload&uploadId=${encodeURIComponent(uploadId)}&partNumber=${partNumber}`, { method: "PUT", body: chunk })).json();
		assert.equal(part.etag, createHash("sha256").update(chunk).digest("hex"));
		submitted.push({ partNumber, etag: part.etag });
	}
	await json(`${multipartUrl}?action=multipart-complete`, { uploadId, parts: submitted });
	await retryRead(async () => assert.deepEqual(Buffer.from(await (await site(`${multipartUrl}?action=download`)).arrayBuffer()), bytes));
	const ranged = await retryRead(async () => {
		const response = await site(`${multipartUrl}?action=download`, { headers: { Range: "bytes=509-517" } });
		assert.equal(response.status, 206);
		assert.equal(response.headers.get("Content-Range"), `bytes 509-517/${bytes.length}`);
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(509, 518));
		return true;
	});
	const manifest = await (await site(`${multipartUrl}?action=manifest`)).json();
	assert.equal(manifest.size, bytes.length);
	assert.equal(manifest.parts.length, submitted.length);
	for (const part of manifest.parts) assert.equal(part.sha256, submitted[part.partNumber - 1].etag);
	await retryRead(async () => assert.deepEqual(Buffer.from(await (await site(`${directUrl}?action=download`)).arrayBuffer()), directBytes));
	const protectedPath = `/.wlist-assets/${manifest.parts[0].sha256}.bin`;
	const unauthorized = await fetch(`${storageEndpoint}${protectedPath}`, { redirect: "error", signal: AbortSignal.timeout(20000) });
	await unauthorized.body?.cancel();
	assert.equal(unauthorized.status, 401);
	const guest = await fetch(`${siteUrl}${multipartUrl}?action=download`, { redirect: "error", signal: AbortSignal.timeout(20000) });
	await guest.body?.cancel();
	assert.ok(guest.status === 401 || guest.status === 403);
	assert.equal(ranged, true);
	console.log("分片上传、跨片 Range、SHA-256、旧文件保留及私有访问验证通过");
	for (const url of temporaryFiles) await site(url, { method: "DELETE" });
	temporaryFiles.length = 0;
	pendingUploads.length = 0;
	const summary = `存储已就绪：${storage.name}（ID ${storage.id}）\n目录：${folder.name}（ID ${folder.id}，私有）\n网站：${siteUrl}\n专用 Worker：${storageEndpoint}\n已通过真实上传、下载、分片、Range、校验、删除及鉴权测试。\n`;
	console.log(summary);
	if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
} finally {
	for (const { url, uploadId } of pendingUploads) await json(`${url}?action=multipart-abort`, { uploadId }).catch(() => console.warn("测试上传会话清理待重试"));
	for (const url of temporaryFiles) await site(url, { method: "DELETE" }).catch(() => console.warn("测试文件清理待重试"));
	if (cookie) await json("/api/storages", { action: "logout" }).catch(() => {});
}
