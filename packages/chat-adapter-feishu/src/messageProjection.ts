import { flattenLarkMessageContent } from './docLinks';
import type { LarkMention, LarkMessageBody, LarkProjectedMention, LarkRawMessage } from './types';

export type { LarkProjectedMention } from './types';

export interface LarkWireMentionIdObject {
  open_id?: string;
  union_id?: string;
  user_id?: string;
}

export interface LarkWireMention {
  id?: string | LarkWireMentionIdObject;
  id_type?: string;
  key: string;
  name?: string;
  tenant_key?: string;
}

export interface LarkWireSender {
  id?: string;
  id_type?: string;
  sender_id?: LarkWireMentionIdObject;
  sender_type?: string;
  tenant_key?: string;
}

export interface LarkWireMessage {
  body?: { content?: string };
  chat_id?: string;
  chat_type?: string;
  content?: string;
  create_time?: string;
  deleted?: boolean;
  mentions?: readonly LarkWireMention[];
  message_id?: string;
  message_type?: string;
  msg_type?: string;
  parent_id?: string;
  root_id?: string;
  sender?: LarkWireSender;
  thread_id?: string;
  upper_message_id?: string;
}

export interface ProjectedLarkMessage {
  chatId: string;
  chatType?: 'group' | 'p2p';
  content: string;
  createTime: string;
  deleted: boolean;
  hasMedia: boolean;
  imageKeys: string[];
  isBot: boolean;
  isBotMentioned: boolean;
  links: string[];
  mentions: LarkProjectedMention[];
  messageId: string;
  messageType: string;
  parentId?: string;
  rawMessage: LarkRawMessage;
  rootId?: string;
  senderId: string;
  senderIdType?: string;
  senderType: string;
  text: string;
  threadId?: string;
  upperMessageId?: string;
}

const MEDIA_MESSAGE_TYPES = new Set(['image', 'file', 'audio', 'media', 'sticker']);

/**
 * Single-pass mention placeholder pattern: matches `@_all` and `@_user_<digits>`
 * with a negative digit lookahead so `@_user_1` never partially matches `@_user_10`.
 */
const MENTION_PLACEHOLDER_RE = /(?:@_all|@_user_\d+)(?!\d)/g;

export function parseLarkMentions(mentions?: readonly LarkWireMention[]): LarkProjectedMention[] {
  if (!Array.isArray(mentions) || mentions.length === 0) return [];
  const parsed: LarkProjectedMention[] = [];

  for (const entry of mentions) {
    if (!entry || typeof entry !== 'object' || typeof entry.key !== 'string') continue;

    let id: string | undefined;
    let idType: string | undefined;
    let openId: string | undefined;

    if (typeof entry.id === 'string') {
      id = entry.id;
      idType = entry.id_type;
      if (entry.id_type === 'open_id' || (!entry.id_type && entry.id.startsWith('ou_'))) {
        openId = entry.id;
      }
    } else if (entry.id && typeof entry.id === 'object') {
      openId = typeof entry.id.open_id === 'string' ? entry.id.open_id : undefined;
      id = openId ?? entry.id.user_id ?? entry.id.union_id;
      idType = openId ? 'open_id' : undefined;
    }

    const name =
      typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : undefined;
    parsed.push({ id, idType, key: entry.key, name, openId });
  }

  return parsed;
}

/**
 * Single-pass mention placeholder substitution for Lark/Feishu text.
 *
 * - When `stripLeadingSelfOpenId` is provided (inbound webhook turn), strips
 *   leading self-mention token(s) (`@_user_k` whose `openId === stripLeadingSelfOpenId`)
 *   and surrounding leading whitespace (`[\s\u200B]*`) before expanding the rest.
 * - Expands mapped `@_user_k` -> `@${name}`, `@_all` -> `@all`, and preserves
 *   unmapped `@_user_k` tokens neutrally as-is.
 * - Single regex replacement pass prevents `@_user_1` from corrupting `@_user_10`
 *   and prevents replacement names containing `@_user_2` from being re-substituted.
 */
