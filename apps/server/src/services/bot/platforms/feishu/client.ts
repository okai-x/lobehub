import {
  createLarkAdapter,
  decodeLarkThreadId,
  deleteDocCommentReply,
  type DocCommentDeliveryMetadata,
  downloadMediaFromRawMessage,
  editDocCommentReply,
  LarkApiClient,
  type LarkDocCommentRef,
  type LarkRawMessage,
  postDocCommentReply,
  projectLarkRestMessage,
  replyLarkText,
  resolveLarkThreadReplyTarget,
  selectLarkThreadReplyTarget,
  toFeishuEmojiType,
} from '@lobechat/chat-adapter-feishu';
import type { BotDocumentCommentContext } from '@lobechat/prompts';
import type { Chat as ChatBot, Message } from 'chat';
import debug from 'debug';

import type { LobeChatDatabase } from '@/database/type';
import { appEnv } from '@/envs/app';
import type { AttachmentSource } from '@/server/services/aiAgent/ingestAttachment';
import {
  BOT_RUNTIME_STATUSES,
  getRuntimeStatusErrorMessage,
  updateBotRuntimeStatus,
} from '@/server/services/gateway/runtimeStatus';

import { getOriginMessageId } from '../../mergeMessages';
import { renderWorkingPlaceholder } from '../../replyTemplate';
import { summarizeAttachmentFailures, warnAttachmentFailures } from '../attachmentDelivery';
import type { BotReplyLocale } from '../const';
import { stripMarkdown } from '../stripMarkdown';
import {
  type BotCredentialErrorCode,
  type BotPlatformRuntimeContext,
  type BotProviderConfig,
  ClientFactory,
  type InboundConversationContextParams,
  type InboundConversationContextResult,
  messengerContentText,
  type PlatformClient,
  type PlatformMessenger,
  type UsageStats,
  type ValidationError,
  type ValidationResult,
} from '../types';
import { formatUsageStats } from '../utils';
import { isSoloBotChat } from './chatComposition';
import { fetchFeishuConversationContext } from './conversationContext';
import { resolveDocCommentFileUrl } from './docCommentFileUrl';
import { FeishuWSConnection } from './gateway';
import { resolveFeishuSenderAuthor } from './identityDirectory';
import { readReactionIds, writeReactionIds } from './reactionTracker';
import { parseExtraScopes, readFeishuScopes, scopeWarnings } from './scopes';
import { sendFeishuAttachments } from './sendAttachments';

const log = debug('bot-platform:feishu:client');

const CONNECTED_STATUS_TTL_BUFFER_MS = 60 * 1000;
const DEFAULT_DURATION_MS = 8 * 60 * 60 * 1000; // 8 hours

export interface GatewayListenerOptions {
  durationMs?: number;
  waitUntil?: (task: Promise<any>) => void;
}

function extractChatId(platformThreadId: string): string {
  // Delegate to the adapter's shared decoder so this stays in sync with the
  // threadId format. New format is `lark:p2p:oc_xxx` / `lark:group:oc_xxx`,
  // legacy is `lark:oc_xxx` — naive `split(':')[1]` would return `'p2p'` /
  // `'group'` for the new format and break outbound API calls.
  return decodeLarkThreadId(platformThreadId).chatId;
}

/** Resolve the Lark/Feishu domain from the platform id. */
function resolveDomain(platform: string): 'lark' | 'feishu' {
  return platform === 'lark' ? 'lark' : 'feishu';
}

// ---------- Shared runtime operations ----------

/**
 * Reaction removal is the one step nothing retries for us: the bridge and the
 * queue callback both drop their own reaction state after the final clear,
 * whether or not it succeeded. So a transient Feishu/network failure here is
 * retried in place before the leftover id is handed back to the tracker.
 */
const REMOVE_REACTION_ATTEMPTS = 3;
const REMOVE_REACTION_RETRY_DELAY_MS = 250;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Remove one reaction, retrying transient failures. Resolves whether it is gone. */
async function removeReactionWithRetry(
  api: LarkApiClient,
  messageId: string,
  reactionId: string,
): Promise<boolean> {
  for (let attempt = 1; attempt <= REMOVE_REACTION_ATTEMPTS; attempt++) {
    try {
      await api.removeReaction(messageId, reactionId);
      return true;
    } catch (error) {
      log('removeReaction %s on %s failed (attempt %d): %O', reactionId, messageId, attempt, error);
      if (attempt < REMOVE_REACTION_ATTEMPTS) await sleep(REMOVE_REACTION_RETRY_DELAY_MS * attempt);
    }
  }
  return false;
}

/** Remove every tracked reaction; returns the ids that could not be removed. */
async function removeTrackedReactions(
  api: LarkApiClient,
  messageId: string,
  reactionIds: string[],
): Promise<string[]> {
  const leftovers: string[] = [];
  for (const reactionId of reactionIds) {
    if (!(await removeReactionWithRetry(api, messageId, reactionId))) leftovers.push(reactionId);
  }
  return leftovers;
}

