import type {
  Adapter,
  AdapterPostableMessage,
  Author,
  ChatInstance,
  EmojiValue,
  FetchOptions,
  FetchResult,
  FormattedContent,
  Logger,
  RawMessage,
  ThreadInfo,
  WebhookOptions,
} from 'chat';
import { Message, parseMarkdown } from 'chat';

import { isLarkRosterPermissionError, LarkApiClient, larkErrorCode } from './api';
import { decryptLarkEvent } from './crypto';
import { LarkFormatConverter } from './format-converter';
import { extractMediaMetadata } from './media';
import {
  type LarkWireMention,
  type LarkWireMessage,
  parseLarkMentions,
  type ProjectedLarkMessage,
  projectLarkRestMessage,
  projectLarkWebhookMessage,
} from './messageProjection';
import { toFeishuEmojiType } from './reactionEmoji';
import { replyLarkText, selectLarkThreadReplyTarget } from './threadReply';
import type {
  LarkAdapterConfig,
  LarkMessageBody,
  LarkRawMessage,
  LarkThreadId,
  LarkWebhookPayload,
} from './types';

export { downloadMediaFromRawMessage, extractMediaMetadata } from './media';

type CachedSenderEntry = { kind: 'name'; name: string } | { kind: 'out_of_scope' };

interface CachedChatRoster {
  denied?: boolean;
  fetchedPages: number;
  hasMore: boolean;
  members: Map<string, string>;
  pageToken?: string;
}

class BoundedTtlCache<V> {
  private readonly entries = new Map<string, { expireAt: number; value: V }>();

  constructor(private readonly maxEntries: number) {}

  get(key: string, now = Date.now()): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expireAt <= now) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: V, ttlMs: number, now = Date.now()): void {
    this.entries.delete(key);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(key, { expireAt: now + ttlMs, value });
  }
}

/**
 * Encode a Lark/Feishu thread ID with optional inline chat type and topic thread.
 *
 *   - `lark:p2p:oc_xxx`                              single chat (DM with bot)
 *   - `lark:group:oc_xxx`                            flat group chat (including inline quote-replies)
 *   - `lark:group:oc_xxx:thread:omt_xxx:om_root`     Lark topic thread (Topic Group or Reply-in-Thread)
 *   - `lark:group:oc_xxx:thread:omt_xxx`             5-segment thread ID when root message ID is absent
 *   - `lark:oc_xxx`                                  legacy / unknown chat type
 *
 * Encoding the chat type into the threadId itself lets the sync `isDM` the
 * Chat SDK requires be a pure function of its argument, matching the pattern
 * Discord uses (`discord:guildId:channelId:...`, isDM = `guildId === '@me'`)
 * and Slack uses (channel ID prefix `D`).
 */
export function encodeLarkThreadId(data: LarkThreadId): string {
  const larkThreadId = data.threadId?.trim();
  const rootMessageId = data.rootMessageId?.trim();
  if (data.chatType !== 'p2p' && larkThreadId) {
    return rootMessageId
      ? `${data.platform}:group:${data.chatId}:thread:${larkThreadId}:${rootMessageId}`
      : `${data.platform}:group:${data.chatId}:thread:${larkThreadId}`;
  }
  if (data.chatType === 'p2p' || data.chatType === 'group') {
    return `${data.platform}:${data.chatType}:${data.chatId}`;
  }
  return `${data.platform}:${data.chatId}`;
}

/**
 * Decode a Lark/Feishu thread ID. Accepts:
 * - 6-segment `<platform>:group:<chatId>:thread:<threadId>:<rootMessageId>`
 * - 5-segment `<platform>:group:<chatId>:thread:<threadId>`
 * - 3-segment `<platform>:<chatType>:<chatId>`
 * - legacy 2-segment `<platform>:<chatId>`
 *
 * Exported as a standalone helper so the server-side bot platform clients
 * (which extract `chatId` / thread routing metadata for outbound API calls)
 * share a single source of truth with the adapter.
 */
