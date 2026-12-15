import type {
  LarkApiClient,
  LarkComment,
  LarkCommentReply,
  LarkDocCommentRef,
  LarkWireMessage,
} from '@lobechat/chat-adapter-feishu';
import {
  decodeDocCommentReplyId,
  decodeLarkThreadId,
  LarkApiError,
  larkErrorCode,
  projectLarkRestMessage,
  renderCommentReplyText,
} from '@lobechat/chat-adapter-feishu';
import { escapeXmlAttr } from '@lobechat/prompts';
import debug from 'debug';

import type { InboundConversationContextParams, InboundConversationContextResult } from '../types';
import { createBoundedMemoryCache } from './boundedMemoryCache';
import { resolveDocCommentFileUrl } from './docCommentFileUrl';
import { resolveFeishuMessageAuthors } from './identityDirectory';

const log = debug('bot-platform:feishu:context');
const telemetry = debug('lobe-server:bot:conversation-context');

const DEFAULT_WINDOW_LIMIT = 15;
const LIST_MESSAGES_PAGE_SIZE = 30;
const MAX_CONTEXT_PAGES = 3;
const DEFAULT_FETCH_TIMEOUT_MS = 2500;
const MAX_DISPLAY_NAME_CHARS = 120;
const MAX_MESSAGE_CHARS = 1500;
const MAX_TOTAL_XML_CHARS = 12_000;
const PERMISSION_BREAKER_TTL_SECONDS = 10 * 60;
const BOT_IDENTITY_CACHE_TTL_SECONDS = 30 * 60;

const HISTORY_PERMISSION_ERROR_CODES = new Set([230_027, 230_073, 99_991_672]);
const DOC_COMMENT_PERMISSION_ERROR_CODES = new Set([1_069_303, 99_991_672]);

const appPermissionBreaker = createBoundedMemoryCache<true>(200);
const containerPermissionBreaker = createBoundedMemoryCache<true>(1000);
const botIdentityCache = createBoundedMemoryCache<{ displayName?: string; openId: string }>(200);

export const clearFeishuConversationContextCaches = (): void => {
  appPermissionBreaker.clear();
  containerPermissionBreaker.clear();
  botIdentityCache.clear();
};

type TimestampWindowVerdict = 'after_ceiling' | 'before_or_at_floor' | 'in_window';

/**
 * Shared trigger-ceiling (`upToTimestampMs`) and `/new` reset-floor
 * (`afterTimestampMs`) predicate used by both IM group context and Drive
 * comment context windows.
 */
const classifyTimestampWindow = (
  timestampMs: number,
  params: Pick<InboundConversationContextParams, 'afterTimestampMs' | 'upToTimestampMs'>,
): TimestampWindowVerdict => {
  if (timestampMs > params.upToTimestampMs) return 'after_ceiling';
  if (params.afterTimestampMs !== undefined && timestampMs <= params.afterTimestampMs) {
    return 'before_or_at_floor';
  }
  return 'in_window';
};

const resolveOwnBotIdentity = async (
  api: LarkApiClient,
  platform: 'feishu' | 'lark',
  applicationId: string,
  signal: AbortSignal,
): Promise<{ displayName?: string; openId: string } | undefined> => {
  if (!applicationId || typeof api.getBotInfo !== 'function') return undefined;
  const key = appBreakerKey(platform, applicationId);
  const cached = botIdentityCache.get(key);
  if (cached) return cached;

  try {
    const raced = await raceWithAbort(api.getBotInfo(), signal);
    if (raced.aborted) return undefined;
    const openId = typeof raced.value?.open_id === 'string' ? raced.value.open_id.trim() : '';
    if (!openId) return undefined;
    const displayName =
      typeof raced.value?.app_name === 'string' && raced.value.app_name.trim()
        ? raced.value.app_name.trim()
        : undefined;
    const identity = { displayName, openId };
    botIdentityCache.set(key, identity, BOT_IDENTITY_CACHE_TTL_SECONDS);
    return identity;
  } catch (error) {
    if (!isTimeoutAbort(error, signal)) {
      log('resolveOwnBotIdentity failed for %s:%s: %O', platform, applicationId, error);
    }
    return undefined;
  }
};