export function expandLarkMentions(
  text: string,
  mentions?: readonly LarkWireMention[],
  options?: { stripLeadingSelfOpenId?: string },
): string {
  const projected = parseLarkMentions(mentions);
  const mentionByKey = new Map<string, LarkProjectedMention>();
  const selfKeys = new Set<string>();

  for (const mention of projected) {
    if (!mentionByKey.has(mention.key)) mentionByKey.set(mention.key, mention);
    if (options?.stripLeadingSelfOpenId && mention.openId === options.stripLeadingSelfOpenId) {
      selfKeys.add(mention.key);
    }
  }

  let working = text;
  if (selfKeys.size > 0) {
    let cursor = 0;
    let stripped = false;
    while (cursor < working.length) {
      const wsMatch = /^[\s\u200B]*/.exec(working.slice(cursor));
      const wsLen = wsMatch ? wsMatch[0].length : 0;
      const tokenMatch = /^(@_user_\d+)(?!\d)/.exec(working.slice(cursor + wsLen));
      if (!tokenMatch || !selfKeys.has(tokenMatch[1])) break;
      cursor += wsLen + tokenMatch[1].length;
      stripped = true;
    }
    if (stripped) {
      const trailingWs = /^[\s\u200B]*/.exec(working.slice(cursor));
      cursor += trailingWs ? trailingWs[0].length : 0;
      working = working.slice(cursor);
    }
  }

  return working.replaceAll(MENTION_PLACEHOLDER_RE, (token) => {
    if (token === '@_all') return '@all';
    const mention = mentionByKey.get(token);
    if (mention?.name) return `@${mention.name}`;
    return token;
  });
}

export function hasLarkBotMention(
  mentions: readonly LarkProjectedMention[],
  botIds: { appId?: string; botUserId?: string },
): boolean {
  const { appId, botUserId } = botIds;
  if (!botUserId && !appId) return false;
  return mentions.some(
    (m) =>
      (Boolean(botUserId) && (m.openId === botUserId || m.id === botUserId)) ||
      (Boolean(appId) && m.id === appId),
  );
}

function renderMediaPlaceholder(messageType: string, rawContent: string): string {
  switch (messageType) {
    case 'image': {
      return '[image]';
    }
    case 'audio': {
      return '[audio]';
    }
    case 'media': {
      return '[video]';
    }
    case 'sticker': {
      return '[sticker]';
    }
    case 'file': {
      try {
        const parsed = JSON.parse(rawContent);
        const fileName = typeof parsed?.file_name === 'string' ? parsed.file_name.trim() : '';
        return fileName ? `[file] ${fileName}` : '[file]';
      } catch {
        return '[file]';
      }
    }
    default: {
      return '';
    }
  }
}

function toWebhookMentions(mentions: readonly LarkProjectedMention[]): LarkMention[] | undefined {
  if (mentions.length === 0) return undefined;
  return mentions.map((m) => ({
    id: { open_id: m.openId ?? m.id ?? '' },
    key: m.key,
    name: m.name ?? '',
  }));
}

function parseChatType(chatType?: string): 'group' | 'p2p' | undefined {
  return chatType === 'p2p' || chatType === 'group' ? chatType : undefined;
}

function parseSender(sender?: LarkWireSender): {
  isBot: boolean;
  senderId: string;
  senderIdType?: string;
  senderType: string;
} {
  const senderId = sender?.sender_id?.open_id ?? sender?.id ?? '';
  const senderIdType = sender?.id_type ?? (sender?.sender_id?.open_id ? 'open_id' : undefined);
  const senderType = sender?.sender_type ?? '';
  const isBot = senderType === 'app' || senderType === 'bot';
  return { isBot, senderId, senderIdType, senderType };
}

/**
 * Project an inbound Lark/Feishu `im.message.receive_v1` webhook message + sender.
 */