export function decodeLarkThreadId(
  threadId: string,
  defaultPlatform: 'lark' | 'feishu' = 'lark',
): LarkThreadId {
  const colonIdx = threadId.indexOf(':');
  if (colonIdx === -1) {
    return { chatId: threadId, platform: defaultPlatform };
  }
  const prefix = threadId.slice(0, colonIdx);
  const rest = threadId.slice(colonIdx + 1);
  const platform = prefix === 'lark' || prefix === 'feishu' ? prefix : defaultPlatform;

  // Structured formats start with a recognized chat type (`p2p` or `group`).
  // Otherwise treat the whole tail as the chat ID (legacy 2-segment format)
  // so old persisted IDs still decode.
  const nextColon = rest.indexOf(':');
  if (nextColon !== -1) {
    const maybeType = rest.slice(0, nextColon);
    const afterType = rest.slice(nextColon + 1);
    if (maybeType === 'p2p') {
      return {
        chatId: afterType,
        chatType: 'p2p',
        platform,
      };
    }
    if (maybeType === 'group') {
      const threadMarker = ':thread:';
      const threadIdx = afterType.indexOf(threadMarker);
      if (threadIdx > 0) {
        const chatId = afterType.slice(0, threadIdx);
        const threadRest = afterType.slice(threadIdx + threadMarker.length);
        const rootColon = threadRest.indexOf(':');
        const larkThreadId = (
          rootColon === -1 ? threadRest : threadRest.slice(0, rootColon)
        ).trim();
        const rootMessageId = rootColon === -1 ? '' : threadRest.slice(rootColon + 1).trim();
        if (larkThreadId) {
          return {
            chatId,
            chatType: 'group',
            platform,
            ...(rootMessageId ? { rootMessageId } : {}),
            threadId: larkThreadId,
          };
        }
      }
      return {
        chatId: afterType,
        chatType: 'group',
        platform,
      };
    }
  }

  return { chatId: rest, platform };
}

export class LarkAdapter implements Adapter<LarkThreadId, LarkRawMessage> {
  readonly name: string;
  private readonly appId: string;
  private readonly api: LarkApiClient;
  private readonly encryptKey?: string;
  private readonly verificationToken?: string;
  private readonly platform: 'lark' | 'feishu';
  private readonly formatConverter: LarkFormatConverter;
  private readonly resolveMemberNameHook?: (
    chatId: string,
    openId: string,
  ) => Promise<string | undefined>;
  private readonly resolveUserNameHook?: (
    openId: string,
    chatId?: string,
  ) => Promise<string | undefined>;
  private _userName: string;
  private _botDisplayName?: string;
  private _botUserId?: string;
  private botInfoInflight?: Promise<void>;
  private nextBotInfoRetryAt = 0;
  private chat!: ChatInstance;
  private logger!: Logger;
  private static readonly BOT_INFO_RETRY_COOLDOWN_MS = 30_000;
  private static readonly CHAT_ROSTER_MAX_ENTRIES = 200;
  private static readonly CHAT_ROSTER_MAX_PAGES = 2;
  private static readonly CHAT_ROSTER_PAGE_SIZE = 100;
  private static readonly CONTACT_LOOKUP_CONCURRENCY = 4;
  private static readonly LATEST_THREAD_MESSAGE_MAX_ENTRIES = 500;
  private static readonly LATEST_THREAD_MESSAGE_TTL_MS = 30 * 60_000;
  private static readonly SENDER_NAME_MAX_ENTRIES = 1000;
  private static readonly SENDER_NAME_TTL_MS = 10 * 60_000;
  private latestLiveThreadMessageCache = new BoundedTtlCache<string>(
    LarkAdapter.LATEST_THREAD_MESSAGE_MAX_ENTRIES,
  );
  private senderNameCache = new BoundedTtlCache<CachedSenderEntry>(
    LarkAdapter.SENDER_NAME_MAX_ENTRIES,
  );
  private contactPermissionDeniedUntil = 0;
  private chatRosterCache = new BoundedTtlCache<CachedChatRoster>(
    LarkAdapter.CHAT_ROSTER_MAX_ENTRIES,
  );
  private chatRosterInflight = new Map<string, Promise<void>>();

  get userName(): string {
    return this._userName;
  }

  get botDisplayName(): string | undefined {
    return this._botDisplayName;
  }

  get botUserId(): string | undefined {
    return this._botUserId;
  }

  /**
   * Legacy fallback for `isDM`. New code emits the chat type into the
   * threadId itself (`lark:p2p:oc_xxx`) so `isDM` can be a pure function,
   * but threadIds persisted in Redis from before this change still use the
   * 2-segment format `lark:oc_xxx` and have no type info to decode.
   *
   * To avoid losing isDM correctness for those legacy IDs, we still record
   * P2P chat IDs as we see them on incoming webhook events. `isDM` consults
   * this set only when the threadId has no encoded type. The set rebuilds
   * itself from live traffic after a restart, and can be retired entirely
   * once no legacy threadIds remain in Redis.
   */
  private p2pChatIds = new Set<string>();

