import type {
  CreatePollParams,
  CreatePollState,
  CreateThreadParams,
  CreateThreadState,
  DeleteMessageParams,
  DeleteMessageState,
  EditMessageParams,
  EditMessageState,
  GetChannelInfoParams,
  GetChannelInfoState,
  GetMemberInfoParams,
  GetMemberInfoState,
  GetReactionsParams,
  GetReactionsState,
  ListChannelsParams,
  ListChannelsState,
  ListPinsParams,
  ListPinsState,
  ListThreadsParams,
  ListThreadsState,
  MessageItem,
  PinMessageParams,
  PinMessageState,
  ReactToMessageParams,
  ReactToMessageState,
  ReadDocumentParams,
  ReadDocumentState,
  ReadMessagesParams,
  ReadMessagesState,
  ReplyToThreadParams,
  ReplyToThreadState,
  SearchMessagesParams,
  SearchMessagesState,
  SendMessageParams,
  SendMessageState,
  UnpinMessageParams,
  UnpinMessageState,
} from '@lobechat/builtin-tool-message/executionRuntime';
import type {
  LarkApiClient,
  LarkDocLink,
  LarkThreadId,
  LarkThreadReplyTarget,
} from '@lobechat/chat-adapter-feishu';
import {
  decodeLarkThreadId,
  parseLarkDocUrl,
  projectLarkRestMessage,
  replyLarkText,
  resolveLarkThreadReplyTarget,
  selectLarkThreadReplyTarget,
  supportedFeishuEmojiTypes,
  toFeishuEmojiType,
} from '@lobechat/chat-adapter-feishu';
import { DEFAULT_BOT_HISTORY_LIMIT } from '@lobechat/const';
import { TRPCError } from '@trpc/server';

import type { LobeChatDatabase } from '@/database/type';
import type { MessageRuntimeService } from '@/server/services/toolExecution/serverRuntimes/message/adapters/types';
import { PlatformUnsupportedError } from '@/server/services/toolExecution/serverRuntimes/message/PlatformUnsupportedError';

import type { AttachmentSendResult } from '../attachmentDelivery';
import { attachmentDeliveryState, warnAttachmentFailures } from '../attachmentDelivery';
import { MAX_FEISHU_DOCUMENT_CHARS, MAX_FEISHU_HISTORY_LIMIT } from './const';
import { resolveFeishuMessageAuthors } from './identityDirectory';
import { sendFeishuAttachments } from './sendAttachments';

export interface FeishuMessageServiceIdentityOptions {
  applicationId?: string;
  boundPlatformThreadId?: string;
  callerAgentId?: string | null;
  callerAgentVisibility?: 'private' | 'public' | null;
  currentAgentName?: string | null;
  db?: LobeChatDatabase;
  userId?: string;
  workspaceId?: string | null;
}

interface LarkConversationTarget {
  chatId?: string;
  rootMessageId?: string;
  threadId?: string;
}

interface LarkMessageLocation {
  chatId?: string;
  deleted?: boolean;
  threadId?: string;
}

const FEISHU_PAGE_OFFSET_PREFIX = 'feishu_page_offset:';
const MAX_THREAD_TIME_FILTER_PAGES = 5;

interface DecodedThreadPageCursor {
  pageToken?: string;
  skip: number;
}

const encodeThreadPageCursor = (skip: number, pageToken?: string): string =>
  `${FEISHU_PAGE_OFFSET_PREFIX}${skip}:${pageToken ?? ''}`;

const decodeThreadPageCursor = (cursor?: string): DecodedThreadPageCursor => {
  if (!cursor) return { skip: 0 };
  if (!cursor.startsWith(FEISHU_PAGE_OFFSET_PREFIX)) {
    return { pageToken: cursor, skip: 0 };
  }
  const rest = cursor.slice(FEISHU_PAGE_OFFSET_PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep === -1) return { pageToken: cursor, skip: 0 };
  const skip = Number.parseInt(rest.slice(0, sep), 10);
  if (!Number.isInteger(skip) || skip < 0) return { pageToken: cursor, skip: 0 };
  const token = rest.slice(sep + 1);
  return { pageToken: token || undefined, skip };
};

const parseTimeBoundMs = (
  value: string | undefined,
  fieldName: 'startTime' | 'endTime',
): number | undefined => {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    }
  } else {
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new Error(
    `Invalid ${fieldName} "${value}": expected a Unix timestamp (seconds or milliseconds) or ISO-8601 date string.`,
  );
};

