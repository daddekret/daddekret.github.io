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

  // Fetch only public aggregate fields plus the exact total for one consented test chat.
  // The chat request asks for count=1; the single member record is never inspected or saved.
  const [groupResponse, userResponse, chatResponse] = await Promise.all([
    vkCall('groups.getById', { group_ids: 'kubyakasever', fields: 'members_count' }),
    vkCall('users.get', { user_ids: 'capitanpag', fields: 'followers_count' }),
    vkCall('messages.getConversationMembers', { peer_id: '2000000001', count: '1', extended: '0' }, VK_CHAT_TOKEN),
  ]);

  // VK API response shape changed in newer versions; accept both documented response forms.
  const groups = responseArray(groupResponse, 'groups');
  const users = responseArray(userResponse, 'profiles');
  if (groups.length !== 1 || users.length !== 1) {
    throw new Error(`Expected one VK community and one user profile; received ${groups.length} and ${users.length}.`);
  }

  const items = [
    {
      platform_url: 'https://vk.me/join/BRoyGiyOXBrk/jVPG5sz6QQAMGKUEHuEhTg=',
      title: 'Водители Калужской области / Где залить бензин?',
      counter_type: 'members',
      participants_count: countOrThrow(chatResponse?.count, 'test chat'),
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
  console.log('Fetched VK community, profile, and one test-chat total. Chat query requested count=1; the returned member record was discarded, and no message history was requested.');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'VK sync failed.');
  process.exitCode = 1;
});
