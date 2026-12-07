import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, unlink, rmdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

async function loadTypeScript(path, replacements = {}) {
	let source = await readFile(new URL(path, import.meta.url), "utf8");
	for (const [specifier, url] of Object.entries(replacements)) source = source.replaceAll(`"${specifier}"`, JSON.stringify(url));
	const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
	const url = `data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`;
	return { url, code: compiled, module: await import(url) };
}

const gatewayModule = await loadTypeScript("../app/lib/workers-assets-gateway.ts");
const clientModule = await loadTypeScript("../app/lib/workers-assets-client.ts", { "./workers-assets-gateway": gatewayModule.url });
const { WorkersAssetsClient, validateWorkersAssetsConfig } = clientModule.module;
const { WORKERS_ASSETS_SCHEMA } = (await loadTypeScript("../app/lib/workers-assets-schema.ts")).module;
const database = new DatabaseSync(":memory:");
database.exec("PRAGMA foreign_keys = ON; CREATE TABLE storages (id INTEGER PRIMARY KEY); INSERT INTO storages VALUES (1), (2)");
for (const statement of WORKERS_ASSETS_SCHEMA) database.exec(statement);
const db = {
	prepare(sql) {
		let values = [];
		return {
			bind(...bound) { values = bound; return this; },
			async first() { return database.prepare(sql).get(...values) || null; },
			async all() { return { results: database.prepare(sql).all(...values) }; },
			async run() { const result = database.prepare(sql).run(...values); return { meta: { changes: Number(result.changes) } }; },
		};
	},
	async batch(statements) {
		database.exec("BEGIN");
		try { const results = []; for (const statement of statements) results.push(await statement.run()); database.exec("COMMIT"); return results; }
		catch (error) { database.exec("ROLLBACK"); throw error; }
	},
};

const filesByHash = new Map();
const sessions = new Map();
let activeManifest = {};
let activeTags = null;
let failPublish = false;
let rawMode = false;
let evictAssets = false;
let ignoreRange = false;
let readFailure = false;
let miniflare;
let holdUpload;
let notifyUpload;
const configuration = { storageId: 1, db, accountId: "a".repeat(32), apiToken: "test-cloudflare-token", workerName: "wlist-assets-test", endpoint: "https://wlist-assets-test.example.workers.dev" };
const client = new WorkersAssetsClient(configuration);
const originalFetch = globalThis.fetch;

async function assetResponse(request) {
	const entry = activeManifest[new URL(request.url).pathname];
	if (!entry) return new Response("Not found", { status: 404 });
	const content = filesByHash.get(entry.hash);
	if (!content) return new Response("Missing", { status: 404 });
	const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("Range") || "");
	if (!match || ignoreRange) return new Response(content);
	const start = Number(match[1]);
	const end = Math.min(Number(match[2]), content.length - 1);
	return new Response(content.subarray(start, end + 1), { status: 206, headers: { "Content-Range": `bytes ${start}-${end}/${content.length}`, "Content-Length": String(end - start + 1) } });
}

