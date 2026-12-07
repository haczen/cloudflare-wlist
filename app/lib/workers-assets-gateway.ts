export const WORKERS_ASSETS_GATEWAY = String.raw`
export default {
  async fetch(request, env) {
    const encoder = new TextEncoder();
    const provided = request.headers.get("Authorization") || "";
    const [actual, expected] = await Promise.all([
      crypto.subtle.digest("SHA-256", encoder.encode(provided)),
      crypto.subtle.digest("SHA-256", encoder.encode("Bearer " + env.READ_KEY))
    ]);
    const actualBytes = new Uint8Array(actual);
    const expectedBytes = new Uint8Array(expected);
    let difference = 0;
    for (let index = 0; index < actualBytes.length; index++) difference |= actualBytes[index] ^ expectedBytes[index];
    if (difference !== 0) return new Response("Unauthorized", { status: 401 });
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ owner: env.OWNER_TAG });
    }
    if (url.pathname !== "/read" || request.method !== "POST") return new Response("Not found", { status: 404 });
    const parts = await request.json().catch(() => null);
    if (!Array.isArray(parts) || parts.length === 0 || parts.length > 32 || parts.some(part =>
      !part || typeof part.path !== "string" || !/^\/\.wlist-assets\/[a-f0-9]{64}\.bin$/.test(part.path) ||
      !Number.isSafeInteger(part.start) || !Number.isSafeInteger(part.end) ||
      part.start < 0 || part.end < part.start || part.end >= 20 * 1024 * 1024
    )) return new Response("Invalid parts", { status: 400 });
    let partIndex = 0;
    let reader = null;
    let remaining = 0;
    let skip = 0;
    let canceled = false;
    const stream = new ReadableStream({
      async pull(controller) {
        try {
          while (!canceled) {
            if (!reader) {
              if (partIndex >= parts.length) { controller.close(); return; }
              const part = parts[partIndex++];
              const response = await env.ASSETS.fetch(new Request("https://assets.local" + part.path, {
                headers: { Range: "bytes=" + part.start + "-" + part.end }
              }));
              if (canceled) { await response.body?.cancel(); return; }
              const expectedRange = "bytes " + part.start + "-" + part.end + "/";
              if (!response.body || (response.status !== 200 && response.status !== 206) || (response.status === 206 && !(response.headers.get("Content-Range") || "").startsWith(expectedRange))) {
                await response.body?.cancel();
                throw new Error("Asset unavailable or invalid Range: " + response.status);
              }
              remaining = part.end - part.start + 1;
              skip = response.status === 200 ? part.start : 0;
              reader = response.body.getReader();
            }
            const result = await reader.read();
            if (canceled) return;
            if (result.done) {
              reader.releaseLock(); reader = null;
              if (remaining !== 0) throw new Error("Truncated asset");
              continue;
            }
            const skipped = Math.min(skip, result.value.byteLength);
            skip -= skipped;
            const bytes = result.value.subarray(skipped, skipped + remaining);
            if (!bytes.byteLength) continue;
            remaining -= bytes.byteLength;
            if (remaining === 0) {
              await reader.cancel(); reader.releaseLock(); reader = null;
            }
            controller.enqueue(bytes);
            return;
          }
        } catch (error) {
          await reader?.cancel().catch(() => {});
          if (!canceled) controller.error(error);
        }
      },
      async cancel(reason) { canceled = true; await reader?.cancel(reason); }
    });
    return new Response(stream, { headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(parts.reduce((sum, part) => sum + part.end - part.start + 1, 0)),
      "Cache-Control": "private, no-store"
    }});
  }
};
`;