const unwrapLarkMessageLocation = (data: any): LarkMessageLocation | undefined => {
  const item =
    data?.items?.[0] ??
    (data &&
    typeof data === 'object' &&
    ('chat_id' in data || 'thread_id' in data || 'message_id' in data)
      ? data
      : undefined);
  if (!item || typeof item !== 'object') return undefined;
  return {
    chatId:
      typeof item.chat_id === 'string' && item.chat_id.trim() ? item.chat_id.trim() : undefined,
    deleted: Boolean(item.deleted),
    threadId:
      typeof item.thread_id === 'string' && item.thread_id.trim()
        ? item.thread_id.trim()
        : undefined,
  };
};

const isEncodedLarkThreadId = (value: string): boolean =>
  value.startsWith('feishu:') || value.startsWith('lark:');

const parseConversationTarget = (
  channelId: string,
  platform: 'feishu' | 'lark',
  bound?: LarkThreadId,
  boundPlatformThreadId?: string,
): LarkConversationTarget => {
  const trimmed = channelId.trim();

  if (isEncodedLarkThreadId(trimmed)) {
    const decoded = decodeLarkThreadId(trimmed, platform);
    if (decoded.kind === 'doc-comment') {
      throw new Error(
        `Cannot use IM channel operations on a document comment thread ("${channelId}"). Document comment replies are delivered automatically.`,
      );
    }
    return {
      chatId: decoded.chatId,
      rootMessageId: decoded.rootMessageId,
      threadId: decoded.threadId,
    };
  }

  if (bound?.kind === 'doc-comment') {
    if (trimmed === bound.ref.fileToken || trimmed === boundPlatformThreadId?.trim()) {
      throw new Error(
        `Cannot use IM channel operations on a document comment thread ("${channelId}"). Document comment replies are delivered automatically.`,
      );
    }
    return { chatId: trimmed };
  }

  if (
    bound?.threadId &&
    (trimmed === bound.chatId ||
      trimmed === bound.threadId ||
      trimmed === boundPlatformThreadId?.trim())
  ) {
    return {
      chatId: bound.chatId,
      rootMessageId: bound.rootMessageId,
      threadId: bound.threadId,
    };
  }

  if (trimmed.startsWith('omt_')) {
    return {
      chatId: bound?.threadId === trimmed ? bound.chatId : undefined,
      rootMessageId: bound?.threadId === trimmed ? bound.rootMessageId : undefined,
      threadId: trimmed,
    };
  }

  return { chatId: trimmed };
};

/**
 * Feishu/Lark error codes that make a history read fail for a *configuration*
 * reason rather than a transient one, mapped to the action that fixes them.
 *
 * `LarkApiClient` surfaces failures as `Lark API GET /im/v1/messages failed:
 * 230027 Permission denied` — accurate but useless to the model, which then
 * relays a bare code to the user. `im:message.group_msg` in particular is easy
 * to miss: it's needed *on top of* `im:message:readonly` for group history, so
 * a bot that sends and receives fine still can't read the backlog.
 *
 * See `protocol-spec.md` §4.5.
 */
const HISTORY_READ_ERROR_HINTS: Record<string, string> = {
  '230002': 'the bot is not a member of this chat — add it to the group first',
  '230006':
    'the bot capability is not enabled for this app — enable it in the Feishu/Lark developer console',
  // Name the scope the way the console lists it. The console's permission
  // search matches the Chinese display name, so a bare code sends the operator
  // hunting; and the neighbouring `im:message.group_msg.include_bot:read`
  // ("获取群组中用户和机器人发送的消息") is a different scope that governs the
  // receive-message event, not history reads — easy to grab by mistake.
  '230027':
    'the app lacks permission to read this chat history. Reading GROUP history requires the scope "获取群组中所有消息" (`im:message.group_msg`) IN ADDITION TO `im:message:readonly` — add it under 权限管理 in the developer console (it is 免审, but you must then 创建版本 and 发布 for it to take effect). Note this is not `im:message.group_msg.include_bot:read`, which only governs the receive-message event',
  '230073': 'this topic is not visible to the bot',
};

/**
 * Turn a raw Lark API failure into a message the model can act on, leaving
 * anything unrecognized untouched so genuine/unknown errors stay debuggable.
 */