function json(result, status = 200) { return Response.json({ success: true, result }, { status }); }
globalThis.fetch = async (input, init) => {
	const request = new Request(input, { ...init, ...(init?.body instanceof ReadableStream ? { duplex: "half" } : {}) });
	const url = new URL(request.url);
	if (url.hostname.endsWith(".workers.dev")) {
		if (readFailure && url.pathname === "/read") return new Response("Not found", { status: 404 });
		return miniflare.dispatchFetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), body: await request.text() });
	}
	assert.equal(url.hostname, "api.cloudflare.com");
	if (url.pathname.endsWith("/workers/subdomain")) return json({ subdomain: "example" });
	if (url.pathname.endsWith("/settings")) {
		return activeTags ? json({ tags: activeTags }) : Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 });
	}
	if (url.pathname.endsWith("/assets-upload-session")) {
		const { manifest } = await request.json();
		const jwt = rawMode ? `header.${Buffer.from(JSON.stringify({ wrangler_single_asset_uploads: true })).toString("base64url")}.signature` : `session-${sessions.size}`;
		const hashes = [...new Set(Object.values(manifest).map((entry) => entry.hash))];
		const missing = hashes.filter((hash) => !filesByHash.has(hash) || evictAssets);
		const buckets = rawMode ? missing.map((hash) => [hash]) : Array.from({ length: Math.ceil(missing.length / 2) }, (_, index) => missing.slice(index * 2, index * 2 + 2));
		sessions.set(jwt, { manifest, missing: new Set(missing), buckets });
		return json({ jwt: missing.length ? jwt : `done:${jwt}`, buckets });
	}
	if (url.pathname.includes("/assets/upload")) {
		if (notifyUpload) { notifyUpload(); notifyUpload = undefined; await holdUpload; }
		const sessionId = request.headers.get("Authorization").slice(7);
		const session = sessions.get(sessionId);
		if (url.searchParams.get("base64") === "true") {
			const form = await request.formData();
			assert.ok(session.buckets.some((bucket) => bucket.length === [...form.keys()].length && bucket.every((hash) => form.has(hash))), "legacy uploads respect the API's suggested buckets");
			for (const [hash, blob] of form) { filesByHash.set(hash, Buffer.from(await blob.text(), "base64")); session.missing.delete(hash); }
		} else {
			const hash = url.pathname.split("/").pop();
			filesByHash.set(hash, Buffer.from(await request.arrayBuffer())); session.missing.delete(hash);
		}
		return json(session.missing.size ? {} : { jwt: `done:${sessionId}` }, session.missing.size ? 200 : 201);
	}
	if (request.method === "PUT" && url.pathname.endsWith("/scripts/wlist-assets-test")) {
		if (failPublish) return Response.json({ success: false, errors: [{ code: 10021, message: "TEST_SECRET_DO_NOT_LEAK" }] }, { status: 500 });
		const form = await request.formData();
		const metadata = JSON.parse(await form.get("metadata").text());
		assert.equal(metadata.assets.config.run_worker_first, true, "private assets must always pass through the Worker");
		activeManifest = sessions.get(metadata.assets.jwt.slice(5)).manifest;
		activeTags = metadata.tags;
		if (miniflare) await miniflare.dispose();
		miniflare = new Miniflare(convertV4MiniflareOptions({
			modules: true, script: await form.get("gateway.js").text(), compatibilityDate: "2026-10-13",
			bindings: Object.fromEntries(metadata.bindings.filter((binding) => binding.text).map((binding) => [binding.name, binding.text])),
			serviceBindings: { ASSETS: assetResponse },
		}));
		return json({ id: "version" });
	}
	if (url.pathname.endsWith("/subdomain")) return json({ enabled: true });
	throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
};

const stream = (text) => new Response(text).body;
async function contents(key, range) { return await (await client.getObject(key, range)).text(); }

async function testNativeClient() {
	const runtime = new Miniflare(convertV4MiniflareOptions({
		compatibilityDate: "2026-10-13", d1Databases: { DB: "native-client-test" },
		modules: [
			{ type: "ESModule", path: "entry.js", contents: `
				import { WorkersAssetsClient } from "./client.js";
				export default { async fetch(request, env) {
					const client = new WorkersAssetsClient({ storageId: 1, db: env.DB, accountId: "${configuration.accountId}", apiToken: "test-cloudflare-token", workerName: "wlist-assets-test", endpoint: "${configuration.endpoint}" });
					if (request.method === "PUT") {
						await client.putObject("large.bin", request.body);
						return Response.json(await client.fileManifest("large.bin"));
					}
					return client.getObject("large.bin", request.headers.get("Range") || undefined);
				}};
			` },
			{ type: "ESModule", path: "client.js", contents: clientModule.code.replace(JSON.stringify(gatewayModule.url), '"./gateway.js"') },
			{ type: "ESModule", path: "gateway.js", contents: gatewayModule.code },
		],
		outboundService: (request) => globalThis.fetch(request.url, { method: request.method, headers: Object.fromEntries(request.headers), ...(request.body ? { body: request.body, duplex: "half" } : {}) }),
	}));
	try {
		const nativeDb = await runtime.getD1Database("DB");
		await nativeDb.prepare("CREATE TABLE storages (id INTEGER PRIMARY KEY)").run();
		await nativeDb.prepare("INSERT INTO storages VALUES (1)").run();
		for (const statement of WORKERS_ASSETS_SCHEMA) await nativeDb.prepare(statement).run();
		const bytes = new Uint8Array(20 * 1024 * 1024).fill(7);
		const result = await runtime.dispatchFetch("https://native.test/large.bin", { method: "PUT", body: bytes });
		assert.equal(result.status, 200, await result.clone().text());
		const manifest = await result.json();
		assert.equal(manifest.size, bytes.byteLength);
		assert.equal(manifest.parts[0].sha256, createHash("sha256").update(bytes).digest("hex"));
		const downloaded = await runtime.dispatchFetch("https://native.test/large.bin");
		assert.equal(downloaded.status, 200);
		assert.deepEqual(new Uint8Array(await downloaded.arrayBuffer()), bytes, "the production client uploads and downloads a full 20 MiB binary part in the real Worker runtime");
		const ranged = await runtime.dispatchFetch("https://native.test/large.bin", { headers: { Range: "bytes=20971510-" } });
		assert.equal(ranged.status, 206);
		assert.equal((await ranged.arrayBuffer()).byteLength, 10);
	} finally {
		await runtime.dispose();
		await miniflare?.dispose();
		miniflare = undefined;
		activeTags = null;
		activeManifest = {};
		filesByHash.clear();
		sessions.clear();
	}
}