const reactionCleanupError = (messageId: string, leftovers: string[]) =>
  new Error(
    `Feishu could not remove ${leftovers.length} bot reaction(s) on ${messageId}; ids kept for a later cleanup`,
  );

function originTriggerMessageId(messageId?: string): string | undefined {
  const trimmed = messageId?.trim();
  if (!trimmed) return undefined;
  return getOriginMessageId({ id: trimmed }).trim() || undefined;
}

async function docCommentContextFor(
  api: LarkApiClient,
  domain: 'lark' | 'feishu',
  platformThreadId: string,
): Promise<BotDocumentCommentContext | undefined> {
  const decoded = decodeLarkThreadId(platformThreadId, domain);
  if (decoded.kind !== 'doc-comment') return undefined;
  const fileUrl = await resolveDocCommentFileUrl(api, domain, decoded.ref);
  return {
    fileToken: decoded.ref.fileToken,
    fileType: decoded.ref.fileType,
    fileUrl,
  };
}

function progressPlaceholderFor(
  domain: 'lark' | 'feishu',
  platformThreadId: string,
  replyLocale: BotReplyLocale,
): string | undefined {
  if (decodeLarkThreadId(platformThreadId, domain).kind !== 'doc-comment') return undefined;
  return renderWorkingPlaceholder(replyLocale);
}

function createDocCommentMessenger(api: LarkApiClient, ref: LarkDocCommentRef): PlatformMessenger {
  let cachedMeta: DocCommentDeliveryMetadata | undefined;
  return {
    createMessage: async (content) => {
      const text = messengerContentText(content);
      if (!text.trim()) return undefined;
      const result = await postDocCommentReply(api, ref, text, cachedMeta);
      cachedMeta = result.meta;
      if (result.messageIds.length > 0) {
        return { messageId: result.messageId, messageIds: result.messageIds };
      }
    },
    deleteMessage: async (messageId) => {
      await deleteDocCommentReply(api, ref, messageId);
    },
    editMessage: async (messageId, content) => {
      const text = messengerContentText(content);
      if (!text.trim()) return { messageId, messageIds: [messageId] };
      const result = await editDocCommentReply(api, ref, messageId, text);
      return { messageId: result.messageId, messageIds: result.messageIds };
    },
    // Cloud document comments do not support emoji reactions.
    removeReaction: async () => {},
  };
}

