const API = "https://platform-api2.max.ru";
const WEBHOOK_URL = "https://kaluga-ad-stats.ozonklg.workers.dev/webhook";
const SITE_ORIGIN = "https://daddekret.github.io";
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;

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

async function readJson(response) {
  const text = await response.text();
  try { return text ? JSON.parse(text) : {}; }
  catch { return { raw: text.slice(0, 500) }; }
}

async function maxRequest(env, path, options = {}) {
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", env.MAX_BOT_TOKEN);
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  return fetch(`${API}${path}`, { ...options, headers });
}

async function getChatIds(env) {
  const page = await env.CHAT_IDS.list({ prefix: "chat:", limit: 100 });
  return page.keys.map((key) => key.name.slice("chat:".length));
}

async function ensureSubscription(env) {
  const currentResponse = await maxRequest(env, "/subscriptions");
  const current = await readJson(currentResponse);
  if (!currentResponse.ok || current.success === false) {
    throw new Error(`MAX GET /subscriptions failed (${currentResponse.status}): ${current.message || current.code || "unknown error"}`);
  }

  const subscriptions = Array.isArray(current) ? current : (current.subscriptions || []);
  const sameEndpoint = subscriptions.some((item) => item.url === WEBHOOK_URL);
  if (sameEndpoint) {
    await env.CHAT_IDS.put("system:subscription", JSON.stringify({ status: "active", url: WEBHOOK_URL, checked_at: new Date().toISOString() }));
    return "active";
  }

  // Do not silently replace a webhook that may belong to another integration.
  if (subscriptions.length > 0) {
    await env.CHAT_IDS.put("system:subscription", JSON.stringify({ status: "other_endpoint_exists", checked_at: new Date().toISOString() }));
    return "other_endpoint_exists";
  }

  const createResponse = await maxRequest(env, "/subscriptions", {
    method: "POST",
    body: JSON.stringify({
      url: WEBHOOK_URL,
      update_types: ["bot_added", "bot_removed"],
      secret: env.MAX_WEBHOOK_SECRET
    })
  });
  const created = await readJson(createResponse);
  if (!createResponse.ok || created.success === false) {
    throw new Error(`MAX POST /subscriptions failed (${createResponse.status}): ${created.message || created.code || "unknown error"}`);
  }
  await env.CHAT_IDS.put("system:subscription", JSON.stringify({ status: "active", url: WEBHOOK_URL, checked_at: new Date().toISOString() }));
  return "active";
}

async function refreshCounts(env) {
  const ids = await getChatIds(env);
  const results = await Promise.all(ids.map(async (id) => {
    const response = await maxRequest(env, `/chats/${encodeURIComponent(id)}`);
    const data = await readJson(response);
    if (!response.ok || data.success === false) {
      return { chat_id: id, error: data.message || data.code || `HTTP ${response.status}` };
    }

    const record = {
      chat_id: id,
      title: data.title || "",
      type: data.type || (data.is_channel ? "channel" : "chat"),
      participants_count: Number.isFinite(Number(data.participants_count)) ? Number(data.participants_count) : null,
      updated_at: new Date().toISOString()
    };
    await env.CHAT_IDS.put(`stat:${id}`, JSON.stringify(record));
    return record;
  }));

  const publicStats = results.filter((item) => item.participants_count !== null);
  await env.CHAT_IDS.put("public:stats", JSON.stringify({ updated_at: new Date().toISOString(), items: publicStats }));
  await env.CHAT_IDS.put("system:last_refresh", new Date().toISOString());
  return { items: results.length, successes: publicStats.length };
}

async function runScheduled(env) {
  const status = { checked_at: new Date().toISOString() };
  try {
    status.subscription = await ensureSubscription(env);
  } catch (error) {
    status.subscription = "error";
    status.error = String(error.message || error).slice(0, 500);
  }

  const lastRefresh = await env.CHAT_IDS.get("system:last_refresh");
  const due = !lastRefresh || (Date.now() - Date.parse(lastRefresh) >= REFRESH_INTERVAL_MS);
  if (due) {
    try {
      status.refresh = await refreshCounts(env);
    } catch (error) {
      status.refresh_error = String(error.message || error).slice(0, 500);
    }
  }
  await env.CHAT_IDS.put("system:last_run", JSON.stringify(status));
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
      if ((type === "bot_added" || type === "bot_removed") && id !== undefined && /^-?\d+$/.test(String(id))) {
        const key = `chat:${String(id)}`;
        if (type === "bot_added") {
          await env.CHAT_IDS.put(key, JSON.stringify({ chat_id: String(id), is_channel: Boolean(update.is_channel), added_at: new Date().toISOString() }));
        } else {
          await env.CHAT_IDS.delete(key);
          await env.CHAT_IDS.delete(`stat:${String(id)}`);
        }
      }
      return responseJson({ ok: true });
    }

    return responseJson({ ok: false, error: "not_found" }, 404);
  },

  async scheduled(_controller, env) {
    await runScheduled(env);
  }
};
