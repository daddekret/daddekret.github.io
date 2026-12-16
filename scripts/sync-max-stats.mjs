import { readFile } from 'node:fs/promises';

const MAX_API = 'https://platform-api2.max.ru';
const WORKER_WEBHOOK = 'https://kaluga-ad-stats.ozonklg.workers.dev/webhook';
const API_TOKEN = process.env.MAX_BOT_TOKEN;
const WEBHOOK_SECRET = process.env.MAX_WEBHOOK_SECRET;
const CF_TOKEN = process.env.CLOUDFLARE_KV_API_TOKEN;
const CF_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const FORCE_WEBHOOK = process.env.FORCE_WEBHOOK === 'true';

function required(name, value) {
  if (!value) throw new Error(`Missing required GitHub Actions secret/environment variable: ${name}`);
  if (/\s/.test(value)) throw new Error(`${name} contains whitespace; value was not printed.`);
}

required('MAX_BOT_TOKEN', API_TOKEN);
required('MAX_WEBHOOK_SECRET', WEBHOOK_SECRET);
required('CLOUDFLARE_KV_API_TOKEN', CF_TOKEN);
required('CLOUDFLARE_ACCOUNT_ID', CF_ACCOUNT_ID);

const configText = await readFile('wrangler.jsonc', 'utf8');
const config = JSON.parse(configText);
const namespaceId = config.kv_namespaces?.find((item) => item.binding === 'CHAT_IDS')?.id;
if (!namespaceId) throw new Error('CHAT_IDS KV namespace is missing from wrangler.jsonc');

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';
const cfBasePath = `/accounts/${CF_ACCOUNT_ID}/storage/kv/namespaces/${namespaceId}`;
const cfBaseUrl = `${CF_API_BASE}${cfBasePath}`;

async function parseJson(response) {
  const text = await response.text();
  try { return text ? JSON.parse(text) : {}; }
  catch { throw new Error(`Expected JSON response (HTTP ${response.status}).`); }
}

async function maxRequest(path, options = {}) {
  const response = await fetch(`${MAX_API}${path}`, {
    ...options,
    headers: {
      Authorization: API_TOKEN,
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(options.headers || {})
    }
  });
  const data = await parseJson(response);
  if (!response.ok || data.success === false) {
    const code = data.code || data.message || 'API request failed';
    throw new Error(`MAX ${options.method || 'GET'} ${path} failed (HTTP ${response.status}): ${String(code).slice(0, 180)}`);
  }
  return data;
}

async function cfRequest(path, options = {}) {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${CF_TOKEN}`,
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(options.headers || {})
    }
  });
  const data = await parseJson(response);
  if (!response.ok || data.success === false) {
    const detail = data.errors?.[0]?.message || data.messages?.[0]?.message || 'Cloudflare API request failed';
    throw new Error(`Cloudflare KV request failed (HTTP ${response.status}): ${String(detail).slice(0, 180)}`);
  }
  return data;
}

async function putKv(key, value) {
  await cfRequest(`${cfBasePath}/values/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: JSON.stringify(value)
  });
}

async function listChatIds() {
  const keys = [];
  let cursor = '';
  do {
    const query = new URLSearchParams({ prefix: 'chat:', limit: '1000' });
    if (cursor) query.set('cursor', cursor);
    const data = await cfRequest(`${cfBasePath}/keys?${query.toString()}`);
    keys.push(...(data.result || []));
    cursor = data.result_info?.cursor || '';
  } while (cursor);
  return keys.map((key) => key.name.slice('chat:'.length));
}

async function getKvJson(key) {
  const response = await fetch(`${cfBaseUrl}/values/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${CF_TOKEN}` }
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Cloudflare KV read failed for ${key} (HTTP ${response.status}).`);
  const text = await response.text();
  try { return text ? JSON.parse(text) : null; }
  catch { return null; }
}

async function ensureWebhook() {
  const data = await maxRequest('/subscriptions');
  const subscriptions = Array.isArray(data) ? data : (data.subscriptions || []);
  const exists = subscriptions.some((item) => item.url === WORKER_WEBHOOK);
  if (!exists || FORCE_WEBHOOK) {
    await maxRequest('/subscriptions', {
      method: 'POST',
      body: JSON.stringify({
        url: WORKER_WEBHOOK,
        update_types: ['bot_added', 'bot_removed', 'bot_admin_permissions_changed'],
        secret: WEBHOOK_SECRET
      })
    });
    console.log(exists ? 'Webhook subscription re-applied.' : 'Webhook subscription created.');
  } else {
    console.log('Webhook subscription already exists.');
  }
  return 'active';
}

const checkedAt = new Date().toISOString();
let subscriptionStatus = 'error';
const refreshErrors = [];
let ids = [];
let oldPublicStats = { items: [] };

try {
  subscriptionStatus = await ensureWebhook();
  ids = await listChatIds();
  oldPublicStats = (await getKvJson('public:stats')) || { items: [] };
} catch (error) {
  const detail = String(error?.message || error).slice(0, 300);
  try {
    await putKv('system:subscription', { status: 'error', checked_at: checkedAt, error: detail });
    await putKv('system:last_run', { checked_at: checkedAt, subscription: 'error', error: detail });
  } catch (writeError) {
    console.error(`Could not write the error status to KV: ${String(writeError?.message || writeError).slice(0, 220)}`);
  }
  console.error(detail);
  process.exit(1);
}

const priorById = new Map((oldPublicStats.items || []).map((item) => [String(item.chat_id), item]));
const results = [];
for (const id of ids) {
  try {
    const data = await maxRequest(`/chats/${encodeURIComponent(id)}`);
    const count = data.participants_count == null ? null : Number(data.participants_count);
    const record = {
      chat_id: String(id),
      title: data.title || '',
      type: data.type || (data.is_channel ? 'channel' : 'chat'),
      participants_count: Number.isFinite(count) ? count : null,
      updated_at: new Date().toISOString()
    };
    await putKv(`stat:${id}`, record);
    if (record.participants_count !== null) results.push(record);
    else if (priorById.has(String(id))) results.push({ ...priorById.get(String(id)), stale: true });
  } catch (error) {
    refreshErrors.push({ chat_id: String(id), error: String(error?.message || error).slice(0, 180) });
    if (priorById.has(String(id))) results.push({ ...priorById.get(String(id)), stale: true });
  }
}

await putKv('public:stats', { updated_at: checkedAt, items: results });
await putKv('system:subscription', { status: subscriptionStatus, url: WORKER_WEBHOOK, checked_at: checkedAt });
const runStatus = {
  checked_at: checkedAt,
  subscription: subscriptionStatus,
  refresh: { items: ids.length, successes: results.filter((item) => !item.stale).length },
  refresh_errors: refreshErrors.slice(0, 20)
};
await putKv('system:last_run', runStatus);

console.log(`Sync complete: ${ids.length} registered chat(s), ${runStatus.refresh.successes} fresh stat(s), ${refreshErrors.length} error(s).`);
if (refreshErrors.length) process.exit(1);