export function projectLarkWebhookMessage(
  message: LarkMessageBody,
  sender: LarkWireSender,
  options?: {
    appId?: string;
    botUserId?: string;
    stripLeadingSelfOpenId?: string;
  },
): ProjectedLarkMessage {
  const messageType = message.message_type || 'text';
  const content = message.content ?? '{}';
  const hasStandaloneMedia = MEDIA_MESSAGE_TYPES.has(messageType);
  const mentions = parseLarkMentions(message.mentions);
  const flattened = hasStandaloneMedia
    ? { imageKeys: [], links: [], text: '' }
    : flattenLarkMessageContent(messageType, content, {
        mentions,
        stripLeadingSelfOpenId: options?.stripLeadingSelfOpenId,
      });

  const text = hasStandaloneMedia
    ? ''
    : messageType === 'post'
      ? flattened.text.trim()
      : expandLarkMentions(flattened.text, message.mentions, {
          stripLeadingSelfOpenId: options?.stripLeadingSelfOpenId,
        }).trim();

  const { isBot, senderId, senderIdType, senderType } = parseSender(sender);

  return {
    chatId: message.chat_id ?? '',
    chatType: parseChatType(message.chat_type),
    content,
    createTime: message.create_time ?? '0',
    deleted: false,
    hasMedia: hasStandaloneMedia || flattened.imageKeys.length > 0,
    imageKeys: flattened.imageKeys,
    isBot,
    isBotMentioned: hasLarkBotMention(mentions, {
      appId: options?.appId,
      botUserId: options?.botUserId,
    }),
    links: flattened.links,
    mentions,
    messageId: message.message_id ?? '',
    messageType,
    parentId: message.parent_id,
    rawMessage: message,
    rootId: message.root_id,
    senderId,
    senderIdType,
    senderType,
    text,
    threadId: message.thread_id,
  };
}

/**
 * Project a Lark/Feishu REST message item (`GET /im/v1/messages` or
 * `GET /im/v1/messages/:id`), also accepting webhook-shaped `LarkMessageBody`
 * items seamlessly for history/quote consumers.
 */
export function projectLarkRestMessage(
  item: LarkWireMessage,
  options?: {
    appId?: string;
    botUserId?: string;
    defaultChatId?: string;
  },
): ProjectedLarkMessage {
  const messageType = item.msg_type ?? item.message_type ?? 'text';
  const content = item.body?.content ?? item.content ?? '{}';
  const deleted = item.deleted === true;
  const hasStandaloneMedia = MEDIA_MESSAGE_TYPES.has(messageType);
  const mentions = parseLarkMentions(item.mentions);

  let text: string;
  let imageKeys: string[] = [];
  let links: string[] = [];
  let hasMedia = false;

  if (deleted) {
    text = '[recalled]';
  } else {
    const flattened = flattenLarkMessageContent(messageType, content, { mentions });
    imageKeys = flattened.imageKeys;
    links = flattened.links;
    hasMedia = hasStandaloneMedia || imageKeys.length > 0;
    const expanded =
      messageType === 'post'
        ? flattened.text.trim()
        : expandLarkMentions(flattened.text, item.mentions).trim();
    text = expanded || (hasStandaloneMedia ? renderMediaPlaceholder(messageType, content) : '');
  }

  const chatId = item.chat_id ?? options?.defaultChatId ?? '';
  const createTime = item.create_time ?? '0';
  const messageId = item.message_id ?? '';
  const { isBot, senderId, senderIdType, senderType } = parseSender(item.sender);

  const rawMessage: LarkRawMessage = {
    chat_id: chatId,
    chat_type: item.chat_type,
    content,
    create_time: createTime,
    mentions: toWebhookMentions(mentions),
    message_id: messageId,
    message_type: messageType,
    parent_id: item.parent_id,
    root_id: item.root_id,
    thread_id: item.thread_id,
  };

  return {
    chatId,
    chatType: parseChatType(item.chat_type),
    content,
    createTime,
    deleted,
    hasMedia,
    imageKeys,
    isBot,
    isBotMentioned: hasLarkBotMention(mentions, {
      appId: options?.appId,
      botUserId: options?.botUserId,
    }),
    links,
    mentions,
    messageId,
    messageType,
    parentId: item.parent_id,
    rawMessage,
    rootId: item.root_id,
    senderId,
    senderIdType,
    senderType,
    text,
    threadId: item.thread_id,
    upperMessageId: item.upper_message_id,
  };
}