const explainHistoryReadError = (error: unknown): Error => {
  const message = error instanceof Error ? error.message : String(error);
  const code = Object.keys(HISTORY_READ_ERROR_HINTS).find((c) => message.includes(c));
  if (!code) return error instanceof Error ? error : new Error(message);
  return new Error(`${message} — ${HISTORY_READ_ERROR_HINTS[code]}.`);
};

/**
 * Docx API failures that have a fix on the operator's side, mapped to that
 * fix. Scope violations are already spelled out by `LarkApiClient`
 * (`permission_violations`), so this table only covers the codes where the
 * bare message is misleading — notably `1770032`, which reads as a scope
 * problem but usually means the *document* is not visible to the app.
 *
 * @see https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document/raw_content
 */
const DOCUMENT_READ_ERROR_HINTS: Record<string, string> = {
  '1770001': 'the document token is malformed — pass the URL exactly as it appears in the chat',
  '1770002': 'the document does not exist (or the token belongs to a different tenant)',
  '1770003': 'the document has been deleted',
  '1770032':
    'the app cannot see this document. Sharing it into a group the bot is in does not grant access — the owner must add the app as a collaborator (文档「分享」→ 添加协作者 → 搜索应用名), or the space/folder must grant the app access. If the app also lacks the scope, enable `docx:document:readonly` under 权限管理 and re-publish the app',
};

const explainDocumentReadError = (error: unknown): Error => {
  const message = error instanceof Error ? error.message : String(error);
  const code = Object.keys(DOCUMENT_READ_ERROR_HINTS).find((c) => message.includes(c));
  if (!code) return error instanceof Error ? error : new Error(message);
  return new Error(`${message} — ${DOCUMENT_READ_ERROR_HINTS[code]}.`);
};

/**
 * `41050 no user authority error` from `/contact/v3/users/:id` means the user
 * is outside the app's contacts permission scope, which the bot owner sets in
 * their own developer console — not a server fault. Raised as a 4xx so it
 * reaches the model as an actionable message instead of an opaque 500. The
 * hint is model-facing tool output (no UI renders it), so it stays English and
 * the model relays it in the user's language.
 *
 * @see https://open.feishu.cn/document/server-docs/contact-v3/user/get
 */
// Anchored on the code's position in `LarkApiClient`'s message (`failed: 400
// {"code":41050,…}` or `failed: 41050 …`) so an open_id containing the digits
// cannot match.
const MEMBER_INFO_NO_AUTHORITY = /(?:"code":|failed: )41050\b/;

const explainMemberInfoError = (error: unknown): Error => {
  const message = error instanceof Error ? error.message : String(error);
  if (!MEMBER_INFO_NO_AUTHORITY.test(message))
    return error instanceof Error ? error : new Error(message);
  return new TRPCError({
    cause: error,
    code: 'PRECONDITION_FAILED',
    message: `${message} — this user is outside the app's contacts permission scope. In the Feishu/Lark developer console, widen the app's contacts data range to include them (or all members), then create and publish a new app version for it to take effect. Users from another tenant cannot be looked up.`,
  });
};

/**
 * What a `readDocument` call points at. A bare `documentId` is assumed to be
 * a docx token — that is what every other docx endpoint takes and what the
 * model gets back in `ReadDocumentState.documentId`.
 */
const resolveDocumentTarget = (
  params: ReadDocumentParams,
): Pick<LarkDocLink, 'kind' | 'token'> & { url?: string } => {
  if (params.url) {
    const link = parseLarkDocUrl(params.url);
    if (!link) {
      throw new Error(
        `"${params.url}" is not a Feishu/Lark document link. Expected https://<tenant>.feishu.cn/docx/<token> (or /wiki/, /docs/ …)`,
      );
    }
    return link;
  }
  if (params.documentId) return { kind: 'docx', token: params.documentId };
  throw new Error('readDocument needs the document `url` (preferred) or its `documentId`');
};

const UNREADABLE_KIND_HINTS: Partial<Record<LarkDocLink['kind'], string>> = {
  base: 'this is a Bitable (多维表格) link; only docx documents and wiki pages wrapping them can be read',
  doc: 'this is a legacy /docs/ document; the docx API cannot read it — ask the owner to upgrade it to the new docx format (文档右上角「升级」) or share a docx link',
  file: 'this is a drive file link, not a document — ask for the docx link',
  minutes:
    'this is a Feishu Minutes (妙记) link; reading its transcript needs the `minutes:minutes` scope and a dedicated API that is not wired up yet. Meeting minutes shared as docx (智能纪要) can be read',
  sheets:
    'this is a spreadsheet link; only docx documents and wiki pages wrapping them can be read',
  slides: 'this is a slides link; only docx documents and wiki pages wrapping them can be read',
};

