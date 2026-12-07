import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";

const files = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const findings = [];
const patterns = [
	["provider-token", /\b(?:gh[pousr]_[A-Za-z0-9]{25,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{25,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,})\b/],
	["wlist-api-key", /\bwlist_[a-f0-9]{64}\b/],
	["telegram-token", /\b\d{7,12}:[A-Za-z0-9_-]{30,}\b/],
	["private-key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
];
const credential = /\b(?:ADMIN_PASS(?:WORD)?|WEBDAV_PASSWORD|API_KEY|apiToken|secretAccessKey|accessToken|botToken)["']?\s*[:=]\s*(["'])([^"'\r\n]+)\1/gi;
const placeholder = /^(?:changeme|your[_ -]|test[_ -]|mock[_ -]|example|placeholder|\$\{|<)/i;
const forbidden = /^(?:\.e2e-|\.wrangler\/|\.release\/|node_modules\/|build\/|backups\/|secrets\/)|(?:^|\/)(?:wrangler\.jsonc|\.git-credentials|\.netrc|\.npmrc)$|\.(?:pem|key|p12|pfx|db|sqlite3?|har|log)$/i;

for (const file of files) {
	if (forbidden.test(file) || (/(?:^|\/)(?:\.env(?:\..*)?|\.dev\.vars(?:\..*)?)$/.test(file) && !file.endsWith(".example"))) {
		findings.push({ file, rule: "private-or-generated-file" });
		continue;
	}
	if (!/\.(?:[cm]?js|tsx?|jsonc?|ya?ml|md|sql|txt)$/.test(file)) continue;
	const text = await readFile(file, "utf8").catch((error) => {
		if (error.code === "ENOENT") return "";
		throw error;
	});
	if (text.includes("\0")) continue;
	const lines = text.split("\n");
	for (const [index, line] of lines.entries()) {
		for (const [rule, pattern] of patterns) {
			if (pattern.test(line)) findings.push({ file, line: index + 1, rule });
		}
		credential.lastIndex = 0;
		for (const match of line.matchAll(credential)) {
			if (match[2].length >= 8 && !placeholder.test(match[2])) findings.push({ file, line: index + 1, rule: "hardcoded-credential" });
		}
	}
}

if (findings.length) {
	for (const finding of findings) console.error(`${finding.file}${finding.line ? `:${finding.line}` : ""}: ${finding.rule}`);
	console.error("Repository check failed. Remove private files and rotate exposed credentials before publishing.");
	process.exitCode = 1;
} else {
	console.log(`Repository check passed (${files.length} tracked paths; no credential values are printed).`);
}