  constructor(config: LarkAdapterConfig & { logger?: Logger; userName?: string }) {
    this.platform = config.platform || 'lark';
    this.name = this.platform;
    this.appId = config.appId;
    this.api = new LarkApiClient(config.appId, config.appSecret, this.platform);
    this.encryptKey = config.encryptKey;
    this.verificationToken = config.verificationToken;
    this.resolveMemberNameHook = config.resolveMemberName;
    this.resolveUserNameHook = config.resolveUserName;
    this.formatConverter = new LarkFormatConverter();
    // Keep a synthetic per-app handle instead of overwriting with `botInfo.app_name`
    // so Chat SDK's text-based `@<userName>` mention detector never false-wakes on
    // expanded `@Name` mentions or CJK prefix collisions.
    this._userName = config.userName || `lobehub-${this.platform}-${config.appId}`;
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    this.logger = chat.getLogger(this.name);

    // Validate credentials
    await this.api.getTenantAccessToken();

    // Try to fetch bot info for botUserId / botDisplayName
    await this.loadBotInfo();

    this.logger.info('Initialized %s adapter (botUserId=%s)', this.name, this._botUserId);
  }

  // ------------------------------------------------------------------
  // Webhook handling
  // ------------------------------------------------------------------

  async handleWebhook(request: Request, options?: WebhookOptions): Promise<Response> {
    const bodyText = await request.text();

    let body: LarkWebhookPayload;
    try {
      body = JSON.parse(bodyText);
    } catch {
      return new Response('Invalid JSON', { status: 400 });
    }

    // Decrypt encrypted events if needed
    if (body.encrypt) {
      if (!this.encryptKey) {
        return new Response('Encrypted event but no encrypt key configured', { status: 401 });
      }
      try {
        const decrypted = decryptLarkEvent(body.encrypt, this.encryptKey);
        body = JSON.parse(decrypted);
      } catch {
        this.logger.error('Event decryption failed');
        return new Response('Decryption failed', { status: 401 });
      }
    }

    // Verify token (skip when no verification token is configured).
    // Token location varies: v2 events use header.token, url_verification uses body.token.
    if (this.verificationToken) {
      const token = body.header?.token ?? body.token;
      if (this.verificationToken !== token) {
        this.logger.error(
          'Verification token mismatch (configured=%s, received=%s)',
          '***',
          token ? '***' : '(empty)',
        );
        return new Response('Invalid verification token', { status: 401 });
      }
    }

    // URL verification challenge (after token check)
    if (body.type === 'url_verification') {
      return Response.json({ challenge: body.challenge });
    }

    // Only handle message events
    const eventType = body.header?.event_type;
    if (eventType !== 'im.message.receive_v1') {
      return Response.json({ ok: true });
    }

    const event = body.event;
    const message = event?.message;
    const sender = event?.sender;

    if (!message || !sender) {
      return Response.json({ ok: true });
    }

    // Record P2P chats in the legacy fallback set so `isDM` still answers
    // correctly for any pre-migration threadId in the 2-segment format that
    // doesn't carry an encoded chat type. New threadIds emitted below carry
    // the type inline, so they don't need this lookup.
    if (message.chat_type === 'p2p') {
      this.p2pChatIds.add(message.chat_id);
    }

    if (!this._botUserId) {
      await this.loadBotInfo();
    }

    this.harvestMentionNames(message.mentions);

    const isBotSender = sender.sender_type === 'bot' || sender.sender_type === 'app';
    const projected = projectLarkWebhookMessage(message, sender, {
      appId: this.appId,
      botUserId: this._botUserId,
      stripLeadingSelfOpenId: !isBotSender ? this._botUserId : undefined,
    });

    if (!projected.text && !projected.hasMedia && !projected.isBotMentioned) {
      return Response.json({ ok: true });
    }

    // Build thread ID — encode chat type and (when `message.thread_id` is non-empty)
    // the Lark topic thread (`omt_xxx`) + canonical root message ID.
    // Opening posts in Topic Groups carry `thread_id = "omt_xxx"` with empty
    // `root_id = ""`, so `root_id || message_id` keeps Turn 1 and Turn 2+ identical.
    const larkThreadId = message.thread_id?.trim() || undefined;
    const rootMessageId = larkThreadId
      ? message.root_id?.trim() || message.message_id?.trim() || undefined
      : undefined;
    this.recordLiveThreadMessage(larkThreadId, message.message_id, projected.deleted);

    const threadId = this.encodeThreadId({
      chatId: message.chat_id,
      chatType: projected.chatType,
      platform: this.platform,
      rootMessageId,
      threadId: larkThreadId,
    });

    // Create message lazily via factory
    const messageFactory = () => this.parseRawEvent(message, sender, threadId, projected);

    // Delegate to Chat SDK pipeline
    this.chat.processMessage(this, threadId, messageFactory, options);

    return Response.json({ ok: true });
  }