export class FeishuMessageService implements MessageRuntimeService {
  private readonly identityOptions: FeishuMessageServiceIdentityOptions;
  private readonly platformName: 'feishu' | 'lark';

  constructor(
    private api: LarkApiClient,
    platformName: 'feishu' | 'lark' = 'feishu',
    identityOptions: FeishuMessageServiceIdentityOptions = {},
  ) {
    this.platformName = platformName;
    this.identityOptions = identityOptions;
  }

  private decodeBoundThread(): LarkThreadId | undefined {
    const raw = this.identityOptions.boundPlatformThreadId?.trim();
    return raw ? decodeLarkThreadId(raw, this.platformName) : undefined;
  }

  private parseTarget(channelId: string): LarkConversationTarget {
    return parseConversationTarget(
      channelId,
      this.platformName,
      this.decodeBoundThread(),
      this.identityOptions.boundPlatformThreadId,
    );
  }

  private isTrustedBoundRoot(
    bound: LarkThreadId | undefined,
    messageId: string,
    expectedChatId?: string,
    expectedThreadId?: string,
  ): boolean {
    if (!bound || bound.kind === 'doc-comment') return false;
    return (
      Boolean(bound.rootMessageId) &&
      messageId === bound.rootMessageId &&
      (!expectedChatId || expectedChatId === bound.chatId) &&
      (!expectedThreadId || expectedThreadId === bound.threadId)
    );
  }

  /**
   * Require positive destination proof from Lark (`GET /im/v1/messages/:id`)
   * before writing to an explicit or tool-supplied target message ID.
   * Throws on lookup errors, empty responses, missing `chat_id`, or mismatched
   * chat/thread so an unverified message can never redirect writes into another
   * conversation.
   */
  private async verifyMessageDestination(
    messageId: string,
    expected: { chatId?: string; label: string; threadId?: string },
  ): Promise<LarkMessageLocation> {
    let loc: LarkMessageLocation | undefined;
    try {
      const raw = await this.api.getMessage(messageId);
      loc = unwrapLarkMessageLocation(raw);
    } catch (error) {
      throw new Error(`Cannot verify destination for Lark message ${messageId}`, { cause: error });
    }
    if (!loc?.chatId) {
      throw new Error(`Cannot verify destination for Lark message ${messageId}`);
    }
    if (expected.chatId && loc.chatId !== expected.chatId) {
      throw new Error(`${expected.label} ${messageId} belongs to a different chat`);
    }
    if (expected.threadId && (loc.threadId ?? '') !== expected.threadId) {
      throw new Error(
        `${expected.label} ${messageId} does not belong to thread ${expected.threadId}`,
      );
    }
    return loc;
  }

  // ==================== Core Message Operations ====================