function createMessenger(
  config: BotProviderConfig,
  domain: 'lark' | 'feishu',
  platformThreadId: string,
  options?: { triggerMessageId?: string },
): PlatformMessenger {
  const api = new LarkApiClient(config.applicationId, config.credentials.appSecret, domain);
  const decoded = decodeLarkThreadId(platformThreadId, domain);
  if (decoded.kind === 'doc-comment') {
    return createDocCommentMessenger(api, decoded.ref);
  }
  const chatId = decoded.chatId;
  const replyTarget = selectLarkThreadReplyTarget({
    rootMessageId: decoded.rootMessageId,
    threadId: decoded.threadId,
    triggerMessageId: originTriggerMessageId(options?.triggerMessageId),
  });
  const { applicationId, platform } = config;
  return {
    // Feishu takes a named `emoji_type`, never unicode — see `./reactionEmoji`.
    // An unmapped emoji is skipped rather than passed through: the API would
    // reject it with `231001` and the failure would only surface in logs.
    addReaction: async (messageId, emoji) => {
      const emojiType = toFeishuEmojiType(emoji);
      if (!emojiType) {
        log('addReaction: no Feishu emoji_type for %s, skipping', emoji);
        return;
      }
      const tracked = await readReactionIds(platform, applicationId, messageId);
      const { reactionId } = await api.addReaction(messageId, emojiType);
      await writeReactionIds(platform, applicationId, messageId, [...tracked, reactionId]);
    },
    createMessage: async (content) => {
      const text = messengerContentText(content);
      const attachments = typeof content === 'string' ? undefined : content.attachments;
      const hasText = Boolean(text.trim());
      const hasAttachments = Boolean(attachments?.length);
      const resolvedReplyTarget =
        replyTarget && (hasText || hasAttachments)
          ? await resolveLarkThreadReplyTarget(api, replyTarget)
          : replyTarget;
      const deliveredIds: string[] = [];
      if (hasText) {
        const sentText = resolvedReplyTarget
          ? await replyLarkText(api, resolvedReplyTarget, text)
          : await api.sendMessage(chatId, text);
        if (sentText?.messageId) deliveredIds.push(sentText.messageId);
      }
      if (hasAttachments) {
        const sent = await sendFeishuAttachments(api, chatId, attachments!, resolvedReplyTarget);
        warnAttachmentFailures(`bot-platform:${platform}:reply`, sent.failures);
        if (sent.messageIds?.length) deliveredIds.push(...sent.messageIds);
        if (!hasText && sent.delivered === 0) {
          throw new Error(
            `Failed to deliver ${attachments!.length} attachment(s): ${summarizeAttachmentFailures(sent.failures)}`,
          );
        }
      }
      if (deliveredIds.length > 0) {
        return { messageId: deliveredIds[0], messageIds: deliveredIds };
      }
    },
    deleteMessage: async (messageId) => {
      if (typeof api.deleteMessage === 'function') {
        await api.deleteMessage(messageId);
      }
    },
    editMessage: async (messageId, content) => {
      const text = messengerContentText(content);
      const attachments = typeof content === 'string' ? undefined : content.attachments;
      const hasText = Boolean(text.trim());
      const hasAttachments = Boolean(attachments?.length);
      if (hasText || !hasAttachments) {
        await api.editMessage(messageId, text);
        const deliveredIds: string[] = messageId ? [messageId] : [];
        if (hasAttachments) {
          const sent = await sendFeishuAttachments(api, chatId, attachments!, replyTarget);
          warnAttachmentFailures(`bot-platform:${platform}:reply`, sent.failures);
          if (sent.messageIds?.length) deliveredIds.push(...sent.messageIds);
        }
        if (deliveredIds.length > 0) {
          return { messageId: deliveredIds[0], messageIds: deliveredIds };
        }
        return;
      }

      // Attachment-only turn: deliver media BEFORE removing the progress placeholder,
      // and throw if zero attachments landed so the caller does not mark delivery complete.
      const sent = await sendFeishuAttachments(api, chatId, attachments!, replyTarget);
      warnAttachmentFailures(`bot-platform:${platform}:reply`, sent.failures);
      if (sent.delivered === 0) {
        throw new Error(
          `Failed to deliver ${attachments!.length} attachment(s): ${summarizeAttachmentFailures(sent.failures)}`,
        );
      }
      if (typeof api.deleteMessage === 'function') {
        await api.deleteMessage(messageId).catch((error) => {
          console.error(
            `[bot-platform:${platform}:client] failed to remove placeholder message ${messageId} after sending attachments:`,
            error,
          );
        });
      }
      if (sent.messageIds?.length) {
        return { messageId: sent.messageIds[0], messageIds: sent.messageIds };
      }
    },
    // Feishu's delete endpoint is keyed by `reaction_id` (protocol-spec §5.2),
    // which only `./reactionTracker` remembers. Without a tracked id there is
    // nothing to delete — that reaction was placed by someone else, or by a run
    // whose key has expired.
    removeReaction: async (messageId) => {
      const tracked = await readReactionIds(platform, applicationId, messageId);
      if (tracked.length === 0) return;
      const leftovers = await removeTrackedReactions(api, messageId, tracked);
      await writeReactionIds(platform, applicationId, messageId, leftovers);
      if (leftovers.length > 0) throw reactionCleanupError(messageId, leftovers);
    },
    replaceReaction: async (messageId, prevEmoji, nextEmoji) => {
      // Compare the MAPPED values, not the unicode: several bridge emoji can
      // resolve to the same `emoji_type`, and re-placing one that is already
      // there would swap a live reaction for an identical one.
      const next = toFeishuEmojiType(nextEmoji);
      if (next && next === toFeishuEmojiType(prevEmoji)) return;

      // Everything the bot has placed on this message so far — normally one
      // id, more if an earlier cleanup failed. Read BEFORE adding: if the add
      // throws, the tracker still names the old reaction and the next swap
      // retries the cleanup instead of leaking it.
      const tracked = await readReactionIds(platform, applicationId, messageId);

      // Add before remove, per the PlatformMessenger contract: the user should
      // see at least one bot reaction throughout the transition. Track the new
      // id alongside the old ones straight away, so nothing is orphaned if the
      // removal below fails. A null `nextEmoji` is the final clear — remove only.
      let placed: string | undefined;
      if (next) {
        const { reactionId } = await api.addReaction(messageId, next);
        placed = reactionId;
        await writeReactionIds(platform, applicationId, messageId, [...tracked, reactionId]);
      }

      // Whatever could not be removed stays tracked, so a later swap or clear
      // can still take it back instead of it living on the message forever;
      // the tracker entry disappears only once the remote state is really clean.
      const leftovers = await removeTrackedReactions(api, messageId, tracked);
      await writeReactionIds(
        platform,
        applicationId,
        messageId,
        placed ? [...leftovers, placed] : leftovers,
      );
      if (leftovers.length > 0) throw reactionCleanupError(messageId, leftovers);
    },
  };
}