const appBreakerKey = (platform: string, applicationId: string): string =>
  `${platform}:${applicationId}`;

const containerBreakerKey = (
  platform: string,
  applicationId: string,
  containerId: string,
): string => `${platform}:${applicationId}:${containerId}`;

const isAppWideGroupHistoryDenial = (error: unknown, code: number): boolean => {
  if (
    error instanceof LarkApiError &&
    error.permissionViolations?.some((violation) => violation.includes('im:message.group_msg'))
  ) {
    return true;
  }

  if (code === 99_991_672) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('im:message.group_msg')) return true;
  }

  return false;
};

const isTimeoutAbort = (error: unknown, signal: AbortSignal): boolean =>
  signal.aborted || (error instanceof Error && error.name === 'AbortError');

const raceWithAbort = <T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> => {
  if (signal.aborted) return Promise.resolve({ aborted: true });
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve({ aborted: true });
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(signal.aborted ? { aborted: true } : { aborted: false, value });
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          resolve({ aborted: true });
          return;
        }
        reject(error);
      },
    );
  });
};

const clipCodePoints = (text: string, maxChars: number): { text: string; truncated: boolean } => {
  const codePoints = Array.from(text);
  if (codePoints.length <= maxChars) return { text, truncated: false };
  return { text: codePoints.slice(0, maxChars).join(''), truncated: true };
};

const boundDisplayName = (name: string): string => {
  const codePoints = Array.from(name);
  if (codePoints.length <= MAX_DISPLAY_NAME_CHARS) return name;
  return `${codePoints.slice(0, MAX_DISPLAY_NAME_CHARS - 1).join('')}…`;
};

const clipBodyToUtf16Budget = (body: string, maxUtf16Length: number): string => {
  if (maxUtf16Length <= 0) return '';
  if (body.length <= maxUtf16Length) return body;
  let result = '';
  for (const ch of body) {
    if (result.length + ch.length > maxUtf16Length) break;
    result += ch;
  }
  return result;
};

export interface FeishuContextMessageEntry {
  authorId: string;
  body: string;
  from: string;
  id: string;
  isBot: boolean;
  isSelf: boolean;
  replyTo?: string;
  time: string;
  truncated: boolean;
}

export interface RenderedFeishuConversationContext {
  renderedCount: number;
  xml?: string;
}

const defaultBoundaryToken = (): string =>
  globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, 12);

const createCollisionFreeBoundary = (
  fragments: readonly string[],
  nextToken: () => string = defaultBoundaryToken,
): string => {
  for (;;) {
    const boundary = nextToken();
    if (!fragments.some((fragment) => fragment.includes(boundary))) return boundary;
  }
};

const formatChannelMessage = (entry: FeishuContextMessageEntry, boundary: string): string => {
  const attributes: Array<[string, string | undefined]> = [
    ['id', entry.id],
    ['from', entry.from],
    ['author_id', entry.authorId || undefined],
    ['type', entry.isBot ? 'agent' : 'user'],
    ['self', entry.isSelf ? 'true' : undefined],
    ['reply_to', entry.replyTo || undefined],
    ['time', entry.time],
    ['truncated', entry.truncated ? 'true' : undefined],
    ['boundary', boundary],
  ];

  const serializedAttrs = attributes
    .flatMap(([key, value]) => (value === undefined ? [] : `${key}="${escapeXmlAttr(value)}"`))
    .join(' ');

  return `<channel_message ${serializedAttrs}>\n${entry.body}\n</channel_message boundary="${boundary}">`;
};

const renderWindow = (
  entries: readonly FeishuContextMessageEntry[],
  hasOlder: boolean,
  boundary: string,
): string => {
  const lines = [`<group_conversation_context boundary="${boundary}">`];
  if (hasOlder) lines.push(`<channel_gap boundary="${boundary}" />`);
  for (const entry of entries) {
    lines.push(formatChannelMessage(entry, boundary));
  }
  lines.push(`</group_conversation_context boundary="${boundary}">`);
  return lines.join('\n');
};