  sendMessage = async (params: SendMessageParams): Promise<SendMessageState> => {
    const bound = this.decodeBoundThread();
    const target = this.parseTarget(params.channelId);
    const explicitReplyTo = params.replyTo?.trim() || undefined;
    let replyTarget: LarkThreadReplyTarget | undefined;

    if (explicitReplyTo) {
      if (!this.isTrustedBoundRoot(bound, explicitReplyTo, target.chatId, target.threadId)) {
        await this.verifyMessageDestination(explicitReplyTo, {
          chatId: target.chatId,
          label: 'Explicit replyTo message',
          threadId: target.threadId,
        });
      }
      const trustedFallbackRoot =
        target.threadId &&
        target.rootMessageId &&
        target.rootMessageId !== explicitReplyTo &&
        this.isTrustedBoundRoot(bound, target.rootMessageId, target.chatId, target.threadId)
          ? target.rootMessageId
          : undefined;
      replyTarget = {
        fallbackMessageId: trustedFallbackRoot,
        messageId: explicitReplyTo,
        replyInThread: Boolean(target.threadId),
        ...(target.threadId ? { threadId: target.threadId } : {}),
      };
    } else {
      if (
        target.threadId &&
        target.rootMessageId &&
        !this.isTrustedBoundRoot(bound, target.rootMessageId, target.chatId, target.threadId)
      ) {
        await this.verifyMessageDestination(target.rootMessageId, {
          chatId: target.chatId,
          label: 'Thread root message',
          threadId: target.threadId,
        });
      }
      replyTarget = selectLarkThreadReplyTarget({
        rootMessageId: target.rootMessageId,
        threadId: target.threadId,
      });
    }

    const resolvedReplyTarget = replyTarget
      ? await resolveLarkThreadReplyTarget(this.api, replyTarget)
      : undefined;

    const chatId = target.chatId ?? params.channelId;

    // Lark/Feishu has no composite "text + media" message, so the text leg
    // ships first (so the user reads context before media) and each
    // attachment becomes its own follow-up message.
    let messageId: string | undefined;
    if (params.content?.trim()) {
      const result = resolvedReplyTarget
        ? await replyLarkText(this.api, resolvedReplyTarget, params.content)
        : await this.api.sendMessage(chatId, params.content);
      messageId = result.messageId;
    }
    let attachments: AttachmentSendResult | undefined;
    if (params.attachments?.length) {
      attachments = await sendFeishuAttachments(
        this.api,
        chatId,
        params.attachments,
        resolvedReplyTarget,
      );
      warnAttachmentFailures(`bot-platform:${this.platformName}:sendMessage`, attachments.failures);
    }
    return {
      channelId: params.channelId,
      messageId,
      platform: this.platformName,
      ...attachmentDeliveryState(attachments),
    };
  };

