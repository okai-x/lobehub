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

import { LarkApiClient } from './api';
import { decryptLarkEvent } from './crypto';
import {
  deleteDocCommentReply,
  type DocCommentDeliveryMetadata,
  editDocCommentReply,
  encodeDocCommentThreadId,
  type LarkCommentReply,
  parseDocCommentEvent,
  postDocCommentReply,
  renderCommentReplyText,
  replyMentionsUser,
} from './docComment';
import { LarkFormatConverter } from './format-converter';
import { extractMediaMetadata } from './media';
import {
  type LarkWireMention,
  type LarkWireMessage,
  type ProjectedLarkMessage,
  projectLarkRestMessage,
  projectLarkWebhookMessage,
} from './messageProjection';
import { toFeishuEmojiType } from './reactionEmoji';
import { BoundedTtlCache, LarkSenderDirectory } from './senderDirectory';
import { decodeLarkThreadId, encodeLarkThreadId } from './threadId';
import { replyLarkText, selectLarkThreadReplyTarget } from './threadReply';
import type {
  LarkAdapterConfig,
  LarkMessageBody,
  LarkMessageEvent,
  LarkRawMessage,
  LarkThreadId,
  LarkWebhookPayload,
} from './types';

export { downloadMediaFromRawMessage, extractMediaMetadata } from './media';
export { decodeLarkThreadId, encodeLarkThreadId } from './threadId';

const commentTimestampMs = (ts?: number): number => {
  if (!ts || !Number.isFinite(ts)) return Date.now();
  return ts < 1e12 ? ts * 1000 : ts;
};

const syntheticDocCommentRaw = (
  fileToken: string,
  messageId: string,
  text: string,
  createTimeMs = Date.now(),
): LarkRawMessage => ({
  chat_id: fileToken,
  content: JSON.stringify({ text }),
  create_time: String(createTimeMs),
  message_id: messageId,
  message_type: 'doc_comment',
});

export class LarkAdapter implements Adapter<LarkThreadId, LarkRawMessage> {
  readonly name: string;
  private readonly appId: string;
  private readonly api: LarkApiClient;
  private readonly encryptKey?: string;
  private readonly verificationToken?: string;
  private readonly platform: 'lark' | 'feishu';
  private readonly formatConverter: LarkFormatConverter;
  private readonly resolveUserNameHook?: (
    openId: string,
    chatId?: string,
  ) => Promise<string | undefined>;
  private readonly senderDirectory: LarkSenderDirectory;
  private _userName: string;
  private _botDisplayName?: string;
  private _botUserId?: string;
  private botInfoInflight?: Promise<void>;
  private nextBotInfoRetryAt = 0;
  private chat!: ChatInstance;
  private logger!: Logger;
  private static readonly BOT_INFO_RETRY_COOLDOWN_MS = 30_000;
  private static readonly LATEST_THREAD_MESSAGE_MAX_ENTRIES = 500;
  private static readonly LATEST_THREAD_MESSAGE_TTL_MS = 30 * 60_000;
  private latestLiveThreadMessageCache = new BoundedTtlCache<string>(
    LarkAdapter.LATEST_THREAD_MESSAGE_MAX_ENTRIES,
  );
  private docCommentDeliveryCache = new BoundedTtlCache<Partial<DocCommentDeliveryMetadata>>(
    LarkAdapter.LATEST_THREAD_MESSAGE_MAX_ENTRIES,
  );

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
    this.resolveUserNameHook = config.resolveUserName;
    this.senderDirectory = new LarkSenderDirectory({
      api: this.api,
      getBotUserId: () => this._botUserId,
      resolveMemberName: config.resolveMemberName,
      resolveUserName: config.resolveUserName,
    });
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

    // Route supported events
    const eventType = body.header?.event_type;
    if (eventType === 'drive.notice.comment_add_v1') {
      return this.ingestDocCommentEvent(body.event, options);
    }
    if (eventType !== 'im.message.receive_v1') {
      return Response.json({ ok: true });
    }

