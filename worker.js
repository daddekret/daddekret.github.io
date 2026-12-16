const WEBHOOK_URL = "https://kaluga-ad-stats.ozonklg.workers.dev/webhook";
const SITE_ORIGIN = "https://daddekret.github.io";

function responseJson(data, status = 200, cors = false) {
  const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  if (cors) {
    headers["access-control-allow-origin"] = SITE_ORIGIN;
    headers["access-control-allow-methods"] = "GET, OPTIONS";
    headers["access-control-allow-headers"] = "Content-Type";
    headers["vary"] = "Origin";
  }
  return new Response(JSON.stringify(data), { status, headers });
}

async function getChatIds(env) {
  const page = await env.CHAT_IDS.list({ prefix: "chat:", limit: 100 });
  return page.keys.map((key) => key.name.slice("chat:".length));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, "") || "/";

    if (request.method === "OPTIONS" && path === "/stats") {
      return new Response(null, { status: 204, headers: {
        "access-control-allow-origin": SITE_ORIGIN,
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "Content-Type",
        "access-control-max-age": "86400",
        "vary": "Origin"
      }});
    }

    if (request.method === "GET" && (path === "/" || path === "/health")) {
      return responseJson({ ok: true, service: "kaluga-ad-stats", note: "MAX audience counter service" });
    }

    if (request.method === "GET" && path === "/status") {
      const [subscription, lastRun, ids] = await Promise.all([
        env.CHAT_IDS.get("system:subscription", "json"),
        env.CHAT_IDS.get("system:last_run", "json"),
        getChatIds(env)
      ]);
      return responseJson({ ok: true, subscription: subscription || { status: "not_checked" }, last_run: lastRun || null, registered_chat_count: ids.length });
    }

    if (request.method === "GET" && path === "/stats") {
      const data = await env.CHAT_IDS.get("public:stats", "json");
      return responseJson(data || { updated_at: null, items: [] }, 200, true);
    }

    if (request.method === "POST" && path === "/webhook") {
      const receivedSecret = request.headers.get("X-Max-Bot-Api-Secret") || "";
      if (!env.MAX_WEBHOOK_SECRET || receivedSecret !== env.MAX_WEBHOOK_SECRET) {
        return responseJson({ ok: false, error: "unauthorized" }, 401);
      }

      let update;
      try { update = await request.json(); }
      catch { return responseJson({ ok: false, error: "invalid_json" }, 400); }

      const type = update.update_type;
      const id = update.chat_id;
      if ((type === "bot_added" || type === "bot_admin_permissions_changed") && id !== undefined && /^-?\d+$/.test(String(id))) {
        const key = `chat:${String(id)}`;
        await env.CHAT_IDS.put(key, JSON.stringify({ chat_id: String(id), is_channel: Boolean(update.is_channel), added_at: new Date().toISOString() }));
      } else if (type === "bot_removed" && id !== undefined && /^-?\d+$/.test(String(id))) {
        await env.CHAT_IDS.delete(`chat:${String(id)}`);
        await env.CHAT_IDS.delete(`stat:${String(id)}`);
      }
      return responseJson({ ok: true });
    }

    return responseJson({ ok: false, error: "not_found" }, 404);
  }
};