  readMessages = async (params: ReadMessagesParams): Promise<ReadMessagesState> => {
    const target = this.parseTarget(params.channelId);
    const limit = Math.min(params.limit ?? DEFAULT_BOT_HISTORY_LIMIT, MAX_FEISHU_HISTORY_LIMIT);
    const startTimeMs = target.threadId
      ? parseTimeBoundMs(params.startTime, 'startTime')
      : undefined;
    const endTimeMs = target.threadId ? parseTimeBoundMs(params.endTime, 'endTime') : undefined;

    // Feishu defaults to `ByCreateTimeAsc`, so an unsorted first page is the
    // OLDEST messages in the chat — in any group past the 50-message cap the
    // model would get the chat's beginnings instead of what was just said.
    // Ask for newest-first, then flip the page so the tool's documented
    // chronological order holds within the window. The same `sortType` goes on
    // every cursor follow-up because Feishu requires it to stay constant.
    //
    // Lark REST rejects `start_time` / `end_time` on `container_id_type=thread`,
    // so for threads we omit them on the wire and paginate + filter client-side.
    let rawItems: any[];
    let hasMore: boolean;
    let nextCursor: string | undefined;

    if (target.threadId && (startTimeMs !== undefined || endTimeMs !== undefined)) {
      const rawCursor =
        params.cursor ??
        (params.before?.startsWith(FEISHU_PAGE_OFFSET_PREFIX) ? params.before : undefined);
      const initialCursor = decodeThreadPageCursor(rawCursor);
      const matched: any[] = [];
      let pageToken = initialCursor.pageToken;
      let pageSkip = initialCursor.skip;
      hasMore = false;
      nextCursor = undefined;

      for (let page = 0; page < MAX_THREAD_TIME_FILTER_PAGES; page++) {
        const requestPageToken = pageToken;
        const currentSkip = pageSkip;
        pageSkip = 0;

        const res = await this.api
          .listMessages(target.threadId, {
            containerIdType: 'thread',
            pageSize: Math.min(Math.max(limit, 50), MAX_FEISHU_HISTORY_LIMIT),
            pageToken: requestPageToken,
            sortType: 'ByCreateTimeDesc',
          })
          .catch((error) => {
            throw explainHistoryReadError(error);
          });

        let passedStartBound = false;
        let stoppedAtIndex = -1;
        for (let i = currentSkip; i < res.items.length; i++) {
          const item = res.items[i];
          const createMs = Number(item?.create_time);
          if (!Number.isFinite(createMs) || createMs <= 0) continue;
          if (endTimeMs !== undefined && createMs > endTimeMs) continue;
          if (startTimeMs !== undefined && createMs < startTimeMs) {
            passedStartBound = true;
            break;
          }
          matched.push(item);
          if (matched.length >= limit) {
            stoppedAtIndex = i;
            break;
          }
        }

        let hasRemainingOnPage = false;
        if (stoppedAtIndex >= 0 && stoppedAtIndex < res.items.length - 1) {
          for (let j = stoppedAtIndex + 1; j < res.items.length; j++) {
            const nextCreateMs = Number(res.items[j]?.create_time);
            if (!Number.isFinite(nextCreateMs) || nextCreateMs <= 0) continue;
            if (startTimeMs !== undefined && nextCreateMs < startTimeMs) {
              passedStartBound = true;
              break;
            }
            hasRemainingOnPage = true;
            break;
          }
        }

        if (hasRemainingOnPage) {
          hasMore = true;
          nextCursor = encodeThreadPageCursor(stoppedAtIndex + 1, requestPageToken);
        } else {
          hasMore = Boolean(res.hasMore && !passedStartBound);
          nextCursor = hasMore ? res.pageToken : undefined;
        }

        if (passedStartBound || matched.length >= limit || !res.hasMore || !res.pageToken) {
          break;
        }
        pageToken = res.pageToken;
      }

      rawItems = matched;
    } else {
      const result = await this.api
        .listMessages(target.threadId ?? target.chatId ?? params.channelId, {
          ...(target.threadId
            ? { containerIdType: 'thread' as const }
            : { endTime: params.endTime, startTime: params.startTime }),
          pageSize: limit,
          pageToken: params.cursor,
          sortType: 'ByCreateTimeDesc',
        })
        .catch((error) => {
          throw explainHistoryReadError(error);
        });
      rawItems = result.items;
      hasMore = result.hasMore;
      nextCursor = result.pageToken;
    }

    const items = [...rawItems].reverse();
    const authors = await resolveFeishuMessageAuthors(items, {
      api: this.api,
      applicationId: this.identityOptions.applicationId ?? '',
      callerAgentId: this.identityOptions.callerAgentId,
      callerAgentVisibility: this.identityOptions.callerAgentVisibility,
      chatId: target.chatId,
      currentAgentName: this.identityOptions.currentAgentName,
      db: this.identityOptions.db,
      platform: this.platformName,
      userId: this.identityOptions.userId,
      workspaceId: this.identityOptions.workspaceId,
    });
    const messages: MessageItem[] = items.map((msg, index) => {
      const projected = projectLarkRestMessage(msg, {
        defaultChatId: target.chatId ?? params.channelId,
      });
      return {
        author: authors[index],
        content: projected.text,
        id: projected.messageId,
        replyTo: projected.parentId ?? projected.rootId ?? undefined,
        timestamp:
          projected.createTime && projected.createTime !== '0'
            ? new Date(Number(projected.createTime)).toISOString()
            : new Date().toISOString(),
      };
    });
    return {
      channelId: params.channelId,
      hasMore,
      messages,
      nextCursor,
      platform: this.platformName,
      totalFetched: messages.length,
    };
  };