    const event = body.event as LarkMessageEvent | undefined;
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
    if (decoded.kind === 'doc-comment') {
      const hint = this.docCommentDeliveryCache.get(threadId);
      const { messageId, meta } = await postDocCommentReply(this.api, decoded.ref, text, hint);
      this.docCommentDeliveryCache.set(threadId, meta, LarkAdapter.LATEST_THREAD_MESSAGE_TTL_MS);
      return {
        id: messageId,
        raw: syntheticDocCommentRaw(decoded.ref.fileToken, messageId, text),
        threadId,
      };
    }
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
    const decoded = this.decodeThreadId(threadId);
    const text = this.formatConverter.renderPostable(message);
    if (decoded.kind === 'doc-comment') {
      await editDocCommentReply(this.api, decoded.ref, messageId, text);
      return {
        id: messageId,
        raw: syntheticDocCommentRaw(decoded.ref.fileToken, messageId, text),
        threadId,
      };
    }
    const { raw } = await this.api.editMessage(messageId, text);

    return {
      id: messageId,
      raw: raw as LarkRawMessage,
      threadId,
    };
  }

  async deleteMessage(threadId: string, messageId: string): Promise<void> {
    const decoded = this.decodeThreadId(threadId);
    if (decoded.kind === 'doc-comment') {
      await deleteDocCommentReply(this.api, decoded.ref, messageId);
      return;
    }
    await this.api.deleteMessage(messageId);
  }

  async fetchMessages(
    threadId: string,
    options?: FetchOptions,
  ): Promise<FetchResult<LarkRawMessage>> {
    const decoded = this.decodeThreadId(threadId);
    if (decoded.kind === 'doc-comment') {
      return this.fetchDocCommentMessages(threadId, decoded.ref, options);
    }
    const { chatId, chatType, threadId: larkThreadId } = decoded;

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
      await this.senderDirectory.resolveBatch(humanOpenIds, chatId, chatType);
    }

    const messages = result.items.map((item: any) => this.parseMessage(item, threadId));
    if (!forward) messages.reverse();

    return {
      messages,
      nextCursor: result.hasMore ? result.pageToken : undefined,
    };
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const decoded = this.decodeThreadId(threadId);
    if (decoded.kind === 'doc-comment') {
      return {
        channelId: threadId,
        id: threadId,
        isDM: false,
        metadata: { ref: decoded.ref },
      };
    }
    const { chatId } = decoded;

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
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string,
  ): Promise<void> {
    if (this.decodeThreadId(threadId).kind === 'doc-comment') return;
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
    const decoded = this.decodeThreadId(threadId);
    if (decoded.kind === 'doc-comment') return false;
    const { chatId, chatType } = decoded;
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

  private async ingestDocCommentEvent(
    rawEvent: unknown,
    options?: WebhookOptions,
  ): Promise<Response> {
    const parsed = parseDocCommentEvent(rawEvent);
    if (!parsed) return Response.json({ ok: true });
    if (parsed.fromUserType === 'bot') return Response.json({ ok: true });

    if (!this._botUserId) {
      await this.loadBotInfo();
    }
    if (this._botUserId && parsed.fromOpenId === this._botUserId) {
      return Response.json({ ok: true });
    }

    let replies: LarkCommentReply[];
    try {
      replies = await this.api.listCommentReplies(parsed.ref);
    } catch (error) {
      this.logger?.warn?.(
        'Failed to list comment replies for %s:%s:%s: %s',
        parsed.ref.fileType,
        parsed.ref.fileToken,
        parsed.ref.commentId,
        String(error),
      );
      return Response.json({ ok: true });
    }

    const triggerReply = parsed.replyId
      ? (replies.find((reply) => reply.replyId === parsed.replyId) ?? replies.at(-1))
      : replies.at(-1);
    if (!triggerReply) return Response.json({ ok: true });

    if (this._botUserId && triggerReply.userId === this._botUserId) {
      return Response.json({ ok: true });
    }

    // `is_mentioned` is unreliable on Drive comment notices; check `person`
    // elements against our own open_id when known, falling back to `is_mentioned`.
    const mentioned = this._botUserId
      ? replyMentionsUser(triggerReply, this._botUserId)
      : parsed.isMentioned === true;
    if (!mentioned) return Response.json({ ok: true });

    const threadId = encodeDocCommentThreadId(this.platform, parsed.ref);
    const existingHint = this.docCommentDeliveryCache.get(threadId);
    this.docCommentDeliveryCache.set(
      threadId,
      { ...existingHint, mentionOpenId: parsed.fromOpenId },
      LarkAdapter.LATEST_THREAD_MESSAGE_TTL_MS,
    );

    const messageId = parsed.replyId || triggerReply.replyId || parsed.ref.commentId;
    const messageFactory = () =>
      this.buildDocCommentMessage(
        threadId,
        parsed.ref.fileToken,
        messageId,
        parsed.fromOpenId,
        triggerReply,
      );

    this.chat.processMessage(this, threadId, messageFactory, options);
    return Response.json({ ok: true });
  }

  private async buildDocCommentMessage(
    threadId: string,
    fileToken: string,
    messageId: string,
    authorOpenId: string,
    reply: LarkCommentReply,
  ): Promise<Message<LarkRawMessage>> {
    const openIds = new Set<string>();
    if (authorOpenId.startsWith('ou_')) openIds.add(authorOpenId);
    for (const el of reply.content.elements) {
      if (
        el.type === 'person' &&
        el.person.user_id &&
        el.person.user_id !== this._botUserId &&
        el.person.user_id.startsWith('ou_')
      ) {
        openIds.add(el.person.user_id);
      }
    }
    if (openIds.size > 0) {
      await this.senderDirectory.resolveBatch(openIds);
    }

    const text = renderCommentReplyText(reply, {
      resolveUserName: (id) => this.senderDirectory.lookupCached(id),
      stripUserId: this._botUserId,
    });
    const isMe = Boolean(this._botUserId && authorOpenId === this._botUserId);
    const displayName = isMe
      ? this._botDisplayName || 'Bot'
      : this.senderDirectory.lookupCached(authorOpenId) || authorOpenId || 'Unknown';
    const createTimeMs = commentTimestampMs(reply.createTime);

    return new Message({
      attachments: [],
      author: {
        fullName: displayName,
        isBot: isMe,
        isMe,
        userId: authorOpenId || 'unknown',
        userName: displayName,
      },
      formatted: parseMarkdown(text),
      id: messageId,
      isMention: true,
      metadata: {
        dateSent: new Date(createTimeMs),
        edited: false,
      },
      raw: syntheticDocCommentRaw(fileToken, messageId, text, createTimeMs),
      text,
      threadId,
    });
  }

  private async fetchDocCommentMessages(
    threadId: string,
    ref: {
      commentId: string;
      fileToken: string;
      fileType: 'doc' | 'docx' | 'sheet' | 'bitable' | 'slides' | 'file';
    },
    options?: FetchOptions,
  ): Promise<FetchResult<LarkRawMessage>> {
    const replies = await this.api.listCommentReplies(ref);
    const limit = options?.limit;
    const sliced =
      limit && replies.length > limit
        ? options?.direction === 'forward'
          ? replies.slice(0, limit)
          : replies.slice(-limit)
        : replies;

    const openIds = new Set<string>();
    for (const reply of sliced) {
      if (reply.userId?.startsWith('ou_') && reply.userId !== this._botUserId) {
        openIds.add(reply.userId);
      }
      for (const el of reply.content.elements) {
        if (
          el.type === 'person' &&
          el.person.user_id.startsWith('ou_') &&
          el.person.user_id !== this._botUserId
        ) {
          openIds.add(el.person.user_id);
        }
      }
    }
    if (openIds.size > 0) {
      await this.senderDirectory.resolveBatch(openIds);
    }

    const messages = sliced.map((reply) => {
      const authorId = reply.userId || 'unknown';
      const isMe = Boolean(this._botUserId && authorId === this._botUserId);
      const displayName = isMe
        ? this._botDisplayName || 'Bot'
        : this.senderDirectory.lookupCached(authorId) || authorId;
      const text = renderCommentReplyText(reply, {
        resolveUserName: (id) => this.senderDirectory.lookupCached(id),
      });
      const createTimeMs = commentTimestampMs(reply.createTime);
      return new Message({
        attachments: [],
        author: {
          fullName: displayName,
          isBot: isMe,
          isMe,
          userId: authorId,
          userName: displayName,
        },
        formatted: parseMarkdown(text),
        id: reply.replyId || ref.commentId,
        isMention: this._botUserId ? replyMentionsUser(reply, this._botUserId) : false,
        metadata: {
          dateSent: new Date(createTimeMs),
          edited: false,
        },
        raw: syntheticDocCommentRaw(
          ref.fileToken,
          reply.replyId || ref.commentId,
          text,
          createTimeMs,
        ),
        text,
        threadId,
      });
    });

    return { messages, nextCursor: undefined };
  }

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

    const cachedName = senderId ? this.senderDirectory.lookupCached(senderId, chatId) : undefined;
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
    this.senderDirectory.harvestMentions(mentions);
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

  private resolveSenderName(
    openId: string,
    chatId?: string,
    chatType?: string,
  ): Promise<string | undefined> {
    return this.senderDirectory.resolveOne(openId, chatId, chatType);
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