/**
 * Resolve attachments on an inbound Feishu/Lark message into
 * `AttachmentSource[]`. Shared by both webhook and websocket clients.
 *
 * Why we re-download instead of trusting the in-message buffer or fetchData:
 * the chat-adapter-feishu used to set `fetchData` (sync `parseMessage` path)
 * or `buffer` (async `parseRawEvent` path) on attachments, but
 * `Message.toJSON` strips both whenever the message is enqueued (debounce
 * always; queue when busy). So whenever a message round-trips through the
 * queue, the in-memory data is gone and we have to re-fetch via the Lark
 * resource API ourselves. After the adapter refactor, attachments are now
 * metadata-only at parse time and `extractFiles` is the sole download path.
 *
 * The original `LarkRawMessage` (with `message_id` + `content` JSON
 * carrying `image_key` / `file_key` / etc.) IS preserved in `message.raw`
 * because `toJSON` keeps it intact. We hand that and a `LarkApiClient` to
 * the package-exported `downloadMediaFromRawMessage` helper.
 */
interface FeishuExtractIdentityContext {
  applicationId: string;
  callerAgentId?: string | null;
  db?: LobeChatDatabase;
  platform: 'feishu' | 'lark';
  userId?: string;
  workspaceId?: string | null;
}

async function feishuExtractFiles(
  api: LarkApiClient,
  message: Message,
  identity: FeishuExtractIdentityContext,
): Promise<AttachmentSource[] | undefined> {
  const raw = (message as any).raw as LarkRawMessage | undefined;
  if (!raw || raw.message_type === 'doc_comment') return undefined;

  log('extractFiles: msgId=%s, message_type=%s', (message as any).id, raw.message_type);

  const warn = (message: string, ...args: unknown[]) =>
    console.error(`[bot-platform:feishu:client] ${message}`, ...args);

  const attachments = await downloadMediaFromRawMessage(api, raw, { warn });

  const quoted = await resolveFeishuQuotedMessage(api, raw, identity, warn);
  if (quoted) {
    // Hand the quoted text to `formatPrompt` through the same
    // `raw.referenced_message` shape Discord's payload carries natively, so
    // the model sees `<referenced_message sender="…">` for Feishu replies too.
    // `raw` is the object `formatPrompt` reads a moment later in the bridge.
    if (quoted.text) {
      (
        raw as LarkRawMessage & {
          referenced_message?: { author: { username: string }; content: string };
        }
      ).referenced_message = {
        author: { username: quoted.senderName },
        content: quoted.text,
      };
    }
    attachments.push(...quoted.attachments);
  }

  if (attachments.length === 0) {
    log('extractFiles: no media items resolved for msgId=%s', (message as any).id);
    return undefined;
  }

  log(
    'extractFiles: resolved %d media item(s) for msgId=%s',
    attachments.length,
    (message as any).id,
  );

  return attachments.map((att: any) => ({
    buffer: att.buffer,
    mimeType: att.mimeType,
    name: att.name,
    size: att.size,
  }));
}

interface FeishuQuotedMessage {
  attachments: Awaited<ReturnType<typeof downloadMediaFromRawMessage>>;
  senderName: string;
  text: string;
}

/**
 * Resolve the message a Feishu reply quotes.
 *
 * A reply event only carries `parent_id`; the quoted message's body never
 * rides along. Without this, "@bot put this customer into the pipeline sheet"
 * while quoting a PDF reaches the model as the bare sentence — the PDF is
 * lost. Fetch the parent via `GET /im/v1/messages/:id`, normalize the history
 * row (`msg_type` / `body.content`) into the receive-event shape, and reuse
 * the regular download path. The resource API is keyed by the message that
 * owns the file, so the download uses the parent's `message_id`.
 *
 * Best-effort: a parent the app cannot read (permission, recalled, network)
 * is logged and skipped so the reply itself still goes through.
 */
async function resolveFeishuQuotedMessage(
  api: LarkApiClient,
  raw: LarkRawMessage,
  identity: FeishuExtractIdentityContext,
  warn: (message: string, ...args: unknown[]) => void,
): Promise<FeishuQuotedMessage | undefined> {
  const parentId = raw.parent_id;
  if (!parentId) return undefined;

  let item: any;
  try {
    const data = await api.getMessage(parentId);
    item = data?.items?.[0] ?? (data?.message_id ? data : undefined);
  } catch (error) {
    warn('Failed to fetch quoted message %s for message %s: %s', parentId, raw.message_id, error);
    return undefined;
  }

  if (!item || item.deleted) {
    log('extractFiles: quoted message %s is missing or recalled, skipping', parentId);
    return undefined;
  }

  const projected = projectLarkRestMessage(item, { defaultChatId: raw.chat_id });
  const parentRaw: LarkRawMessage = {
    ...projected.rawMessage,
    create_time: item.create_time ?? raw.create_time,
    message_id: item.message_id ?? parentId,
  };

  const [attachments, author] = await Promise.all([
    downloadMediaFromRawMessage(api, parentRaw, { warn }),
    resolveFeishuSenderAuthor(
      item.sender,
      {
        api,
        applicationId: identity.applicationId,
        callerAgentId: identity.callerAgentId,
        chatId: projected.chatId || raw.chat_id,
        db: identity.db,
        platform: identity.platform,
        userId: identity.userId,
        workspaceId: identity.workspaceId,
      },
      item.mentions,
    ),
  ]);

  log(
    'extractFiles: quoted message %s (%s) resolved: text=%d chars, media=%d',
    parentId,
    projected.messageType,
    projected.text.length,
    attachments.length,
  );

  return {
    attachments,
    senderName: author.name,
    text: projected.text,
  };
}