  // ------------------------------------------------------------------
  // Message operations
  // ------------------------------------------------------------------

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<LarkRawMessage>> {
    const decoded = this.decodeThreadId(threadId);
    const text = this.formatConverter.renderPostable(message);
    const cachedLiveMessageId = decoded.threadId
      ? this.latestLiveThreadMessageCache.get(decoded.threadId)
      : undefined;
    const replyTarget = selectLarkThreadReplyTarget({
      rootMessageId: decoded.rootMessageId,
      threadId: decoded.threadId,
      triggerMessageId: cachedLiveMessageId,
    });
    const { messageId, raw } = replyTarget
      ? await replyLarkText(this.api, replyTarget, text)
      : await this.api.sendMessage(decoded.chatId, text);

    return {
      id: messageId,
      raw: raw as LarkRawMessage,
      threadId,
    };
  }

  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<LarkRawMessage>> {
    const text = this.formatConverter.renderPostable(message);
    const { raw } = await this.api.editMessage(messageId, text);

    return {
      id: messageId,
      raw: raw as LarkRawMessage,
      threadId,
    };
  }

  async deleteMessage(_threadId: string, messageId: string): Promise<void> {
    await this.api.deleteMessage(messageId);
  }

  async fetchMessages(
    threadId: string,
    options?: FetchOptions,
  ): Promise<FetchResult<LarkRawMessage>> {
    const { chatId, chatType, threadId: larkThreadId } = this.decodeThreadId(threadId);

    // `backward` (the default) means "the most recent messages", but Feishu's
    // own default sort is ascending — left alone, the first page would be the
    // chat's oldest messages. Fetch newest-first for `backward` and flip the
    // page so `FetchResult.messages` stays oldest-first as the contract says;
    // `forward` maps straight onto Feishu's ascending order.
    const forward = options?.direction === 'forward';
    const result = await this.api.listMessages(larkThreadId ?? chatId, {
      ...(larkThreadId ? { containerIdType: 'thread' as const } : {}),
      pageSize: options?.limit || 50,
      pageToken: options?.cursor,
      sortType: forward ? 'ByCreateTimeAsc' : 'ByCreateTimeDesc',
    });

    const humanOpenIds = new Set<string>();
    for (const item of result.items) {
      this.harvestMentionNames(item?.mentions);
      const senderType = item?.sender?.sender_type;
      const senderId = item?.sender?.id ?? item?.sender?.sender_id?.open_id;
      if (
        (senderType === 'user' ||
          (!senderType && typeof senderId === 'string' && senderId.startsWith('ou_'))) &&
        typeof senderId === 'string' &&
        senderId.startsWith('ou_')
      ) {
        humanOpenIds.add(senderId);
      }
    }

    if (humanOpenIds.size > 0) {
      await this.resolveSenderNamesBatch(humanOpenIds, chatId, chatType);
    }

    const messages = result.items.map((item: any) => this.parseMessage(item, threadId));
    if (!forward) messages.reverse();

    return {
      messages,
      nextCursor: result.hasMore ? result.pageToken : undefined,
    };
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const { chatId } = this.decodeThreadId(threadId);

    try {
      const info = await this.api.getChatInfo(chatId);
      return {
        channelId: threadId,
        channelName: info?.name,
        id: threadId,
        isDM: info?.chat_mode === 'p2p',
        metadata: info || {},
      };
    } catch {
      return {
        channelId: threadId,
        id: threadId,
        metadata: {},
      };
    }
  }

  // ------------------------------------------------------------------
  // Message parsing
  // ------------------------------------------------------------------

