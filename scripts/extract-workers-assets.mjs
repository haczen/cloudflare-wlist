import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { resolve } from "node:path";

const argumentsList = process.argv.slice(2);
const resume = argumentsList.includes("--resume");
const positional = argumentsList.filter((argument) => argument !== "--resume");
if (positional.length !== 4 || argumentsList.includes("--help")) {
	console.log("用法：node scripts/extract-workers-assets.mjs <网站地址> <存储ID> <文件路径> <输出文件> [--resume]");
	console.log("私有文件先设置环境变量 WLIST_API_KEY；密钥无需写进命令或脚本。");
	process.exit(positional.includes("--help") ? 0 : 1);
}

const [baseUrl, storageId, filePath, output] = positional;
if (!/^\d+$/.test(storageId)) throw new Error("存储 ID 必须是整数");
const fileUrl = new URL(`/api/files/${storageId}/${filePath.split("/").map(encodeURIComponent).join("/")}`, baseUrl);
const headers = process.env.WLIST_API_KEY ? { Authorization: `Bearer ${process.env.WLIST_API_KEY}` } : {};
if (fileUrl.protocol !== "https:" && !(fileUrl.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(fileUrl.hostname))) throw new Error("远程网站请使用 HTTPS");

async function request(url, extraHeaders = {}) {
	const response = await fetch(url, { headers: { ...headers, ...extraHeaders }, redirect: "error", signal: AbortSignal.timeout(180000) });
	if (!response.ok) { await response.body?.cancel(); throw new Error(`请求失败：HTTP ${response.status}`); }
	return response;
}

const manifestUrl = new URL(fileUrl);
manifestUrl.searchParams.set("action", "manifest");
const manifest = await (await request(manifestUrl)).json();
if (!Number.isSafeInteger(manifest.size) || manifest.size < 0 || !Number.isSafeInteger(manifest.chunkSize) || manifest.chunkSize <= 0 || manifest.chunkSize > 20 * 1024 * 1024 || !Array.isArray(manifest.parts)) throw new Error("文件清单无效");
if (manifest.parts.length !== Math.ceil(manifest.size / manifest.chunkSize) || manifest.parts.some((part, index) => part.partNumber !== index + 1 || !/^[a-f0-9]{64}$/.test(part.sha256) || part.size !== Math.min(manifest.chunkSize, manifest.size - index * manifest.chunkSize))) throw new Error("分片清单不完整");
let destination;
if (resume) {
	try { destination = await open(resolve(output), "r+"); }
	catch (error) { if (error.code !== "ENOENT") throw error; destination = await open(resolve(output), "wx+"); }
} else { destination = await open(resolve(output), "wx+"); }
try {
	let completed = 0;
	let offset = 0;
	const existingSize = (await destination.stat()).size;
	if (existingSize > manifest.size) throw new Error("输出文件比源文件更大，请选择其他输出路径");
	for (const part of manifest.parts) {
		if (offset + part.size > existingSize) break;
		const bytes = Buffer.alloc(part.size);
		const result = await destination.read(bytes, 0, part.size, offset);
		if (result.bytesRead !== part.size || createHash("sha256").update(bytes).digest("hex") !== part.sha256) throw new Error(`本地分片 ${part.partNumber} 校验失败，未覆盖现有文件，请选择新的输出路径`);
		offset += part.size;
		completed++;
	}
	if (offset !== existingSize) await destination.truncate(offset);
	const downloadUrl = new URL(fileUrl);
	downloadUrl.searchParams.set("action", "download");
	for (const part of manifest.parts.slice(completed)) {
		const end = offset + part.size - 1;
		const response = await request(downloadUrl, { Range: `bytes=${offset}-${end}` });
		if (response.status !== 206 || response.headers.get("Content-Range") !== `bytes ${offset}-${end}/${manifest.size}` || !response.body) { await response.body?.cancel(); throw new Error("服务端未正确返回 Range，已停止以避免写入错误内容"); }
		const reader = response.body.getReader();
		const blocks = [];
		let length = 0;
		try {
			for (;;) {
				const result = await reader.read();
				if (result.done) break;
				length += result.value.byteLength;
				if (length > part.size) throw new Error("服务端返回超出分片长度的数据");
				blocks.push(result.value);
			}
		} catch (error) { await reader.cancel().catch(() => {}); throw error; }
		finally { reader.releaseLock(); }
		const bytes = Buffer.concat(blocks);
		if (bytes.length !== part.size || createHash("sha256").update(bytes).digest("hex") !== part.sha256) throw new Error(`分片 ${part.partNumber} 校验失败；修复网络后可使用 --resume 重试`);
		let written = 0;
		while (written < bytes.length) {
			const result = await destination.write(bytes, written, bytes.length - written, offset + written);
			if (!result.bytesWritten) throw new Error("输出文件无法继续写入");
			written += result.bytesWritten;
		}
		offset += part.size;
		console.log(`已还原 ${part.partNumber}/${manifest.parts.length} 片（${offset}/${manifest.size} 字节）`);
	}
	await destination.sync();
	console.log(`文件还原完成：${resolve(output)}`);
} finally { await destination.close(); }