// ---------- Webhook Client (existing behavior) ----------

class FeishuWebhookClient implements PlatformClient {
  readonly id: string;
  readonly applicationId: string;
  /** No reply threads here (a topic reply is not wired), but the bot still decides its acknowledgement. */
  readonly decidesReplyOpening = true;

  private config: BotProviderConfig;
  private context: BotPlatformRuntimeContext;
  private domain: 'lark' | 'feishu';
  /** Lazy-cached LarkApiClient — keeps the tenant token cache hot across calls. */
  private _api?: LarkApiClient;

  constructor(config: BotProviderConfig, context: BotPlatformRuntimeContext) {
    this.config = config;
    this.context = context;
    this.id = config.platform;
    this.applicationId = config.applicationId;
    this.domain = resolveDomain(config.platform);
  }

  private get api(): LarkApiClient {
    if (!this._api) {
      this._api = new LarkApiClient(
        this.config.applicationId,
        this.config.credentials.appSecret,
        this.domain,
      );
    }
    return this._api;
  }

  async start(): Promise<void> {
    log('Starting FeishuClient (webhook) appId=%s domain=%s', this.applicationId, this.domain);
    await updateBotRuntimeStatus({
      applicationId: this.applicationId,
      platform: this.id,
      status: BOT_RUNTIME_STATUSES.starting,
    });

    try {
      const api = new LarkApiClient(
        this.config.applicationId,
        this.config.credentials.appSecret,
        this.domain,
      );
      await api.getTenantAccessToken();

      await updateBotRuntimeStatus({
        applicationId: this.applicationId,
        platform: this.id,
        status: BOT_RUNTIME_STATUSES.connected,
      });

      log('FeishuClient (webhook) appId=%s credentials verified', this.applicationId);
    } catch (error) {
      await updateBotRuntimeStatus({
        applicationId: this.applicationId,
        errorMessage: getRuntimeStatusErrorMessage(error),
        platform: this.id,
        status: BOT_RUNTIME_STATUSES.failed,
      });
      throw error;
    }
  }

  async stop(): Promise<void> {
    log('Stopping FeishuClient (webhook) appId=%s', this.applicationId);
    await updateBotRuntimeStatus({
      applicationId: this.applicationId,
      platform: this.id,
      status: BOT_RUNTIME_STATUSES.disconnected,
    });
  }

  createAdapter(): Record<string, any> {
    return {
      [this.config.platform]: createLarkAdapter({
        appId: this.config.applicationId,
        appSecret: this.config.credentials.appSecret,
        encryptKey: this.config.credentials.encryptKey,
        platform: this.domain,
        verificationToken: this.config.credentials.verificationToken,
      }),
    };
  }

  getMessenger(
    platformThreadId: string,
    options?: { triggerMessageId?: string },
  ): PlatformMessenger {
    return createMessenger(this.config, this.domain, platformThreadId, options);
  }

  async extractFiles(message: Message): Promise<AttachmentSource[] | undefined> {
    return feishuExtractFiles(this.api, message, {
      applicationId: this.applicationId,
      callerAgentId: this.context.agentId,
      db: this.context.db,
      platform: this.domain,
      userId: this.context.userId,
      workspaceId: this.context.workspaceId,
    });
  }

  async fetchConversationContext(
    params: InboundConversationContextParams,
  ): Promise<InboundConversationContextResult> {
    return fetchFeishuConversationContext(
      { api: this.api, applicationId: this.applicationId, platform: this.domain },
      {
        ...params,
        callerAgentId: params.callerAgentId ?? this.context.agentId,
        db: params.db ?? this.context.db,
        userId: params.userId ?? this.context.userId,
        workspaceId:
          params.workspaceId !== undefined ? params.workspaceId : this.context.workspaceId,
      },
    );
  }

  documentCommentContext(platformThreadId: string): Promise<BotDocumentCommentContext | undefined> {
    return docCommentContextFor(this.api, this.domain, platformThreadId);
  }

