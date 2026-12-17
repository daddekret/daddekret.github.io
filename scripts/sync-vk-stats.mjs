import { writeFile } from 'node:fs/promises';

const API_BASE = 'https://api.vk.com/method';
const API_VERSION = '5.199';
const OUTPUT_PATH = process.env.VK_STATS_OUTPUT;
const VK_TOKEN = process.env.VK_SERVICE_TOKEN;
const VK_CHAT_TOKEN = process.env.VK_CHAT_TOKEN;

function required(name, value) {
  if (!value || !value.trim()) throw new Error(`${name} is missing.`);
  if (/\s/.test(value)) throw new Error(`${name} contains whitespace; value was not printed.`);
  return value.trim();
}

async function vkCall(method, params, token = VK_TOKEN) {
  const body = new URLSearchParams({ ...params, v: API_VERSION });
  const response = await fetch(`${API_BASE}/${method}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
      accept: 'application/json',
    },
    body,
  });
  if (!response.ok) throw new Error(`VK ${method} returned HTTP ${response.status}.`);
  const json = await response.json();
  if (json.error) {
    const code = Number(json.error.error_code) || 'unknown';
    const message = String(json.error.error_msg || 'API error').replace(/[\r\n]/g, ' ').slice(0, 240);
    throw new Error(`VK ${method} error ${code}: ${message}`);
  }
  if (!Object.hasOwn(json, 'response')) throw new Error(`VK ${method} response has no response field.`);
  return json.response;
}

function responseArray(response, nestedKey) {
  if (Array.isArray(response)) return response;
  if (nestedKey && Array.isArray(response?.[nestedKey])) return response[nestedKey];
  return [];
}

function countOrThrow(value, label) {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 0) throw new Error(`VK returned an invalid count for ${label}.`);
  return count;
}

async function main() {
  required('VK_SERVICE_TOKEN', VK_TOKEN);
  required('VK_CHAT_TOKEN', VK_CHAT_TOKEN);
  required('VK_STATS_OUTPUT', OUTPUT_PATH);

  // Fetch public aggregate fields plus one conversation object for the consented test chat.
  // Only chat_settings.members_count is inspected; conversation contents are discarded.
  const [groupResponse, userResponse, chatResponse] = await Promise.all([
    vkCall('groups.getById', { group_ids: 'kubyakasever', fields: 'members_count' }),
    vkCall('users.get', { user_ids: 'capitanpag', fields: 'followers_count' }),
    vkCall('messages.getConversationsById', { peer_ids: '2000000001' }, VK_CHAT_TOKEN),
  ]);

  // VK API response shape changed in newer versions; accept both documented response forms.
  const groups = responseArray(groupResponse, 'groups');
  const users = responseArray(userResponse, 'profiles');
  const conversations = responseArray(chatResponse, 'items');
  if (groups.length !== 1 || users.length !== 1 || conversations.length !== 1) {
    throw new Error(`Expected one VK community, one user profile, and one test conversation; received ${groups.length}, ${users.length}, and ${conversations.length}.`);
  }
  const conversation = conversations[0]?.conversation ?? conversations[0];
  const chatCount = countOrThrow(conversation?.chat_settings?.members_count, 'test chat');

  const items = [
    {
      platform_url: 'https://vk.me/join/BRoyGiyOXBrk/jVPG5sz6QQAMGKUEHuEhTg=',
      title: 'Водители Калужской области / Где залить бензин?',
      counter_type: 'members',
      participants_count: chatCount,
    },
    {
      platform_url: 'https://vk.ru/kubyakasever',
      title: 'ТЕРЕПЕЦ / КУБЯКА / БАЙКОНУР / СЕВЕРНЫЙ / Калуга',
      counter_type: 'members',
      participants_count: countOrThrow(groups[0].members_count, 'community'),
    },
    {
      platform_url: 'https://vk.ru/capitanpag',
      title: 'Личная страница VK',
      counter_type: 'followers',
      participants_count: countOrThrow(users[0].followers_count, 'profile'),
    },
  ];

  const payload = { updated_at: new Date().toISOString(), items };
  await writeFile(OUTPUT_PATH, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  console.log('Fetched VK community, profile, and one test-chat member total from chat_settings.members_count. No participant list or message history was requested.');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'VK sync failed.');
  process.exitCode = 1;
});