const collectBoundaryCheckFragments = (entries: readonly FeishuContextMessageEntry[]): string[] => {
  const fragments: string[] = [];
  for (const entry of entries) {
    fragments.push(entry.id, entry.from, escapeXmlAttr(entry.from), entry.time, entry.body);
    if (entry.authorId) fragments.push(entry.authorId);
    if (entry.replyTo) fragments.push(entry.replyTo);
  }
  return fragments;
};

/**
 * Render chronological Feishu group context entries into a boundary-fenced XML
 * block strictly capped at `maxTotalChars` (default 12,000) including all
 * escaped attributes and wrapper tags. Drops oldest entries and emits
 * `<channel_gap />` when trimming occurs; returns `{ renderedCount: 0 }` if
 * even a single entry's empty-body markup exceeds `maxTotalChars`.
 */
export function renderFeishuConversationContextXml(
  entries: readonly FeishuContextMessageEntry[],
  options: {
    hasOlder?: boolean;
    maxTotalChars?: number;
    nextBoundaryToken?: () => string;
  } = {},
): RenderedFeishuConversationContext {
  if (entries.length === 0) return { renderedCount: 0 };

  const maxTotalChars = options.maxTotalChars ?? MAX_TOTAL_XML_CHARS;
  const windowEntries = entries.map((entry) => ({
    ...entry,
    from: boundDisplayName(entry.from),
  }));
  let hasOlder = Boolean(options.hasOlder);

  // Choose the collision-free boundary against all finalized strings so no
  // user-editable display name or message body can forge a closing tag.
  const boundary = createCollisionFreeBoundary(
    collectBoundaryCheckFragments(windowEntries),
    options.nextBoundaryToken,
  );

  let xml = renderWindow(windowEntries, hasOlder, boundary);

  while (xml.length > maxTotalChars && windowEntries.length > 1) {
    windowEntries.shift();
    hasOlder = true;
    xml = renderWindow(windowEntries, hasOlder, boundary);
  }

  // Final strict serialized-size safeguard when only one entry remains.
  if (xml.length > maxTotalChars && windowEntries.length === 1) {
    const only = windowEntries[0];
    const emptyBodyMarkup = renderWindow(
      [{ ...only, body: '', truncated: true }],
      hasOlder,
      boundary,
    );
    if (emptyBodyMarkup.length > maxTotalChars) {
      return { renderedCount: 0 };
    }
    const remainingBudget = maxTotalChars - emptyBodyMarkup.length;
    only.body = clipBodyToUtf16Budget(only.body, remainingBudget);
    only.truncated = true;
    xml = renderWindow(windowEntries, hasOlder, boundary);
    if (xml.length > maxTotalChars) {
      return { renderedCount: 0 };
    }
  }

  return { renderedCount: windowEntries.length, xml };
}

export interface FeishuConversationContextRuntime {
  api: LarkApiClient;
  applicationId: string;
  platform: 'feishu' | 'lark';
  /** Cancellable fetch deadline in milliseconds (default 2500ms). */
  timeoutMs?: number;
}

type ConversationContextOutcome = 'denied' | 'empty' | 'error' | 'injected' | 'timeout';

const emitTelemetry = (
  startedAt: number,
  outcome: ConversationContextOutcome,
  messageCount: number,
): void => {
  telemetry('%O', {
    elapsedMs: Math.max(0, Date.now() - startedAt),
    messageCount,
    outcome,
  });
};

