import { writeFile } from 'node:fs/promises';

const API_BASE = 'https://api.vk.com/method';
const API_VERSION = '5.199';
const OUTPUT_PATH = process.env.VK_STATS_OUTPUT;
const VK_TOKEN = process.env.VK_SERVICE_TOKEN;
const VK_CHAT_TOKEN = process.env.VK_CHAT_TOKEN;

const CHAT_TARGETS = [
  {
    peer_id: 2000000001,
    platform_url: 'https://vk.me/join/BRoyGiyOXBrk/jVPG5sz6QQAMGKUEHuEhTg=',
    title: 'Водители Калужской области / Где залить бензин?',
  },
  {
    peer_id: 2000000341,
    platform_url: 'https://vk.me/join/6KOs0D1q7HDEqrf_bLRL2azwzrDXzk_4TuE=',
    title: 'Водители Калуги',
  },
];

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

async function fetchChatCount(chat) {
  try {
    const response = await vkCall('messages.getConversationsById', { peer_ids: String(chat.peer_id) }, VK_CHAT_TOKEN);
    const conversations = responseArray(response, 'items');
    if (conversations.length !== 1) {
      throw new Error(`VK did not return exactly one conversation for "${chat.title}" (peer_id=${chat.peer_id}).`);
    }
    const conversation = conversations[0]?.conversation ?? conversations[0];
    if (Number(conversation?.peer?.id) !== chat.peer_id) {
      throw new Error(`VK returned a different conversation for "${chat.title}" (peer_id=${chat.peer_id}).`);
    }
    return countOrThrow(conversation?.chat_settings?.members_count, chat.title);
  } catch (primaryError) {
    const primary = primaryError instanceof Error ? primaryError.message : 'conversation lookup failed';
    if (chat.peer_id !== 2000000341) {
      throw new Error(`Chat lookup failed for "${chat.title}" (peer_id=${chat.peer_id}): ${primary}`);
    }
    // VK may reject this user-created chat for a community token. For this chat
    // only, request the aggregate count with count=1; discard the one row entirely.
    try {
      const fallback = await vkCall('messages.getConversationMembers', {
        peer_id: String(chat.peer_id), count: '1', extended: '0',
      }, VK_CHAT_TOKEN);
      return countOrThrow(fallback?.count, chat.title);
    } catch (fallbackError) {
      const fallback = fallbackError instanceof Error ? fallbackError.message : 'count fallback failed';
      throw new Error(`Chat lookup failed for "${chat.title}" (peer_id=${chat.peer_id}). ${primary}; ${fallback}`);
    }
  }
}

async function main() {
  required('VK_SERVICE_TOKEN', VK_TOKEN);
  required('VK_CHAT_TOKEN', VK_CHAT_TOKEN);
  required('VK_STATS_OUTPUT', OUTPUT_PATH);

  // Fetch public aggregate fields and the two chat totals. No message history is requested;
  // the fallback for the second chat asks for at most one member row and discards it.
  const [groupResponse, userResponse] = await Promise.all([
    vkCall('groups.getById', { group_ids: 'kubyakasever', fields: 'members_count' }),
    vkCall('users.get', { user_ids: 'capitanpag', fields: 'followers_count' }),
  ]);

  const groups = responseArray(groupResponse, 'groups');
  const users = responseArray(userResponse, 'profiles');
  if (groups.length !== 1 || users.length !== 1) {
    throw new Error(`Expected one VK community and one user profile; received ${groups.length} and ${users.length}.`);
  }

  // Query each conversation separately so any API rejection names only the affected chat.
  const chatCounts = await Promise.all(CHAT_TARGETS.map(async (chat) => [chat.peer_id, await fetchChatCount(chat)]));
  const countsByPeerId = new Map(chatCounts);

  const items = [
    ...CHAT_TARGETS.map((chat) => ({
      platform_url: chat.platform_url,
      title: chat.title,
      counter_type: 'members',
      participants_count: countsByPeerId.get(chat.peer_id),
    })),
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
  console.log('Fetched VK community, profile, and totals for both chats. No message history was requested; if count fallback ran, its single member row was discarded without inspection, logging, or storage.');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'VK sync failed.');
  process.exitCode = 1;
});