async function testExtractor() {
	const directory = await mkdtemp(join(tmpdir(), "wlist-extract-test-"));
	const output = join(directory, "output.bin");
	const emptyOutput = join(directory, "empty.bin");
	const requests = [];
	const fixturePath = "目录/有空格 #+%.bin";
	let corrupt = false;
	const server = createServer(async (request, response) => {
		try {
			if (request.headers.authorization !== "Bearer test-wlist-api-key") { response.writeHead(401).end(); return; }
			const url = new URL(request.url, "http://localhost");
			const key = url.pathname.split("/").slice(4).map(decodeURIComponent).join("/");
			assert.ok([fixturePath, "empty-multipart.txt"].includes(key), "the extractor encodes every path segment");
			if (url.searchParams.get("action") === "manifest") {
				response.setHeader("Content-Type", "application/json");
				response.end(JSON.stringify(await client.fileManifest(key)));
				return;
			}
			requests.push(request.headers.range);
			const result = await client.getObject(key, request.headers.range);
			response.writeHead(result.status, Object.fromEntries(result.headers));
			if (corrupt) { response.end("X".repeat(Number(result.headers.get("Content-Length")))); return; }
			if (result.body) Readable.fromWeb(result.body).on("error", () => response.destroy()).pipe(response);
			else response.end();
		} catch { response.writeHead(500).end(); }
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const endpoint = `http://127.0.0.1:${server.address().port}`;
	const run = (path, destination, ...flags) => new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [fileURLToPath(new URL("./extract-workers-assets.mjs", import.meta.url)), endpoint, "1", path, destination, ...flags], { env: { ...process.env, WLIST_API_KEY: "test-wlist-api-key" }, windowsHide: true });
		let stderr = "";
		child.stderr.on("data", (data) => { stderr += data; });
		child.stdout.resume();
		child.on("error", reject);
		child.on("exit", (code) => resolve({ code, stderr }));
	});
	try {
		await client.copyObject("copy.txt", fixturePath);
		assert.equal((await run(fixturePath, output)).code, 0);
		assert.equal(await readFile(output, "utf8"), "abcdefghij");
		assert.notEqual((await run(fixturePath, output)).code, 0, "existing output is never overwritten by default");
		assert.equal(await readFile(output, "utf8"), "abcdefghij");
		await writeFile(output, "abcde");
		requests.length = 0;
		assert.equal((await run(fixturePath, output, "--resume")).code, 0);
		assert.deepEqual(requests, ["bytes=4-7", "bytes=8-9"], "resume verifies complete chunks and restarts an incomplete chunk");
		assert.equal(await readFile(output, "utf8"), "abcdefghij");
		await writeFile(output, "xxxx");
		assert.notEqual((await run(fixturePath, output, "--resume")).code, 0);
		assert.equal(await readFile(output, "utf8"), "xxxx", "corrupt local data is not overwritten");
		await writeFile(output, "");
		corrupt = true;
		assert.notEqual((await run(fixturePath, output, "--resume")).code, 0, "remote chunks are checked before writing");
		assert.equal((await readFile(output)).length, 0);
		corrupt = false;
		assert.equal((await run("empty-multipart.txt", emptyOutput)).code, 0);
		assert.equal((await readFile(emptyOutput)).length, 0);
	} finally {
		await client.deleteObject(fixturePath);
		await new Promise((resolve) => server.close(resolve));
		for (const path of [output, emptyOutput]) await unlink(path).catch((error) => { if (error.code !== "ENOENT") throw error; });
		await rmdir(directory);
	}
}