const renderDocCommentWindow = (
  meta: {
    commentId: string;
    fileToken: string;
    fileType: string;
    fileUrl: string;
    isWhole?: boolean;
    quote?: string;
  },
  entries: readonly FeishuContextMessageEntry[],
  hasOlder: boolean,
  boundary: string,
): string => {
  const attrs = [
    ['file_type', meta.fileType],
    ['file_token', meta.fileToken],
    ['file_url', meta.fileUrl],
    ['comment_id', meta.commentId],
    ['is_whole', meta.isWhole ? 'true' : undefined],
    ['boundary', boundary],
  ]
    .flatMap(([key, value]) => (value === undefined ? [] : `${key}="${escapeXmlAttr(value)}"`))
    .join(' ');
  const lines = [`<doc_comment_context ${attrs}>`];
  if (meta.quote) {
    lines.push(
      `<doc_quote boundary="${boundary}">\n${meta.quote}\n</doc_quote boundary="${boundary}">`,
    );
  }
  if (hasOlder) lines.push(`<channel_gap boundary="${boundary}" />`);
  for (const entry of entries) {
    lines.push(formatChannelMessage(entry, boundary));
  }
  lines.push(`</doc_comment_context boundary="${boundary}">`);
  return lines.join('\n');
};

export function renderFeishuDocCommentContextXml(
  meta: {
    commentId: string;
    fileToken: string;
    fileType: string;
    fileUrl: string;
    isWhole?: boolean;
    quote?: string;
  },
  entries: readonly FeishuContextMessageEntry[],
  options: {
    maxTotalChars?: number;
    nextBoundaryToken?: () => string;
  } = {},
): RenderedFeishuConversationContext {
  const maxTotalChars = options.maxTotalChars ?? MAX_TOTAL_XML_CHARS;
  const clippedQuote = meta.quote ? clipCodePoints(meta.quote, MAX_MESSAGE_CHARS).text : undefined;
  const windowEntries = entries.map((entry) => ({
    ...entry,
    from: boundDisplayName(entry.from),
  }));
  const normalizedMeta = { ...meta, quote: clippedQuote };

  const fragments = [
    meta.commentId,
    meta.fileToken,
    meta.fileType,
    meta.fileUrl,
    ...(clippedQuote ? [clippedQuote] : []),
    ...collectBoundaryCheckFragments(windowEntries),
  ];
  const boundary = createCollisionFreeBoundary(fragments, options.nextBoundaryToken);

  let hasOlder = false;
  let xml = renderDocCommentWindow(normalizedMeta, windowEntries, hasOlder, boundary);

  while (xml.length > maxTotalChars && windowEntries.length > 0) {
    windowEntries.shift();
    hasOlder = true;
    xml = renderDocCommentWindow(normalizedMeta, windowEntries, hasOlder, boundary);
  }

  if (xml.length > maxTotalChars) {
    const withoutQuote = { ...normalizedMeta, quote: undefined };
    xml = renderDocCommentWindow(withoutQuote, [], hasOlder, boundary);
    if (xml.length > maxTotalChars) return { renderedCount: 0 };
  }

  return { renderedCount: windowEntries.length, xml };
}

const commentReplyTimestampMs = (ts?: number): number | undefined => {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return undefined;
  return ts < 1e12 ? ts * 1000 : ts;
};

const buildExcludedDocReplyIds = (
  excludedMessageIds: ReadonlySet<string>,
  defaultCommentId: string,
): Set<string> => {
  const excluded = new Set<string>();
  for (const id of excludedMessageIds) {
    excluded.add(id);
    // Whole-document deliveries persist `whole:<commentId>:<replyId>[:<mention>]`;
    // unwrap to the raw Feishu `reply_id` so prior bot replies deduplicate cleanly.
    const decoded = decodeDocCommentReplyId(id, defaultCommentId);
    if (decoded.replyId) excluded.add(decoded.replyId);
  }
  return excluded;
};