  extractChatId(platformThreadId: string): string {
    return extractChatId(platformThreadId);
  }

  extractConversationId(platformThreadId: string): string | undefined {
    const decoded = decodeLarkThreadId(platformThreadId, this.domain);
    if (decoded.kind === 'doc-comment') return undefined;
    return decoded.chatId;
  }

  /**
   * A Feishu group holding exactly one user and one bot is this bot's private
   * conversation — see `./chatComposition`. Anything else stays mention-only.
   */
  async isSoloBotConversation(platformThreadId: string): Promise<boolean> {
    const decoded = decodeLarkThreadId(platformThreadId, this.domain);
    if (decoded.kind === 'doc-comment') return false;
    return isSoloBotChat(this.api, this.config.applicationId, decoded.chatId);
  }

  formatMarkdown(markdown: string): string {
    return stripMarkdown(markdown);
  }

  formatReply(body: string, stats?: UsageStats): string {
    if (!stats || !this.config.settings?.showUsageStats) return body;
    return `${body}\n\n${formatUsageStats(stats)}`;
  }

  parseMessageId(compositeId: string): string {
    return compositeId;
  }

  progressPlaceholder(platformThreadId: string, replyLocale: BotReplyLocale): string | undefined {
    return progressPlaceholderFor(this.domain, platformThreadId, replyLocale);
  }

  shouldExpireIdleTopic(platformThreadId: string): boolean {
    const decoded = decodeLarkThreadId(platformThreadId, this.domain);
    if (decoded.kind === 'doc-comment') return false;
    return !decoded.threadId;
  }
}

// ---------- WebSocket Client (persistent, using Lark SDK WSClient) ----------

class FeishuWSClientImpl implements PlatformClient {
  readonly id: string;
  readonly applicationId: string;
  /** No reply threads here (a topic reply is not wired), but the bot still decides its acknowledgement. */
  readonly decidesReplyOpening = true;

  private config: BotProviderConfig;
  private context: BotPlatformRuntimeContext;
  private domain: 'lark' | 'feishu';
  private gateway: FeishuWSConnection | null = null;
  private bot: ChatBot<any> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** Lazy-cached LarkApiClient — keeps the tenant token cache hot across calls. */
  private _api?: LarkApiClient;

  constructor(config: BotProviderConfig, context: BotPlatformRuntimeContext) {
    this.config = config;
    this.context = context;
    this.id = config.platform;
    this.applicationId = config.applicationId;
    this.domain = resolveDomain(config.platform);
  }

  private get api(): LarkApiClient {
    if (!this._api) {
      this._api = new LarkApiClient(
        this.config.applicationId,
        this.config.credentials.appSecret,
        this.domain,
      );
    }
    return this._api;
  }

  async start(options?: GatewayListenerOptions): Promise<void> {
    log('Starting FeishuClient (ws) appId=%s domain=%s', this.applicationId, this.domain);

    this.stopped = false;
    const durationMs = options?.durationMs ?? DEFAULT_DURATION_MS;
    const runtimeStatusTtlMs = durationMs + CONNECTED_STATUS_TTL_BUFFER_MS;
    await updateBotRuntimeStatus(
      {
        applicationId: this.applicationId,
        platform: this.id,
        status: BOT_RUNTIME_STATUSES.starting,
      },
      { redisClient: this.context.redisClient as any, ttlMs: runtimeStatusTtlMs },
    );

    try {
      if (this.bot) {
        await this.bot.shutdown().catch(() => {});
        this.bot = null;
      }

      const adapter = createLarkAdapter({
        appId: this.config.applicationId,
        appSecret: this.config.credentials.appSecret,
        encryptKey: this.config.credentials.encryptKey,
        platform: this.domain,
        verificationToken: this.config.credentials.verificationToken,
      });

      const { Chat, ConsoleLogger } = await import('chat');

      const chatConfig: any = {
        adapters: { [this.config.platform]: adapter },
        userName: `lobehub-gateway-${this.applicationId}`,
      };

      if (this.context.redisClient) {
        const { createIoRedisState } = await import('@chat-adapter/state-ioredis');
        chatConfig.state = createIoRedisState({
          client: this.context.redisClient as any,
          logger: new ConsoleLogger(),
        });
      }

      const bot = new Chat(chatConfig);
      this.bot = bot;
      await bot.initialize();

      const baseUrl = (appEnv.INTERNAL_APP_URL ?? appEnv.APP_URL).trim().replace(/\/+$/, '');
      const webhookUrl = `${baseUrl}/api/agent/webhooks/${this.config.platform}/${this.applicationId}`;

      this.gateway = new FeishuWSConnection({
        appId: this.config.applicationId,
        appSecret: this.config.credentials.appSecret,
        domain: this.domain,
        verificationToken: this.config.credentials.verificationToken,
        webhookUrl,
      });

      await this.gateway.start();

      if (!options) {
        this.refreshTimer = setTimeout(() => {
          if (this.stopped) return;

          log(
            'FeishuClient appId=%s duration elapsed (%dh), refreshing...',
            this.applicationId,
            durationMs / 3_600_000,
          );
          this.gateway?.close();
          this.start().catch((err) => {
            log('Failed to refresh FeishuClient appId=%s: %O', this.applicationId, err);
          });
        }, durationMs);
      }

      await updateBotRuntimeStatus(
        {
          applicationId: this.applicationId,
          platform: this.id,
          status: BOT_RUNTIME_STATUSES.connected,
        },
        { redisClient: this.context.redisClient as any, ttlMs: runtimeStatusTtlMs },
      );

      log('FeishuClient (ws) appId=%s started', this.applicationId);
    } catch (error) {
      await updateBotRuntimeStatus(
        {
          applicationId: this.applicationId,
          errorMessage: getRuntimeStatusErrorMessage(error),
          platform: this.id,
          status: BOT_RUNTIME_STATUSES.failed,
        },
        { redisClient: this.context.redisClient as any, ttlMs: runtimeStatusTtlMs },
      );
      throw error;
    }
  }