try {
	await testNativeClient();
	assert.throws(() => validateWorkersAssetsConfig({ ...configuration, accessKeyId: configuration.accountId, secretAccessKey: configuration.apiToken, bucket: "main-website" }), /专用 Worker/);
	await client.putObject("old.txt", "original", "text/plain");
	assert.equal(await contents("old.txt"), "original");
	readFailure = true;
	await assert.rejects(() => client.getObject("old.txt"), /HTTP 404/, "upstream errors are raised before returning a successful download response");
	readFailure = false;
	assert.equal((await miniflare.dispatchFetch("https://example.test/.wlist-assets/private.bin")).status, 401);
	assert.equal((await miniflare.dispatchFetch("https://example.test/read", { method: "POST", body: "[]", headers: { Authorization: "Bearer incorrect" } })).status, 401);
	const uploadId = await client.initiateMultipartUpload("dir/new.txt", "text/plain", { size: 10, chunkSize: 4 });
	const first = await client.uploadPart("dir/new.txt", uploadId, 1, stream("abcd"));
	assert.equal(await client.headObject("dir/new.txt"), null);
	const second = await client.uploadPart("dir/new.txt", uploadId, 2, stream("efgh"));
	const third = await client.uploadPart("dir/new.txt", uploadId, 3, stream("ij"));
	assert.equal(await contents("old.txt"), "original", "publishing every new part preserves older files");
	const manifestBeforeRetry = JSON.stringify(activeManifest);
	assert.equal(await client.uploadPart("dir/new.txt", uploadId, 1, stream("abcd")), first);
	assert.equal(JSON.stringify(activeManifest), manifestBeforeRetry);
	await assert.rejects(() => client.completeMultipartUpload("dir/new.txt", uploadId, [{ partNumber: 1, etag: "wrong" }]), /校验/);
	await client.completeMultipartUpload("dir/new.txt", uploadId, [{ partNumber: 3, etag: third }, { partNumber: 1, etag: first }, { partNumber: 2, etag: second }]);
	assert.equal(await contents("dir/new.txt"), "abcdefghij");
	assert.equal(await contents("dir/new.txt", "bytes=2-8"), "cdefghi");
	assert.equal(await contents("dir/new.txt", "bytes=-3"), "hij");
	ignoreRange = true;
	assert.equal(await contents("dir/new.txt", "bytes=2-8"), "cdefghi", "Range works even when the assets binding returns a complete asset");
	assert.equal(await contents("dir/new.txt", "bytes=-3"), "hij");
	ignoreRange = false;
	assert.equal((await client.getObject("dir/new.txt", "bytes=20-")).status, 416);
	assert.equal((await client.getObject("dir/new.txt", "bytes=-0")).status, 416);
	assert.equal((await client.getObject("missing.txt")).status, 404);
	assert.equal((await client.fileManifest("dir/new.txt")).parts[0].sha256, createHash("sha256").update("abcd").digest("hex"));
	assert.equal((await client.listObjects()).objects.some((entry) => entry.key === "dir/" && entry.isDirectory), true);
	const firstPage = await client.listObjects("", "", 1);
	assert.ok(firstPage.nextContinuationToken);
	assert.equal((await client.listObjects("", "", 1, firstPage.nextContinuationToken)).objects.length, 1);
	await client.copyObject("dir/new.txt", "copy.txt");
	await client.deleteObject("dir/new.txt");
	assert.equal(await contents("copy.txt"), "abcdefghij", "deleting an original preserves shared parts used by copies");
	const replacementId = await client.initiateMultipartUpload("old.txt", "text/plain", { size: 3, chunkSize: 3 });
	failPublish = true;
	await assert.rejects(() => client.uploadPart("old.txt", replacementId, 1, stream("new")), (error) => !error.message.includes("TEST_SECRET_DO_NOT_LEAK"));
	assert.equal(await contents("old.txt"), "original", "failed replacement preserves the old file");
	failPublish = false;
	rawMode = true;
	const replacementHash = await client.uploadPart("old.txt", replacementId, 1, stream("new"));
	await client.completeMultipartUpload("old.txt", replacementId, [{ partNumber: 1, etag: replacementHash }]);
	assert.equal(await contents("old.txt"), "new");
	assert.equal(Object.keys(activeManifest).some((path) => path.includes(createHash("sha256").update("original").digest("hex"))), false, "overwriting cleans unused assets from the current version");
	await client.putObject("empty.txt", "", "text/plain");
	assert.equal(await contents("empty.txt"), "");
	assert.equal((await client.headObject("empty.txt")).contentLength, 0);
	assert.deepEqual((await client.fileManifest("empty.txt")).parts, []);
	assert.equal((await client.getObject("empty.txt", "bytes=0-")).status, 416);
	const emptyId = await client.initiateMultipartUpload("empty-multipart.txt", "text/plain", { size: 0 });
	await client.completeMultipartUpload("empty-multipart.txt", emptyId, []);
	await client.putObject("old.txt", "", "text/plain");
	assert.equal(await contents("old.txt"), "");
	await client.copyObject("copy.txt", "empty.txt");
	assert.equal(await contents("empty.txt"), "abcdefghij");
	await testExtractor();
	const editedId = await client.initiateMultipartUpload("edited.txt", "text/plain", { size: 4, chunkSize: 4 });
	await client.uploadPart("edited.txt", editedId, 1, stream("xxxx"));
	const editedHash = await client.uploadPart("edited.txt", editedId, 1, stream("yyyy"));
	await client.completeMultipartUpload("edited.txt", editedId, [{ partNumber: 1, etag: editedHash }]);
	assert.equal(await contents("edited.txt"), "yyyy");
	assert.equal(Object.keys(activeManifest).some((path) => path.includes(createHash("sha256").update("xxxx").digest("hex"))), false);
	await client.putObject("cleanup.txt", "garbage", "text/plain");
	failPublish = true;
	await client.deleteObject("cleanup.txt");
	assert.equal(await client.headObject("cleanup.txt"), null, "cleanup failure does not restore a logically deleted file");
	failPublish = false;
	rawMode = false;
	evictAssets = true;
	await client.putObject("rebase.txt", "rebase", "text/plain");
	assert.equal(await contents("copy.txt"), "abcdefghij", "assets requested again by Cloudflare can be reuploaded from the deployed version");
	evictAssets = false;
	assert.equal(Object.keys(activeManifest).some((path) => path.includes(createHash("sha256").update("garbage").digest("hex"))), false, "the next successful publish removes pending cleanup assets");
	rawMode = false;
	let releaseUpload;
	holdUpload = new Promise((resolve) => { releaseUpload = resolve; });
	const uploading = new Promise((resolve) => { notifyUpload = resolve; });
	const racingId = await client.initiateMultipartUpload("race.txt", "text/plain", { size: 4, chunkSize: 4 });
	const pending = client.uploadPart("race.txt", racingId, 1, stream("race"));
	await uploading;
	await assert.rejects(() => client.deleteObject("copy.txt"), /正在发布/);
	releaseUpload();
	await pending;
	await client.abortMultipartUpload("race.txt", racingId);
	assert.equal(await client.headObject("race.txt"), null);
	const previousTags = activeTags;
	activeTags = ["some-other-application"];
	await assert.rejects(() => client.putObject("collision.txt", "fail", "text/plain"), /不属于/);
	activeTags = previousTags;
	const limited = new WorkersAssetsClient({ ...configuration, assetLimit: 20000 });
	await assert.rejects(() => limited.initiateMultipartUpload("oversized", "text/plain", { size: 100, chunkSize: 21 * 1024 * 1024 }), /20 MiB/);
	await assert.rejects(() => client.uploadPart("race.txt", "not-a-session", 1, stream("test")), /会话不存在/);
	await assert.rejects(() => client.uploadPart("race.txt", racingId, 0, stream("test")), /会话不存在/);
	const canceled = await client.getObject("copy.txt");
	const canceledReader = canceled.body.getReader();
	await canceledReader.read();
	await canceledReader.cancel("test cancellation");
	assert.equal(await contents("copy.txt"), "abcdefghij");
	await client.deleteObjects(["old.txt", "copy.txt", "rebase.txt", "empty.txt", "empty-multipart.txt", "edited.txt"]);
	assert.equal(Object.keys(activeManifest).length, 0);
	assert.equal((await client.listObjects()).objects.length, 0);
	console.log("Passed: SQLite metadata, real Worker gateway, multipart assembly, Range with and without asset support, private assets, manifest retention, deduplication, shared copies, failed overwrite, empty files, raw and grouped base64 uploads, reupload, concurrent publish lock, cancellation, Worker collision protection, deferred cleanup, and HTTP extractor with Unicode paths, SHA-256, no-overwrite and resume.");
} finally {
	globalThis.fetch = originalFetch;
	await miniflare?.dispose();
	database.close();
}
