import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const packageInfo = JSON.parse(await readFile("package.json", "utf8"));
const tag = process.env.GITHUB_REF_TYPE === "tag" ? process.env.GITHUB_REF_NAME : `v${packageInfo.version}`;
if (!/^v\d+\.\d+\.\d+$/.test(tag || "") || tag !== `v${packageInfo.version}`) throw new Error("Release tag must match the stable package.json version");
const repository = process.env.GITHUB_REPOSITORY || "haczen/cloudflare-wlist";
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error("Invalid release repository");
const changelog = await readFile("CHANGELOG.md", "utf8");
const heading = `## [${packageInfo.version}] - `;
const sections = changelog.split(/(?=^## \[)/m);
const section = sections.find((entry) => entry.startsWith(heading));
if (!section) throw new Error("Current release notes are missing from CHANGELOG.md");
const notes = section.split("\n").slice(1).join("\n").trim().replace(/\]\((public\/[^)]+)\)/g, `](https://github.com/${repository}/blob/${tag}/$1)`);
const directory = resolve(".release");
await mkdir(directory, { recursive: true });
const assets = [
	["public/api.md", "api.md"],
	["public/workers-assets.md", "workers-assets.md"],
	["scripts/extract-workers-assets.mjs", "extract-workers-assets.mjs"],
];
const checksums = [];
for (const [source, name] of assets) {
	const bytes = await readFile(source);
	await writeFile(resolve(directory, name), bytes);
	checksums.push(`${createHash("sha256").update(bytes).digest("hex")}  ${name}`);
}
await writeFile(resolve(directory, "SHA256SUMS.txt"), checksums.join("\n") + "\n");
await writeFile(resolve(directory, "RELEASE_NOTES.md"), `# WList ${tag}\n\n${notes}\n\n### 下载与校验\n\n附件包含 API 文档、Workers 静态资源盘文档和 Node.js 22 提取脚本；使用 SHA256SUMS.txt 验证下载文件。源码可从本 Release 的 Source code 下载。\n\n[部署与使用](https://github.com/${repository}/blob/${tag}/README.md) · [安全说明](https://github.com/${repository}/blob/${tag}/SECURITY.md) · [完整更新记录](https://github.com/${repository}/blob/${tag}/CHANGELOG.md)\n`);
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `tag=${tag}\n`);
console.log(`Prepared ${tag}: ${assets.length} public files, SHA-256 checksums and curated release notes.`);