  parseMessage(raw: LarkRawMessage | LarkWireMessage, threadId?: string): Message<LarkRawMessage> {
    const decodedThread = threadId ? this.decodeThreadId(threadId) : undefined;
    const projected = projectLarkRestMessage(raw, {
      appId: this.appId,
      botUserId: this._botUserId,
      defaultChatId: decodedThread?.chatId,
    });

    this.harvestMentionNames((raw as LarkWireMessage).mentions);

    const formatted = parseMarkdown(projected.text);

    const larkThreadId = projected.threadId?.trim() || undefined;
    const rootMessageId = larkThreadId
      ? projected.rootId?.trim() || projected.messageId?.trim() || undefined
      : undefined;

    const resolvedThreadId =
      threadId ??
      this.encodeThreadId({
        chatId: projected.chatId,
        chatType: projected.chatType,
        platform: this.platform,
        rootMessageId,
        threadId: larkThreadId,
      });

    const wireRaw = raw as LarkWireMessage;
    const isDeleted = projected.deleted || wireRaw.deleted === true;

    // Metadata-only attachments — actual binary download happens later, on
    // demand, in the server-side `Feishu*Client.extractFiles`. Never advertise
    // attachments on recalled/deleted rows.
    const attachments = isDeleted ? [] : extractMediaMetadata(projected.rawMessage);

    // Normalize REST rows (`msg_type` / `body.content`) so downstream helpers
    // like `extractMediaMetadata(message.raw)` and `downloadMediaFromRawMessage`
    // work uniformly while keeping webhook `raw` payloads untouched.
    const normalizedRaw: LarkRawMessage =
      wireRaw.message_type === undefined &&
      wireRaw.content === undefined &&
      (wireRaw.msg_type !== undefined || wireRaw.body?.content !== undefined)
        ? ({
            ...wireRaw,
            content: wireRaw.body?.content ?? '',
            message_type: projected.messageType,
          } as LarkRawMessage)
        : (raw as LarkRawMessage);

    const author = this.buildParsedAuthor(projected);

    return new Message({
      attachments,
      author,
      formatted,
      id: projected.messageId,
      isMention: projected.isBotMentioned,
      metadata: {
        dateSent: new Date(Number(projected.createTime)),
        edited: false,
      },
      raw: normalizedRaw,
      text: projected.text,
      threadId: resolvedThreadId,
    });
  }

  // ------------------------------------------------------------------
  // Reactions
  // ------------------------------------------------------------------

  async addReaction(
    _threadId: string,
    messageId: string,
    emoji: EmojiValue | string,
  ): Promise<void> {
    const emojiType = this.toEmojiType(emoji);
    if (!emojiType) {
      this.logger.warn('No Lark emoji_type for reaction %s, skipping', String(emoji));
      return;
    }
    try {
      await this.api.addReaction(messageId, emojiType);
    } catch (error) {
      // Reactions are unavailable in some chat types, so this stays non-fatal —
      // but it is logged now: silently swallowing it is what hid the fact that
      // every reaction was failing with `231001`.
      this.logger.warn('Failed to add reaction %s: %s', emojiType, String(error));
    }
  }

  async removeReaction(
    _threadId: string,
    _messageId: string,
    _emoji: EmojiValue | string,
  ): Promise<void> {
    // Lark's delete endpoint is keyed by `reaction_id`, handed out only in the
    // add response, and this adapter keeps no state to stash it in — so removal
    // is a no-op here. The server-side bot messenger, which is what the bot
    // runtime actually drives, does track it (`feishu/reactionTracker.ts`).
  }

  // ------------------------------------------------------------------
  // Typing
  // ------------------------------------------------------------------

  async startTyping(_threadId: string): Promise<void> {
    // Lark has no typing indicator API for bots
  }

  // ------------------------------------------------------------------
  // Thread ID encoding
  // ------------------------------------------------------------------

  encodeThreadId(data: LarkThreadId): string {
    return encodeLarkThreadId(data);
  }

  decodeThreadId(threadId: string): LarkThreadId {
    return decodeLarkThreadId(threadId, this.platform);
  }

  channelIdFromThreadId(threadId: string): string {
    return threadId;
  }

  isDM(threadId: string): boolean {
    const { chatId, chatType } = this.decodeThreadId(threadId);
    // New 3-segment threadIds carry the type inline — pure-function path.
    if (chatType !== undefined) return chatType === 'p2p';
    // Legacy 2-segment threadId — fall back to the per-process P2P set
    // populated from incoming webhook events. See `p2pChatIds` for context.
    return this.p2pChatIds.has(chatId);
  }

  // ------------------------------------------------------------------
  // Format rendering
  // ------------------------------------------------------------------

  renderFormatted(content: FormattedContent): string {
    return this.formatConverter.fromAst(content);
  }

  // ------------------------------------------------------------------
  // Private helpers
  // ------------------------------------------------------------------

  private async loadBotInfo(): Promise<void> {
    if (this._botUserId) return;
    if (this.botInfoInflight) return this.botInfoInflight;

    const now = Date.now();
    if (now < this.nextBotInfoRetryAt) return;

    const task = (async () => {
      try {
        const botInfo = await this.api.getBotInfo();
        if (botInfo) {
          if (botInfo.app_name) this._botDisplayName = botInfo.app_name;
          if (botInfo.open_id) {
            this._botUserId = botInfo.open_id;
            this.nextBotInfoRetryAt = 0;
            return;
          }
        }
        this.nextBotInfoRetryAt = Date.now() + LarkAdapter.BOT_INFO_RETRY_COOLDOWN_MS;
      } catch (error) {
        this.nextBotInfoRetryAt = Date.now() + LarkAdapter.BOT_INFO_RETRY_COOLDOWN_MS;
        this.logger?.warn?.('Failed to fetch bot info: %s', String(error));
      } finally {
        this.botInfoInflight = undefined;
      }
    })();

    this.botInfoInflight = task;
    return task;
  }