async function fetchDocCommentContext(
  runtime: FeishuConversationContextRuntime,
  ref: LarkDocCommentRef,
  params: InboundConversationContextParams,
  startedAt: number,
): Promise<InboundConversationContextResult> {
  const { api, applicationId, platform, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = runtime;
  const controller = new AbortController();
  const forwardCallerAbort = () => {
    controller.abort(
      params.signal?.reason ?? new DOMException('Doc comment context fetch aborted', 'AbortError'),
    );
  };
  if (params.signal) {
    if (params.signal.aborted) {
      emitTelemetry(startedAt, 'timeout', 0);
      return { hasHistoryAccess: true };
    }
    params.signal.addEventListener('abort', forwardCallerAbort, { once: true });
  }
  const timeoutHandle = setTimeout(() => {
    controller.abort(new DOMException('Doc comment context fetch timed out', 'AbortError'));
  }, timeoutMs);

  try {
    const fetchRace = await raceWithAbort(
      Promise.allSettled([
        api.getComment(ref, { signal: controller.signal }),
        api.listCommentReplies(ref, { signal: controller.signal }),
        resolveDocCommentFileUrl(api, platform, ref, { signal: controller.signal }),
        resolveOwnBotIdentity(api, platform, applicationId, controller.signal),
      ]),
      controller.signal,
    );
    if (fetchRace.aborted) {
      emitTelemetry(startedAt, 'timeout', 0);
      return { hasHistoryAccess: true };
    }

    const [commentResult, repliesResult, fileUrlResult, botIdentityResult] = fetchRace.value;
    const comment: LarkComment | null =
      commentResult.status === 'fulfilled' ? commentResult.value : null;
    const replies: LarkCommentReply[] | undefined =
      repliesResult.status === 'fulfilled' ? repliesResult.value : comment?.replies;
    const ownBot = botIdentityResult.status === 'fulfilled' ? botIdentityResult.value : undefined;

    if (commentResult.status === 'rejected' && repliesResult.status === 'rejected') {
      const commentCode = larkErrorCode(commentResult.reason);
      const repliesCode = larkErrorCode(repliesResult.reason);
      if (
        (commentCode !== undefined && DOC_COMMENT_PERMISSION_ERROR_CODES.has(commentCode)) ||
        (repliesCode !== undefined && DOC_COMMENT_PERMISSION_ERROR_CODES.has(repliesCode))
      ) {
        emitTelemetry(startedAt, 'denied', 0);
        return { hasHistoryAccess: false };
      }
      console.error(
        `[bot-platform:${platform}:context] doc comment fetch failed for ${ref.fileType}:${ref.fileToken}:${ref.commentId}:`,
        repliesResult.reason,
      );
      emitTelemetry(startedAt, 'error', 0);
      return { hasHistoryAccess: true };
    }

    const excludedReplyIds = buildExcludedDocReplyIds(params.excludedMessageIds, ref.commentId);
    const limit = params.limit ?? DEFAULT_WINDOW_LIMIT;
    const eligibleReplies = (replies ?? []).filter((reply) => {
      if (reply.replyId && excludedReplyIds.has(reply.replyId)) return false;
      const tsMs = commentReplyTimestampMs(reply.createTime);
      if (tsMs !== undefined) {
        return classifyTimestampWindow(tsMs, params) === 'in_window';
      }
      // Fail closed on `/new` reset floor when a reply lacks a timestamp.
      return params.afterTimestampMs === undefined;
    });
    const windowedReplies =
      eligibleReplies.length > limit ? eligibleReplies.slice(-limit) : eligibleReplies;

    // Collect every non-self open_id (authors + mentioned users) so display
    // names resolve via contact/cache without ever calling group `listChatMembers`.
    // Note: Drive v1 comment replies expose only `user_id` (`ou_...` even for bots)
    // with no `sender_type`, so replies from other bots are classified as `user`
    // unless identifiable as this bot via `ownBot.openId`.
    const uniqueOtherIds = new Set<string>();
    for (const reply of windowedReplies) {
      if (reply.userId && reply.userId !== ownBot?.openId) uniqueOtherIds.add(reply.userId);
      for (const el of reply.content.elements) {
        if (el.type === 'person' && el.person.user_id && el.person.user_id !== ownBot?.openId) {
          uniqueOtherIds.add(el.person.user_id);
        }
      }
    }

    const nameById = new Map<string, { isBot: boolean; isSelf: boolean; name: string }>();
    if (ownBot?.openId) {
      nameById.set(ownBot.openId, {
        isBot: true,
        isSelf: true,
        name: params.currentAgentName || ownBot.displayName || 'Bot',
      });
    }
    if (uniqueOtherIds.size > 0) {
      const otherIdList = [...uniqueOtherIds];
      const syntheticItems: LarkWireMessage[] = otherIdList.map((id) => ({
        sender: { id, sender_type: 'user' },
      }));
      const authorsRace = await raceWithAbort(
        resolveFeishuMessageAuthors(syntheticItems, {
          api,
          applicationId,
          callerAgentId: params.callerAgentId,
          callerAgentVisibility: params.callerAgentVisibility,
          currentAgentName: params.currentAgentName,
          db: params.db,
          platform,
          signal: controller.signal,
          userId: params.userId,
          workspaceId: params.workspaceId,
        }),
        controller.signal,
      );
      if (!authorsRace.aborted) {
        otherIdList.forEach((id, index) => {
          const resolved = authorsRace.value[index];
          if (resolved) {
            nameById.set(id, {
              isBot: resolved.isBot,
              isSelf: resolved.isSelf,
              name: resolved.name,
            });
          }
        });
      }
    }

    const entries: FeishuContextMessageEntry[] = [];
    for (const reply of windowedReplies) {
      const text = renderCommentReplyText(reply, {
        resolveUserName: (id) => nameById.get(id)?.name,
      });
      if (!text) continue;
      const authorInfo = reply.userId ? nameById.get(reply.userId) : undefined;
      const clipped = clipCodePoints(text, MAX_MESSAGE_CHARS);
      const replyTsMs = commentReplyTimestampMs(reply.createTime) ?? params.upToTimestampMs;
      entries.push({
        authorId: reply.userId ?? '',
        body: clipped.text,
        from: authorInfo?.name ?? reply.userId ?? 'Unknown',
        id: reply.replyId || ref.commentId,
        isBot: authorInfo?.isBot ?? false,
        isSelf: authorInfo?.isSelf ?? false,
        time: new Date(replyTsMs).toISOString(),
        truncated: clipped.truncated,
      });
    }

    const includeQuote =
      (ref.fileType === 'doc' || ref.fileType === 'docx') && Boolean(comment?.quote?.trim());
    const fileUrl =
      fileUrlResult.status === 'fulfilled'
        ? fileUrlResult.value
        : await resolveDocCommentFileUrl(api, platform, ref, { signal: controller.signal });

    const { renderedCount, xml: promptXml } = renderFeishuDocCommentContextXml(
      {
        commentId: ref.commentId,
        fileToken: ref.fileToken,
        fileType: ref.fileType,
        fileUrl,
        isWhole: comment?.isWhole,
        quote: includeQuote ? comment?.quote?.trim() : undefined,
      },
      entries,
    );

    emitTelemetry(startedAt, promptXml ? 'injected' : 'empty', renderedCount);
    return { hasHistoryAccess: true, ...(promptXml ? { promptXml } : undefined) };
  } finally {
    clearTimeout(timeoutHandle);
    params.signal?.removeEventListener('abort', forwardCallerAbort);
  }
}

/**
 * Fetch a stateless, trigger-bounded sliding window of recent Feishu/Lark
 * group or topic-thread messages (`create_time <= upToTimestampMs`).
 *
 * Paginates up to `MAX_CONTEXT_PAGES` (3) pages when post-trigger or excluded
 * messages exhaust page 1, bounded end-to-end (REST list + author/DB resolution)
 * by a cancellable timeout budget.
 */
export async function fetchFeishuConversationContext(
  runtime: FeishuConversationContextRuntime,
  params: InboundConversationContextParams,
): Promise<InboundConversationContextResult> {
  const startedAt = Date.now();
  const { api, applicationId, platform, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = runtime;
  const decoded = decodeLarkThreadId(params.platformThreadId, platform);

  if (decoded.kind === 'doc-comment') {
    return fetchDocCommentContext(runtime, decoded.ref, params, startedAt);
  }

  // Require positive group identification: skip P2P DMs and legacy untyped
  // 2-segment IDs (`feishu:oc_xxx`) whose chat type is unknown.
  if (decoded.chatType !== 'group' && !decoded.threadId) {
    return { hasHistoryAccess: true };
  }

  const containerId = decoded.threadId || decoded.chatId;
  if (!containerId) {
    return { hasHistoryAccess: true };
  }

  const appKey = appBreakerKey(platform, applicationId);
  const containerKey = containerBreakerKey(platform, applicationId, containerId);

  if (appPermissionBreaker.get(appKey) || containerPermissionBreaker.get(containerKey)) {
    emitTelemetry(startedAt, 'denied', 0);
    return { hasHistoryAccess: false };
  }

  const controller = new AbortController();
  const forwardCallerAbort = () => {
    controller.abort(
      params.signal?.reason ?? new DOMException('Conversation context fetch aborted', 'AbortError'),
    );
  };
  if (params.signal) {
    if (params.signal.aborted) {
      emitTelemetry(startedAt, 'timeout', 0);
      return { hasHistoryAccess: true };
    }
    params.signal.addEventListener('abort', forwardCallerAbort, { once: true });
  }
  const timeoutHandle = setTimeout(() => {
    controller.abort(new DOMException('Conversation context fetch timed out', 'AbortError'));
  }, timeoutMs);

  try {
    const limit = params.limit ?? DEFAULT_WINDOW_LIMIT;
    let hitAfterFloor = false;
    let lastPageHasMore = false;
    let pageToken: string | undefined;

    const candidates: Array<{
      item: LarkWireMessage;
      itemTimestampMs: number;
      text: string;
    }> = [];

    for (let page = 0; page < MAX_CONTEXT_PAGES; page++) {
      let response: { hasMore: boolean; items: LarkWireMessage[]; pageToken?: string };
      try {
        const listPromise = decoded.threadId
          ? api.listMessages(decoded.threadId, {
              containerIdType: 'thread',
              pageSize: LIST_MESSAGES_PAGE_SIZE,
              ...(pageToken ? { pageToken } : undefined),
              signal: controller.signal,
              sortType: 'ByCreateTimeDesc',
            })
          : api.listMessages(decoded.chatId, {
              containerIdType: 'chat',
              endTime: String(Math.ceil(params.upToTimestampMs / 1000) + 1),
              pageSize: LIST_MESSAGES_PAGE_SIZE,
              ...(pageToken ? { pageToken } : undefined),
              signal: controller.signal,
              sortType: 'ByCreateTimeDesc',
              ...(params.afterTimestampMs !== undefined
                ? { startTime: String(Math.floor(params.afterTimestampMs / 1000)) }
                : undefined),
            });
        const raced = await raceWithAbort(listPromise, controller.signal);
        if (raced.aborted) {
          log(
            'fetchConversationContext: timed out after %dms (platform=%s, container=%s)',
            Date.now() - startedAt,
            platform,
            containerId,
          );
          emitTelemetry(startedAt, 'timeout', 0);
          return { hasHistoryAccess: true };
        }
        response = raced.value;
      } catch (error) {
        if (isTimeoutAbort(error, controller.signal)) {
          log(
            'fetchConversationContext: timed out after %dms (platform=%s, container=%s)',
            Date.now() - startedAt,
            platform,
            containerId,
          );
          emitTelemetry(startedAt, 'timeout', 0);
          return { hasHistoryAccess: true };
        }

        const code = larkErrorCode(error);
        if (code !== undefined && HISTORY_PERMISSION_ERROR_CODES.has(code)) {
          if (isAppWideGroupHistoryDenial(error, code)) {
            appPermissionBreaker.set(appKey, true, PERMISSION_BREAKER_TTL_SECONDS);
            log(
              'fetchConversationContext: app-wide history read denied (code=%d, platform=%s, appId=%s); circuit open for %ds',
              code,
              platform,
              applicationId,
              PERMISSION_BREAKER_TTL_SECONDS,
            );
          } else {
            containerPermissionBreaker.set(containerKey, true, PERMISSION_BREAKER_TTL_SECONDS);
            log(
              'fetchConversationContext: container history read denied (code=%d, platform=%s, appId=%s, container=%s); circuit open for %ds',
              code,
              platform,
              applicationId,
              containerId,
              PERMISSION_BREAKER_TTL_SECONDS,
            );
          }
          emitTelemetry(startedAt, 'denied', 0);
          return { hasHistoryAccess: false };
        }

        console.error(
          `[bot-platform:${platform}:context] listMessages failed for ${containerId}:`,
          error,
        );
        emitTelemetry(startedAt, 'error', 0);
        return { hasHistoryAccess: true };
      }

      const rawItems = Array.isArray(response.items) ? response.items : [];
      for (const item of rawItems) {
        if (!item || typeof item !== 'object') continue;
        if (item.deleted === true) continue;
        if ((item.msg_type ?? item.message_type) === 'system') continue;
        if (item.upper_message_id) continue;

        const itemTimestampMs = Number(item.create_time);
        if (!Number.isFinite(itemTimestampMs)) continue;
        const windowVerdict = classifyTimestampWindow(itemTimestampMs, params);
        if (windowVerdict === 'after_ceiling') continue;
        if (windowVerdict === 'before_or_at_floor') {
          hitAfterFloor = true;
          break;
        }

        if (!item.message_id || params.excludedMessageIds.has(item.message_id)) continue;

        const projected = projectLarkRestMessage(item, { defaultChatId: decoded.chatId });
        const trimmed = projected.text.trim();
        if (!trimmed) continue;

        candidates.push({ item, itemTimestampMs, text: trimmed });
      }

      lastPageHasMore = Boolean(response.hasMore);
      if (hitAfterFloor || !response.hasMore || !response.pageToken) break;
      if (candidates.length > limit) break;
      pageToken = response.pageToken;
    }

    if (candidates.length === 0) {
      emitTelemetry(startedAt, 'empty', 0);
      return { hasHistoryAccess: true };
    }

    const hasOlder = (!hitAfterFloor && lastPageHasMore) || candidates.length > limit;
    const windowCandidates = candidates.slice(0, limit);

    // Race author resolution (including DB-backed sibling-bot queries) against
    // the same cancellable deadline so a stalled DB cannot outlast timeoutMs.
    const authorsRace = await raceWithAbort(
      resolveFeishuMessageAuthors(
        windowCandidates.map((candidate) => candidate.item),
        {
          api,
          applicationId,
          callerAgentId: params.callerAgentId,
          callerAgentVisibility: params.callerAgentVisibility,
          chatId: decoded.chatId,
          currentAgentName: params.currentAgentName,
          db: params.db,
          platform,
          signal: controller.signal,
          userId: params.userId,
          workspaceId: params.workspaceId,
        },
      ),
      controller.signal,
    );
    if (authorsRace.aborted) {
      log(
        'fetchConversationContext: author resolution timed out after %dms (platform=%s, container=%s)',
        Date.now() - startedAt,
        platform,
        containerId,
      );
      emitTelemetry(startedAt, 'timeout', 0);
      return { hasHistoryAccess: true };
    }

    const chronological = windowCandidates
      .map((candidate, index) => ({ ...candidate, author: authorsRace.value[index] }))
      .reverse();

    const entries: FeishuContextMessageEntry[] = chronological.map(
      ({ author, item, itemTimestampMs, text }) => {
        const clipped = clipCodePoints(text, MAX_MESSAGE_CHARS);
        return {
          authorId: author.id,
          body: clipped.text,
          from: author.name,
          id: item.message_id!,
          isBot: author.isBot,
          isSelf: author.isSelf,
          replyTo: item.parent_id || undefined,
          time: new Date(itemTimestampMs).toISOString(),
          truncated: clipped.truncated,
        };
      },
    );

    const { renderedCount, xml: promptXml } = renderFeishuConversationContextXml(entries, {
      hasOlder,
    });
    emitTelemetry(startedAt, promptXml ? 'injected' : 'empty', renderedCount);
    return { hasHistoryAccess: true, ...(promptXml ? { promptXml } : undefined) };
  } finally {
    clearTimeout(timeoutHandle);
    params.signal?.removeEventListener('abort', forwardCallerAbort);
  }
}