  async stop(): Promise<void> {
    log('Stopping FeishuClient (ws) appId=%s', this.applicationId);
    this.stopped = true;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.gateway?.close();
    this.gateway = null;
    if (this.bot) {
      await this.bot.shutdown().catch(() => {});
      this.bot = null;
    }
    await updateBotRuntimeStatus(
      {
        applicationId: this.applicationId,
        platform: this.id,
        status: BOT_RUNTIME_STATUSES.disconnected,
      },
      { redisClient: this.context.redisClient as any },
    );
  }

  createAdapter(): Record<string, any> {
    return {
      [this.config.platform]: createLarkAdapter({
        appId: this.config.applicationId,
        appSecret: this.config.credentials.appSecret,
        encryptKey: this.config.credentials.encryptKey,
        platform: this.domain,
        verificationToken: this.config.credentials.verificationToken,
      }),
    };
  }

  getMessenger(
    platformThreadId: string,
    options?: { triggerMessageId?: string },
  ): PlatformMessenger {
    return createMessenger(this.config, this.domain, platformThreadId, options);
  }

  async extractFiles(message: Message): Promise<AttachmentSource[] | undefined> {
    return feishuExtractFiles(this.api, message, {
      applicationId: this.applicationId,
      callerAgentId: this.context.agentId,
      db: this.context.db,
      platform: this.domain,
      userId: this.context.userId,
      workspaceId: this.context.workspaceId,
    });
  }

  async fetchConversationContext(
    params: InboundConversationContextParams,
  ): Promise<InboundConversationContextResult> {
    return fetchFeishuConversationContext(
      { api: this.api, applicationId: this.applicationId, platform: this.domain },
      {
        ...params,
        callerAgentId: params.callerAgentId ?? this.context.agentId,
        db: params.db ?? this.context.db,
        userId: params.userId ?? this.context.userId,
        workspaceId:
          params.workspaceId !== undefined ? params.workspaceId : this.context.workspaceId,
      },
    );
  }

  documentCommentContext(platformThreadId: string): Promise<BotDocumentCommentContext | undefined> {
    return docCommentContextFor(this.api, this.domain, platformThreadId);
  }

  extractChatId(platformThreadId: string): string {
    return extractChatId(platformThreadId);
  }

  extractConversationId(platformThreadId: string): string | undefined {
    const decoded = decodeLarkThreadId(platformThreadId, this.domain);
    if (decoded.kind === 'doc-comment') return undefined;
    return decoded.chatId;
  }

  /**
   * A Feishu group holding exactly one user and one bot is this bot's private
   * conversation — see `./chatComposition`. Anything else stays mention-only.
   */
  async isSoloBotConversation(platformThreadId: string): Promise<boolean> {
    const decoded = decodeLarkThreadId(platformThreadId, this.domain);
    if (decoded.kind === 'doc-comment') return false;
    return isSoloBotChat(this.api, this.config.applicationId, decoded.chatId);
  }

  formatMarkdown(markdown: string): string {
    return stripMarkdown(markdown);
  }

  formatReply(body: string, stats?: UsageStats): string {
    if (!stats || !this.config.settings?.showUsageStats) return body;
    return `${body}\n\n${formatUsageStats(stats)}`;
  }

  parseMessageId(compositeId: string): string {
    return compositeId;
  }

  progressPlaceholder(platformThreadId: string, replyLocale: BotReplyLocale): string | undefined {
    return progressPlaceholderFor(this.domain, platformThreadId, replyLocale);
  }

  shouldExpireIdleTopic(platformThreadId: string): boolean {
    const decoded = decodeLarkThreadId(platformThreadId, this.domain);
    if (decoded.kind === 'doc-comment') return false;
    return !decoded.threadId;
  }
}