  private buildParsedAuthor(projected: ProjectedLarkMessage): Author {
    const { chatId, isBot, senderId, senderType } = projected;

    if (!senderId && !senderType) {
      return {
        fullName: 'Unknown',
        isBot: false,
        isMe: false,
        userId: 'unknown',
        userName: 'unknown',
      };
    }

    if (senderType === 'anonymous') {
      return {
        fullName: 'Anonymous',
        isBot: false,
        isMe: false,
        userId: senderId || 'anonymous',
        userName: 'Anonymous',
      };
    }

    const isMe =
      isBot && Boolean(senderId) && (senderId === this._botUserId || senderId === this.appId);

    if (isBot) {
      const botName = isMe ? this._botDisplayName || 'Bot' : 'Bot';
      return {
        fullName: botName,
        isBot: true,
        isMe,
        userId: senderId || 'bot',
        userName: botName,
      };
    }

    const cachedName = senderId ? this.lookupCachedSenderName(senderId, chatId) : undefined;
    const displayName = cachedName || senderId || 'Unknown';
    const resolvedUserId = senderId || 'unknown';

    return {
      fullName: displayName,
      isBot: false,
      isMe: false,
      userId: resolvedUserId,
      userName: displayName,
    };
  }

  private harvestMentionNames(mentions?: readonly LarkWireMention[]): void {
    const now = Date.now();
    for (const mention of parseLarkMentions(mentions)) {
      if (!mention.openId || !mention.name) continue;
      if (this._botUserId && mention.openId === this._botUserId) continue;
      this.senderNameCache.set(
        mention.openId,
        { kind: 'name', name: mention.name },
        LarkAdapter.SENDER_NAME_TTL_MS,
        now,
      );
    }
  }

  private lookupCachedSenderName(openId: string, chatId?: string): string | undefined {
    const now = Date.now();
    const cached = this.senderNameCache.get(openId, now);
    if (cached?.kind === 'name') return cached.name;
    if (chatId) {
      const roster = this.chatRosterCache.get(chatId, now);
      const fromRoster = roster && !roster.denied ? roster.members.get(openId) : undefined;
      if (fromRoster) return fromRoster;
    }
    return undefined;
  }

  private recordLiveThreadMessage(
    larkThreadId?: string,
    messageId?: string,
    deleted?: boolean,
  ): void {
    if (deleted) return;
    const thread = larkThreadId?.trim();
    const msg = messageId?.trim();
    if (!thread || !msg) return;
    this.latestLiveThreadMessageCache.set(thread, msg, LarkAdapter.LATEST_THREAD_MESSAGE_TTL_MS);
  }

  private async parseRawEvent(
    message: LarkMessageBody,
    sender: { sender_id?: { open_id?: string }; sender_type: string },
    threadId: string,
    projected: ProjectedLarkMessage,
  ): Promise<Message<LarkRawMessage>> {
    this.recordLiveThreadMessage(message.thread_id, message.message_id, projected.deleted);
    const formatted = parseMarkdown(projected.text);

    const openId = sender.sender_id?.open_id ?? '';
    const isBot = sender.sender_type === 'bot' || sender.sender_type === 'app';
    const isMe = isBot && Boolean(openId) && openId === this._botUserId;

    let displayName: string;
    if (isBot) {
      if (isMe) {
        displayName = this._botDisplayName || openId;
      } else {
        displayName =
          (openId && this.resolveUserNameHook
            ? await this.resolveUserNameHook(openId, message.chat_id)
            : undefined) ||
          openId ||
          'Bot';
      }
    } else {
      displayName =
        (openId
          ? await this.resolveSenderName(openId, message.chat_id, projected.chatType)
          : undefined) || openId;
    }

    const author: Author = {
      fullName: displayName,
      isBot,
      isMe,
      userId: openId,
      userName: displayName,
    };

    // Metadata-only attachments — actual binary download happens later, on
    // demand, in the server-side `Feishu*Client.extractFiles`. See
    // `extractMediaMetadata` (top of file) for why we don't pre-download.
    const attachments = extractMediaMetadata(message);

    return new Message({
      attachments,
      author,
      formatted,
      id: message.message_id,
      isMention: projected.isBotMentioned,
      metadata: {
        dateSent: new Date(Number(message.create_time)),
        edited: false,
      },
      raw: message,
      text: projected.text,
      threadId,
    });
  }

