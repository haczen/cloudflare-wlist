import apiMarkdown from "../../docs/api.md?raw";
import workersAssetsMarkdown from "../../docs/workers-assets.md?raw";

export type DocName = "api.md" | "workers-assets.md";

const DOCS: Record<DocName, string> = {
	"api.md": apiMarkdown,
	"workers-assets.md": workersAssetsMarkdown,
};

/** 取内置文档的原始 Markdown 文本（用于弹窗渲染 / 一键复制）。 */
export function getMarkdownDoc(name: DocName): string {
	return DOCS[name];
}

export function isDocName(name: string): name is DocName {
	return name in DOCS;
}

/**
 * 以 UTF-8 文本/markdown 返回内置文档。
 * 不能作为 public/ 静态文件直接托管：Workers Static Assets 返回的
 * `text/markdown` 不带 charset，中文 Windows 浏览器会按 GBK 解码成乱码。
 */
export function markdownDocResponse(name: string): Response {
	if (!isDocName(name)) {
		return new Response("Not Found", { status: 404 });
	}
	const body = DOCS[name];
	return new Response(body, {
		headers: {
			"Content-Type": "text/markdown; charset=utf-8",
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "no-cache",
		},
	});
}