// ---------- Credential error classification ----------

/**
 * Feishu / Lark open-platform error codes that `tenant_access_token/internal`
 * returns for bad app credentials, grouped by what the operator has to do.
 *
 * @see https://open.feishu.cn/document/server-docs/api-call-guide/generic-error-code
 */
const LARK_AUTH_ERROR_CODES: Record<string, BotCredentialErrorCode> = {
  // wrong / mismatched app_id + app_secret
  10003: 'invalid_credentials', // invalid param
  10015: 'invalid_credentials', // wrong app secret
  20002: 'invalid_credentials', // app_id and app_secret did not match
  // the app itself is unusable: disabled, uninstalled, IP restricted
  10005: 'permission_denied', // app id unauthorized
  10014: 'permission_denied', // app unauthorized (disabled)
  99991401: 'permission_denied', // ip denied by app setting
  99991673: 'permission_denied', // unauthorized app
  // the app does not exist under this domain (feishu vs lark included)
  11209: 'application_not_found', // app not exist
  // platform throttling / quota
  2200: 'rate_limited', // internal error caused by frequent calls
  99991400: 'rate_limited', // request trigger frequency limit
  99991403: 'rate_limited', // monthly API quota exceeded
};

/**
 * Map the message thrown by `LarkApiClient.getTenantAccessToken` to a
 * credential error code. Returns `undefined` when the failure is not one we
 * recognize, so the raw platform message is still the only thing shown.
 */
export function classifyLarkAuthError(detail?: string): BotCredentialErrorCode | undefined {
  if (!detail) return undefined;

  // `Lark auth error: <code> <msg>` — the platform answered with a business code
  const business = /Lark auth error: (\d+)/.exec(detail);
  if (business) return LARK_AUTH_ERROR_CODES[business[1]];

  // `Lark auth failed: <http status> <body>` — transport-level failure
  const http = /Lark auth failed: (\d{3})/.exec(detail);
  if (http) {
    const status = Number(http[1]);
    if (status === 429) return 'rate_limited';
    if (status === 401 || status === 403) return 'permission_denied';
    if (status >= 500) return 'upstream_unavailable';
    return undefined;
  }

  // `fetch failed`, DNS / timeout errors — the platform could not be reached
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|timed? ?out/i.test(detail))
    return 'upstream_unavailable';

  return undefined;
}

// ---------- Factory ----------

export class FeishuClientFactory extends ClientFactory {
  createClient(config: BotProviderConfig, context: BotPlatformRuntimeContext): PlatformClient {
    // Fall back to 'webhook' to preserve behavior for legacy provider rows
    // that pre-date the connectionMode field. New providers always go through
    // the form which seeds connectionMode from the schema default.
    const mode = (config.settings?.connectionMode as string) || 'webhook';
    if (mode === 'websocket') {
      return new FeishuWSClientImpl(config, context);
    }
    return new FeishuWebhookClient(config, context);
  }

  async validateCredentials(
    credentials: Record<string, string>,
    settings?: Record<string, unknown>,
    applicationId?: string,
    platform?: string,
  ): Promise<ValidationResult> {
    const errors: ValidationError[] = [];

    if (!applicationId)
      errors.push({
        code: 'missing_credentials',
        field: 'applicationId',
        message: 'App ID is required',
      });
    if (!credentials.appSecret)
      errors.push({
        code: 'missing_credentials',
        field: 'appSecret',
        message: 'App Secret is required',
      });

    if (errors.length > 0) return { errors, valid: false };

    const domain = resolveDomain(platform || 'feishu');
    try {
      const api = new LarkApiClient(applicationId!, credentials.appSecret, domain);
      await api.getTenantAccessToken();
    } catch (error) {
      // Keep the platform's own reason (e.g. `Lark auth error: 10003 ...` or
      // an HTTP status): a bare "failed to authenticate" cannot tell a wrong
      // secret from a wrong domain or a network problem. The classified code
      // lets the UI add a readable hint on top of it.
      const detail = getRuntimeStatusErrorMessage(error);
      return {
        errors: [
          {
            code: classifyLarkAuthError(detail),
            field: 'credentials',
            message: detail
              ? `Failed to authenticate with Feishu API: ${detail}`
              : 'Failed to authenticate with Feishu API',
          },
        ],
        valid: false,
      };
    }

    // The app authenticates; what it may call is checked next, so a test reports the scopes a
    // feature will later fail on instead of passing on a token alone.
    const report = await readFeishuScopes({
      appId: applicationId!,
      appSecret: credentials.appSecret,
      brand: domain,
      extraScopes: parseExtraScopes(settings?.extraScopes),
    });
    return { valid: true, warnings: scopeWarnings(report) };
  }
}