  private async resolveSenderNamesBatch(
    openIds: ReadonlySet<string>,
    chatId?: string,
    chatType?: string,
  ): Promise<void> {
    if (openIds.size === 0) return;

    const now = Date.now();
    const unresolved = new Set<string>();
    for (const openId of openIds) {
      const cached = this.senderNameCache.get(openId, now);
      if (cached?.kind === 'name') continue;
      unresolved.add(openId);
    }
    if (unresolved.size === 0) return;

    // Always consult the cached/fetched group chat-member roster BEFORE
    // Contact `getUserInfo` whenever `chatId` is available on a non-P2P chat.
    const isGroupChat = Boolean(chatId) && chatType !== 'p2p';
    if (isGroupChat && chatId) {
      await this.populateChatRoster(chatId, unresolved);
    }

    const remaining: string[] = [];
    const afterRosterNow = Date.now();
    for (const openId of unresolved) {
      const cached = this.senderNameCache.get(openId, afterRosterNow);
      if (cached?.kind === 'name') continue;
      if (
        cached?.kind === 'out_of_scope' &&
        !this.resolveUserNameHook &&
        !this.resolveMemberNameHook
      ) {
        continue;
      }
      remaining.push(openId);
    }
    if (remaining.length === 0) return;

    const hasHooks = Boolean(this.resolveUserNameHook || this.resolveMemberNameHook);

    // Probe the first unresolved open_id before fanning out: if Contact lookup
    // trips 99991672 (app-wide permission denial), skip all remaining lookups
    // immediately (1 request total instead of up to 50).
    const [first, ...rest] = remaining;
    await this.resolveViaHooksOrContact(first, chatId);

    if (rest.length === 0) return;
    if (!hasHooks && Date.now() < this.contactPermissionDeniedUntil) return;

    let cursor = 0;
    const workerCount = Math.min(LarkAdapter.CONTACT_LOOKUP_CONCURRENCY, rest.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < rest.length) {
          const openId = rest[cursor++];
          if (!hasHooks && Date.now() < this.contactPermissionDeniedUntil) return;
          await this.resolveViaHooksOrContact(openId, chatId);
        }
      }),
    );
  }

  private async resolveSenderName(
    openId: string,
    chatId?: string,
    chatType?: string,
  ): Promise<string | undefined> {
    const now = Date.now();
    const cached = this.senderNameCache.get(openId, now);
    if (cached?.kind === 'name') return cached.name;

    const hookName = await this.resolveViaHooks(openId, chatId);
    if (hookName) return hookName;

    const isGroupChat = Boolean(chatId) && chatType !== 'p2p';
    if (isGroupChat && chatId) {
      await this.populateChatRoster(chatId, new Set([openId]));
      const fromRoster = this.senderNameCache.get(openId);
      if (fromRoster?.kind === 'name') return fromRoster.name;
    }

    return this.resolveContactName(openId);
  }

  private async resolveViaHooks(openId: string, chatId?: string): Promise<string | undefined> {
    if (this.resolveUserNameHook) {
      try {
        const name = await this.resolveUserNameHook(openId, chatId);
        if (name) {
          this.senderNameCache.set(openId, { kind: 'name', name }, LarkAdapter.SENDER_NAME_TTL_MS);
          return name;
        }
      } catch (error) {
        console.error('[adapter-lark] resolveUserName hook failed:', error);
      }
    }

    if (chatId && this.resolveMemberNameHook) {
      try {
        const name = await this.resolveMemberNameHook(chatId, openId);
        if (name) {
          this.senderNameCache.set(openId, { kind: 'name', name }, LarkAdapter.SENDER_NAME_TTL_MS);
          return name;
        }
      } catch (error) {
        console.error('[adapter-lark] resolveMemberName hook failed:', error);
      }
    }

    return undefined;
  }

  private async resolveViaHooksOrContact(
    openId: string,
    chatId?: string,
  ): Promise<string | undefined> {
    const hookName = await this.resolveViaHooks(openId, chatId);
    if (hookName) return hookName;
    return this.resolveContactName(openId);
  }

  private async resolveContactName(openId: string): Promise<string | undefined> {
    const now = Date.now();
    const cached = this.senderNameCache.get(openId, now);
    if (cached?.kind === 'name') return cached.name;
    if (cached?.kind === 'out_of_scope') return undefined;
    if (now < this.contactPermissionDeniedUntil) return undefined;

    try {
      const info = await this.api.getUserInfo(openId);
      if (info?.name) {
        this.senderNameCache.set(
          openId,
          { kind: 'name', name: info.name },
          LarkAdapter.SENDER_NAME_TTL_MS,
        );
        return info.name;
      }
    } catch (err) {
      const code = larkErrorCode(err);
      const msg = String(err);
      if (code === 99_991_672 || msg.includes('Access denied')) {
        this.contactPermissionDeniedUntil = Date.now() + LarkAdapter.SENDER_NAME_TTL_MS;
        console.warn(
          '[adapter-lark] contact user lookup paused for 10m: missing contact permission',
        );
      } else if (code === 41_050) {
        this.senderNameCache.set(openId, { kind: 'out_of_scope' }, LarkAdapter.SENDER_NAME_TTL_MS);
      }
    }

    return undefined;
  }

  private async populateChatRoster(
    chatId: string,
    neededOpenIds: ReadonlySet<string>,
  ): Promise<void> {
    if (neededOpenIds.size === 0 || typeof this.api.listChatMembers !== 'function') return;

    const copyMatchedToSenderCache = (roster: CachedChatRoster): Set<string> => {
      const now = Date.now();
      const remaining = new Set<string>();
      for (const openId of neededOpenIds) {
        const hit = this.senderNameCache.get(openId, now);
        if (hit?.kind === 'name') continue;
        const memberName = roster.members.get(openId);
        if (memberName) {
          this.senderNameCache.set(
            openId,
            { kind: 'name', name: memberName },
            LarkAdapter.SENDER_NAME_TTL_MS,
            now,
          );
        } else {
          remaining.add(openId);
        }
      }
      return remaining;
    };

    while (true) {
      const inflight = this.chatRosterInflight.get(chatId);
      if (inflight) {
        await inflight;
      }

      const current = this.chatRosterCache.get(chatId);
      if (current?.denied) return;

      const remaining = current ? copyMatchedToSenderCache(current) : neededOpenIds;
      if (remaining.size === 0) return;

      const canFetchMore =
        !current ||
        (current.hasMore &&
          current.fetchedPages < LarkAdapter.CHAT_ROSTER_MAX_PAGES &&
          Boolean(current.pageToken));
      if (!canFetchMore) return;

      if (this.chatRosterInflight.has(chatId)) continue;

      const previousPages = current?.fetchedPages ?? 0;
      const pageToken = current?.pageToken;
      const task = (async () => {
        const base: CachedChatRoster = current ?? {
          fetchedPages: 0,
          hasMore: false,
          members: new Map<string, string>(),
        };
        try {
          const page = await this.api.listChatMembers(chatId, {
            pageSize: LarkAdapter.CHAT_ROSTER_PAGE_SIZE,
            pageToken,
          });
          for (const item of page.items) {
            if (item?.member_id && item?.name) {
              base.members.set(item.member_id, item.name);
            }
          }
          base.fetchedPages += 1;
          base.hasMore = Boolean(page.hasMore && page.pageToken);
          base.pageToken = page.pageToken;
          this.chatRosterCache.set(chatId, base, LarkAdapter.SENDER_NAME_TTL_MS);
        } catch (err) {
          if (isLarkRosterPermissionError(err)) {
            this.chatRosterCache.set(
              chatId,
              {
                denied: true,
                fetchedPages: base.fetchedPages,
                hasMore: false,
                members: base.members,
              },
              LarkAdapter.SENDER_NAME_TTL_MS,
            );
          } else {
            console.error(`[adapter-lark] listChatMembers failed for chat=${chatId}:`, err);
          }
        } finally {
          this.chatRosterInflight.delete(chatId);
        }
      })();

      this.chatRosterInflight.set(chatId, task);
      await task;

      const after = this.chatRosterCache.get(chatId);
      if (!after) return;
      if (!after.denied) {
        copyMatchedToSenderCache(after);
      }
      if (after.denied || after.fetchedPages === previousPages) return;
    }
  }

  /**
   * Lark reactions are a named enum, not unicode — `toFeishuEmojiType` owns the
   * translation (and the reason it can't just be `String(emoji)`: passing a
   * unicode emoji through is a guaranteed `231001 reaction type is invalid`).
   * Returns undefined when there is no documented equivalent, so the caller can
   * skip the request instead of making one that cannot succeed.
   */
  private toEmojiType(emoji: EmojiValue | string): string | undefined {
    return toFeishuEmojiType(typeof emoji === 'string' ? emoji : String(emoji));
  }
}

/**
 * Factory function to create a LarkAdapter.
 */
export function createLarkAdapter(
  config: LarkAdapterConfig & { logger?: Logger; userName?: string },
): LarkAdapter {
  return new LarkAdapter(config);
}
