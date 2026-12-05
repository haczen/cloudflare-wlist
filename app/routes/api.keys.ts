import type { Route } from "./+types/api.keys";
import { requireAuth } from "~/lib/auth";
import { createApiKey, listApiKeys, revokeApiKey } from "~/lib/api-keys";
import { initDatabase } from "~/lib/storage";
import { getRequestMeta, logAudit } from "~/lib/audit";

export async function loader({ request, context }: Route.LoaderArgs) {
	const db = context.cloudflare.env.DB;
	await initDatabase(db);
	const { user } = await requireAuth(request, db);
	if (!user) {
		return Response.json({ error: "请先登录" }, { status: 401 });
	}
	return Response.json({ apiKeys: await listApiKeys(db, user.id) });
}

export async function action({ request, context }: Route.ActionArgs) {
	const db = context.cloudflare.env.DB;
	await initDatabase(db);
	const { user } = await requireAuth(request, db);
	if (!user) {
		return Response.json({ error: "请先登录" }, { status: 401 });
	}

	if (request.method === "POST") {
		const body = (await request.json().catch(() => ({}))) as {
			name?: unknown;
			expiresAt?: unknown;
		};
		const name = typeof body.name === "string" ? body.name.trim() : "";
		if (!name || name.length > 64) {
			return Response.json({ error: "名称必填且不能超过 64 个字符" }, { status: 400 });
		}

		const count = await db
			.prepare("SELECT COUNT(*) AS count FROM api_keys WHERE user_id = ?")
			.bind(user.id)
			.first<{ count: number }>();
		if ((count?.count ?? 0) >= 20) {
			return Response.json({ error: "每个账号最多创建 20 个 API 密钥" }, { status: 400 });
		}

		let expiresAt: string | null = null;
		if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== "") {
			if (typeof body.expiresAt !== "string") {
				return Response.json({ error: "过期时间不合法" }, { status: 400 });
			}
			const parsedDate = new Date(body.expiresAt);
			if (!Number.isFinite(parsedDate.getTime()) || parsedDate.getTime() <= Date.now()) {
				return Response.json({ error: "过期时间必须是有效的未来时间" }, { status: 400 });
			}
			expiresAt = parsedDate.toISOString();
		}

		try {
			const result = await createApiKey(db, user.id, name, expiresAt);
			const meta = getRequestMeta(request);
			await logAudit(db, {
				action: "auth.api_key_create",
				userType: user.role,
				ip: meta.ip,
				userAgent: meta.userAgent,
				detail: { keyId: result.apiKey.id, name },
			}).catch((error) => console.error("Failed to audit API key creation", error));
			return Response.json(result, { headers: { "Cache-Control": "no-store" } });
		} catch (error) {
			console.error("Failed to create API key", error);
			return Response.json({ error: "创建 API 密钥失败" }, { status: 500 });
		}
	}

	if (request.method === "DELETE") {
		const id = new URL(request.url).searchParams.get("id");
		if (!id) return Response.json({ error: "缺少密钥 ID" }, { status: 400 });
		const deleted = await revokeApiKey(db, user.id, id);
		if (!deleted) return Response.json({ error: "密钥不存在" }, { status: 404 });
		const meta = getRequestMeta(request);
		await logAudit(db, {
			action: "auth.api_key_revoke",
			userType: user.role,
			ip: meta.ip,
			userAgent: meta.userAgent,
			detail: { keyId: id },
		}).catch((error) => console.error("Failed to audit API key revocation", error));
		return Response.json({ success: true });
	}

	return Response.json({ error: "Method not allowed" }, { status: 405 });
}