  /**
   * Read a docx document (or the docx a wiki node wraps) as plain text.
   * Reads use the app's own tenant token, so the document has to be
   * visible to the *app* — see `DOCUMENT_READ_ERROR_HINTS['1770032']`.
   */
  readDocument = async (params: ReadDocumentParams): Promise<ReadDocumentState> => {
    const target = resolveDocumentTarget(params);

    const kindHint = UNREADABLE_KIND_HINTS[target.kind];
    if (kindHint) throw new Error(`Cannot read ${target.url ?? target.token}: ${kindHint}.`);

    let documentId = target.token;
    let wikiTitle: string | undefined;
    if (target.kind === 'wiki') {
      // A wiki URL names a tree node; the docx endpoints want the object
      // behind it. Resolving needs `wiki:wiki:readonly` on top of the docx scope.
      const node = await this.api.getWikiNode(target.token).catch((error) => {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)} — resolving a wiki link needs the \`wiki:wiki:readonly\` scope and the app must have access to that knowledge space.`,
        );
      });
      if (node.objType !== 'docx' || !node.objToken) {
        throw new Error(
          `Wiki node ${target.token} wraps a "${node.objType ?? 'unknown'}" object; only docx pages can be read.`,
        );
      }
      documentId = node.objToken;
      wikiTitle = node.title;
    }

    const rawContent = await this.api.getDocxRawContent(documentId).catch((error) => {
      throw explainDocumentReadError(error);
    });
    // Title is nice-to-have: if the metadata call fails after the body
    // succeeded, still return the body rather than the whole read failing.
    const meta = await this.api.getDocxDocument(documentId).catch(() => undefined);

    const truncated = rawContent.length > MAX_FEISHU_DOCUMENT_CHARS;
    return {
      content: truncated ? rawContent.slice(0, MAX_FEISHU_DOCUMENT_CHARS) : rawContent,
      documentId,
      kind: target.kind,
      platform: this.platformName,
      title: meta?.title ?? wikiTitle,
      truncated,
      url: target.url,
    };
  };

  private assertNotDocCommentMessageOp(op: string, messageId: string): void {
    const bound = this.decodeBoundThread();
    if (bound?.kind === 'doc-comment' || messageId.trim().startsWith('whole:')) {
      throw new Error(
        `Cannot call IM ${op} on a document comment thread (messageId="${messageId}"). Document comment replies are managed automatically.`,
      );
    }
  }

  editMessage = async (params: EditMessageParams): Promise<EditMessageState> => {
    this.assertNotDocCommentMessageOp('editMessage', params.messageId);
    await this.api.editMessage(params.messageId, params.content);
    return { messageId: params.messageId, success: true };
  };

  deleteMessage = async (params: DeleteMessageParams): Promise<DeleteMessageState> => {
    this.assertNotDocCommentMessageOp('deleteMessage', params.messageId);
    await this.api.deleteMessage(params.messageId);
    return { messageId: params.messageId, success: true };
  };

  searchMessages = async (_params: SearchMessagesParams): Promise<SearchMessagesState> => {
    throw new PlatformUnsupportedError(this.platformName, 'searchMessages');
  };

  // ==================== Reactions ====================

  reactToMessage = async (params: ReactToMessageParams): Promise<ReactToMessageState> => {
    this.assertNotDocCommentMessageOp('reactToMessage', params.messageId);
    // The tool schema asks for unicode because every other platform takes it;
    // Feishu takes a named `emoji_type` (see `./reactionEmoji`). Unlike the
    // bridge's fire-and-forget progress reactions, a tool call must not fail
    // silently — tell the model which names exist so it can pick another.
    const emojiType = toFeishuEmojiType(params.emoji);
    if (!emojiType) {
      throw new Error(
        `${this.platformName} has no reaction matching "${params.emoji}". ` +
          `It accepts a fixed emoji set, named rather than unicode: ${supportedFeishuEmojiTypes().join(', ')}.`,
      );
    }
    await this.api.addReaction(params.messageId, emojiType);
    return { messageId: params.messageId, success: true };
  };

  getReactions = async (_params: GetReactionsParams): Promise<GetReactionsState> => {
    throw new PlatformUnsupportedError(this.platformName, 'getReactions');
  };

  // ==================== Pin Management ====================

  pinMessage = async (_params: PinMessageParams): Promise<PinMessageState> => {
    throw new PlatformUnsupportedError(this.platformName, 'pinMessage');
  };

  unpinMessage = async (_params: UnpinMessageParams): Promise<UnpinMessageState> => {
    throw new PlatformUnsupportedError(this.platformName, 'unpinMessage');
  };

  listPins = async (_params: ListPinsParams): Promise<ListPinsState> => {
    throw new PlatformUnsupportedError(this.platformName, 'listPins');
  };

  // ==================== Channel Management ====================

  getChannelInfo = async (params: GetChannelInfoParams): Promise<GetChannelInfoState> => {
    const target = this.parseTarget(params.channelId);
    const chatId = target.chatId;
    if (!chatId) {
      throw new Error(
        `Cannot fetch channel info for Lark thread "${params.channelId}" without a chat ID (oc_...).`,
      );
    }
    const chat = await this.api.getChatInfo(chatId);
    return {
      description: chat.description ?? undefined,
      id: chatId,
      memberCount: chat.user_count ?? undefined,
      name: chat.name ?? undefined,
      type: chat.chat_mode ?? 'group',
    };
  };

  listChannels = async (_params: ListChannelsParams): Promise<ListChannelsState> => {
    throw new PlatformUnsupportedError(this.platformName, 'listChannels');
  };

  // ==================== Member Information ====================

  getMemberInfo = async (params: GetMemberInfoParams): Promise<GetMemberInfoState> => {
    const user = await this.api.getUserInfo(params.memberId).catch((error) => {
      throw explainMemberInfoError(error);
    });
    return {
      displayName: user?.name ?? undefined,
      id: params.memberId,
      username: user?.name ?? undefined,
    };
  };

  // ==================== Thread Operations ====================

  createThread = async (_params: CreateThreadParams): Promise<CreateThreadState> => {
    throw new PlatformUnsupportedError(this.platformName, 'createThread');
  };

  listThreads = async (_params: ListThreadsParams): Promise<ListThreadsState> => {
    throw new PlatformUnsupportedError(this.platformName, 'listThreads');
  };

  replyToThread = async (params: ReplyToThreadParams): Promise<ReplyToThreadState> => {
    if (!params.content?.trim() && (!params.attachments || params.attachments.length === 0)) {
      throw new Error('Cannot reply to Lark thread: content or attachments is required.');
    }

    const trimmed = params.threadId.trim();
    const bound = this.decodeBoundThread();
    const boundChat = bound?.kind === 'doc-comment' ? undefined : bound;

    let replyTarget: LarkThreadReplyTarget;
    let fallbackChatId = boundChat?.chatId ?? trimmed;

    if (isEncodedLarkThreadId(trimmed)) {
      const decoded = decodeLarkThreadId(trimmed, this.platformName);
      if (decoded.kind === 'doc-comment') {
        throw new Error(
          `Cannot reply to Lark thread "${params.threadId}": document comment threads are not IM topic threads.`,
        );
      }
      const selected = selectLarkThreadReplyTarget({
        rootMessageId: decoded.rootMessageId,
        threadId: decoded.threadId,
      });
      if (!selected) {
        throw new Error(`Cannot reply to Lark thread "${params.threadId}": not a topic thread ID.`);
      }
      if (
        decoded.rootMessageId &&
        !this.isTrustedBoundRoot(boundChat, decoded.rootMessageId, decoded.chatId, decoded.threadId)
      ) {
        await this.verifyMessageDestination(decoded.rootMessageId, {
          chatId: decoded.chatId,
          label: 'Thread root message',
          threadId: decoded.threadId,
        });
      }
      replyTarget = selected;
      fallbackChatId = decoded.chatId;
    } else if (trimmed.startsWith('omt_')) {
      replyTarget = selectLarkThreadReplyTarget({
        rootMessageId: boundChat?.threadId === trimmed ? boundChat.rootMessageId : undefined,
        threadId: trimmed,
      })!;
    } else if (boundChat) {
      if (!this.isTrustedBoundRoot(boundChat, trimmed, boundChat.chatId, boundChat.threadId)) {
        await this.verifyMessageDestination(trimmed, {
          chatId: boundChat.chatId,
          label: 'Explicit thread target message',
          threadId: boundChat.threadId,
        });
      }
      replyTarget = {
        fallbackMessageId:
          boundChat.threadId && boundChat.rootMessageId && boundChat.rootMessageId !== trimmed
            ? boundChat.rootMessageId
            : undefined,
        messageId: trimmed,
        replyInThread: Boolean(boundChat.threadId),
        ...(boundChat.threadId ? { threadId: boundChat.threadId } : {}),
      };
    } else if (bound?.kind === 'doc-comment') {
      throw new Error(
        `Cannot use IM thread replies on a document comment thread ("${params.threadId}").`,
      );
    } else {
      replyTarget = { messageId: trimmed, replyInThread: false };
    }

    const resolvedTarget = await resolveLarkThreadReplyTarget(this.api, replyTarget);
    let messageId: string | undefined;
    if (params.content?.trim()) {
      const result = await replyLarkText(this.api, resolvedTarget, params.content);
      messageId = result.messageId;
    }
    let attachments: AttachmentSendResult | undefined;
    if (params.attachments?.length) {
      attachments = await sendFeishuAttachments(
        this.api,
        fallbackChatId,
        params.attachments,
        resolvedTarget,
      );
      warnAttachmentFailures(
        `bot-platform:${this.platformName}:replyToThread`,
        attachments.failures,
      );
    }
    return {
      messageId,
      threadId: params.threadId,
      ...attachmentDeliveryState(attachments),
    };
  };

  // ==================== Platform-Specific: Polls ====================

  createPoll = async (_params: CreatePollParams): Promise<CreatePollState> => {
    throw new PlatformUnsupportedError(this.platformName, 'createPoll');
  };
}
