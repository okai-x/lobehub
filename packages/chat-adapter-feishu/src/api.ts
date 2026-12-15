import type {
  LarkComment,
  LarkCommentElement,
  LarkCommentReply,
  LarkDocCommentRef,
} from './docComment';

const BASE_URLS: Record<string, string> = {
  feishu: 'https://open.feishu.cn/open-apis',
  lark: 'https://open.larksuite.com/open-apis',
};

const MAX_TEXT_LENGTH = 4000;

/** One scope the app declared, from `GET /application/v6/scopes`. */
export interface LarkAppScope {
  /** `1` granted, `2` declared but not granted yet. */
  grantStatus: number;
  scopeName: string;
  scopeType: 'tenant' | 'user';
}

export class LarkApiError extends Error {
  readonly code?: number;
  readonly httpStatus: number;
  readonly permissionViolations?: string[];

  constructor(
    message: string,
    options: { code?: number; httpStatus: number; permissionViolations?: string[] },
  ) {
    super(message);
    this.name = 'LarkApiError';
    this.code = options.code;
    this.httpStatus = options.httpStatus;
    this.permissionViolations = options.permissionViolations;
  }
}

export function larkErrorCode(error: unknown): number | undefined {
  if (error instanceof LarkApiError && typeof error.code === 'number') {
    return error.code;
  }
  const message = error instanceof Error ? error.message : String(error);
  const jsonCode = /"code"\s*:\s*(\d+)/.exec(message);
  if (jsonCode) return Number(jsonCode[1]);
  const apiFailed = /failed:\s*(?:\d{3}\s+)?(\d{4,})\b/.exec(message);
  if (apiFailed) return Number(apiFailed[1]);
  const standalone = /\b(99991672|230027|230073|230110|232033|41050)\b/.exec(message);
  if (standalone) return Number(standalone[1]);
  return undefined;
}

const LARK_ROSTER_PERMISSION_ERROR_CODES = new Set([230_027, 232_033, 99_991_672]);

/**
 * Classify Lark/Feishu chat-member roster errors (`GET /im/v1/chats/:id/members`)
 * that represent a non-transient permission denial rather than a retryable failure:
 * - `230027`: missing permission scope
 * - `232033`: external-group chat-members permission denial
 * - `99991672`: app lacks required API scope
 * - or explicit permission-violation / access-denied error payloads.
 */
export function isLarkRosterPermissionError(error: unknown): boolean {
  const code = larkErrorCode(error);
  if (code !== undefined && LARK_ROSTER_PERMISSION_ERROR_CODES.has(code)) {
    return true;
  }
  if (error instanceof LarkApiError && error.permissionViolations?.length) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('Access denied') ||
    message.includes('Permission denied') ||
    message.includes('permission_violations')
  );
}

/**
 * `LARK_API_BASE_URL` redirects every call (auth included) to a stand-in Open
 * API — the seam a local acceptance run uses to drive the real client without
 * a Feishu tenant. Unset in production, where the platform picks the host.
 */
const resolveBaseUrl = (platform: string): string => {
  const override =
    typeof process === 'undefined' ? undefined : process.env?.LARK_API_BASE_URL?.trim();
  if (override) return override.replace(/\/$/, '');
  return BASE_URLS[platform] || BASE_URLS.lark;
};

/**
 * Lightweight wrapper around the Lark/Feishu Open API.
 *
 * Auth: app_id + app_secret -> tenant_access_token (cached, auto-refreshed).
 */
export class LarkApiClient {
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly baseUrl: string;

  private cachedToken?: string;
  private tokenExpiresAt = 0;

  constructor(appId: string, appSecret: string, platform: string = 'lark') {
    this.appId = appId;
    this.appSecret = appSecret;
    this.baseUrl = resolveBaseUrl(platform);
  }

  // ------------------------------------------------------------------
  // Messages
  // ------------------------------------------------------------------

  /**
   * Send a text message. `receiveIdType` says what `receiveId` is: a chat
   * (`chat_id`, the default) or a user (`open_id`, which opens the bot's
   * private chat with them).
   */
  async sendMessage(
    receiveId: string,
    text: string,
    receiveIdType: 'chat_id' | 'open_id' = 'chat_id',
  ): Promise<{ messageId: string; raw: any }> {
    const data = await this.call('POST', `/im/v1/messages?receive_id_type=${receiveIdType}`, {
      content: JSON.stringify({ text: this.truncateText(text) }),
      msg_type: 'text',
      receive_id: receiveId,
    });
    return { messageId: data.data.message_id, raw: data.data };
  }

  async editMessage(messageId: string, text: string): Promise<{ raw: any }> {
    const data = await this.call('PUT', `/im/v1/messages/${messageId}`, {
      content: JSON.stringify({ text: this.truncateText(text) }),
      msg_type: 'text',
    });
    return { raw: data.data };
  }

  async deleteMessage(messageId: string): Promise<void> {
    await this.call('DELETE', `/im/v1/messages/${messageId}`, {});
  }

  async getMessage(messageId: string): Promise<any> {
    const data = await this.call('GET', `/im/v1/messages/${messageId}`, {});
    return data.data;
  }

  /**
   * List messages in a chat or topic thread (`container_id_type=chat|thread`).
   *
   * `sortType` defaults to `ByCreateTimeAsc` on Feishu's side, i.e. the FIRST
   * page is the OLDEST messages in the container. A caller that wants "what was
   * just discussed" must ask for `ByCreateTimeDesc` — and keep passing the
   * same value on every `pageToken` follow-up, which Feishu requires.
   *
   * Lark OpenAPI rejects `start_time` / `end_time` when `containerIdType === 'thread'`,
   * so time bounds are omitted automatically for thread containers.
   */
  async listMessages(
    containerId: string,
    options?: {
      containerIdType?: 'chat' | 'thread';
      endTime?: string;
      pageSize?: number;
      pageToken?: string;
      signal?: AbortSignal;
      sortType?: 'ByCreateTimeAsc' | 'ByCreateTimeDesc';
      startTime?: string;
    },
  ): Promise<{ items: any[]; hasMore: boolean; pageToken?: string }> {
    const containerIdType = options?.containerIdType ?? 'chat';
    const params = new URLSearchParams({
      container_id_type: containerIdType,
      container_id: containerId,
    });
    if (options?.pageSize) params.set('page_size', String(options.pageSize));
    if (options?.pageToken) params.set('page_token', options.pageToken);
    if (options?.sortType) params.set('sort_type', options.sortType);
    if (containerIdType !== 'thread') {
      if (options?.startTime) params.set('start_time', options.startTime);
      if (options?.endTime) params.set('end_time', options.endTime);
    }

    const data = await this.call(
      'GET',
      `/im/v1/messages?${params.toString()}`,
      {},
      options?.signal,
    );
    return {
      hasMore: data.data.has_more,
      items: data.data.items || [],
      pageToken: data.data.page_token,
    };
  }

  async replyMessage(
    messageId: string,
    text: string,
    options?: { replyInThread?: boolean },
  ): Promise<{ messageId: string; raw: any }> {
    const data = await this.call('POST', `/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      content: JSON.stringify({ text: this.truncateText(text) }),
      msg_type: 'text',
      ...(options?.replyInThread ? { reply_in_thread: true } : {}),
    });
    return { messageId: data.data.message_id, raw: data.data };
  }

  /**
   * Add a reaction. Returns the `reaction_id` the delete endpoint needs —
   * it is only ever handed out here, so a caller that intends to remove its
   * own reaction later has to keep it.
   */
  async addReaction(messageId: string, emojiType: string): Promise<{ reactionId: string }> {
    const data = await this.call('POST', `/im/v1/messages/${messageId}/reactions`, {
      reaction_type: { emoji_type: emojiType },
    });
    return { reactionId: data.data?.reaction_id };
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    await this.call('DELETE', `/im/v1/messages/${messageId}/reactions/${reactionId}`, {});
  }

  // ------------------------------------------------------------------
  // Chat info
  // ------------------------------------------------------------------

  async getChatInfo(chatId: string): Promise<any> {
    const data = await this.call('GET', `/im/v1/chats/${chatId}`, {});
    return data.data;
  }

  async listChatMembers(
    chatId: string,
    options?: { pageSize?: number; pageToken?: string; signal?: AbortSignal },
  ): Promise<{
    hasMore: boolean;
    items: Array<{ member_id: string; name: string }>;
    pageToken?: string;
  }> {
    const params = new URLSearchParams({ member_id_type: 'open_id' });
    if (options?.pageSize) params.set('page_size', String(options.pageSize));
    if (options?.pageToken) params.set('page_token', options.pageToken);

    const data = await this.call(
      'GET',
      `/im/v1/chats/${chatId}/members?${params.toString()}`,
      {},
      options?.signal,
    );
    return {
      hasMore: Boolean(data.data?.has_more),
      items: Array.isArray(data.data?.items) ? data.data.items : [],
      pageToken: data.data?.page_token || undefined,
    };
  }

  async getBotInfo(): Promise<any> {
    const data = await this.call('GET', '/bot/v3/info', {});
    return data.bot;
  }

  /**
   * Resolve the `open_id` of the human who owns this Feishu / Lark app.
   *
   * Why this exists: an `open_id` is scoped to a single application, so no
   * console page can ever show a person their own id for THIS bot — the only
   * other way to learn it is to message the bot and read the sender id back.
   * For a self-built app the platform does know one relevant human, the app's
   * owner (and, separately, its creator), which is normally the same person
   * configuring the channel.
   *
   * The call authenticates with the app's own tenant token, so the id that
   * comes back is already scoped to this app — the exact value inbound
   * webhooks carry as `sender_id.open_id`.
   *
   * Needs `application:application:self_manage` (already part of the
   * documented Batch Import scope list) or `admin:app.info:readonly`. `lang`
   * is a required query parameter; the value only selects the language of the
   * human-readable fields, which we ignore.
   *
   * @see https://open.feishu.cn/document/server-docs/application-v6/application/get
   */
  async getAppOwnerId(): Promise<{ openId: string; source: 'creator' | 'owner' } | null> {
    const data = await this.call(
      'GET',
      `/application/v6/applications/${this.appId}?lang=zh_cn&user_id_type=open_id`,
      {},
    );
    const app = data.data?.app;
    if (!app) return null;

    // `owner.owner_id` is the current owner, which the console lets an admin
    // transfer; `creator_id` is whoever first created the app. Prefer the
    // owner and fall back to the creator, but only accept `ou_`-prefixed
    // values: the owner slot can also hold a tenant-level or partner entry,
    // which is not a person and would never match an inbound sender id.
    const candidates: Array<{ source: 'creator' | 'owner'; value: unknown }> = [
      { source: 'owner', value: app.owner?.owner_id },
      { source: 'creator', value: app.creator_id },
    ];
    for (const { source, value } of candidates) {
      if (typeof value === 'string' && value.startsWith('ou_')) return { openId: value, source };
    }
    return null;
  }

  /**
   * The scopes this app has declared, as the tenant sees them. `grantStatus`
   * is Lark's own enum: `1` granted, `2` not granted (declared in the console
   * but not yet released or approved). A scope the app never declared is not
   * listed at all. `scopeType` says which token the scope applies to; Lark
   * omits it on older responses, which only ever listed tenant scopes.
   *
   * Lark documents no permission requirement for this call: any tenant token
   * of the app may read its own scopes.
   *
   * @see https://open.feishu.cn/document/server-docs/application-v6/scope/list
   */
  async listAppScopes(): Promise<LarkAppScope[]> {
    const data = await this.call('GET', '/application/v6/scopes', {});
    const scopes: unknown = data.data?.scopes;
    if (!Array.isArray(scopes)) return [];
    return scopes.flatMap((entry): LarkAppScope[] => {
      if (!entry || typeof entry.scope_name !== 'string') return [];
      return [
        {
          grantStatus: typeof entry.grant_status === 'number' ? entry.grant_status : 0,
          scopeName: entry.scope_name,
          scopeType: entry.scope_type === 'user' ? 'user' : 'tenant',
        },
      ];
    });
  }

  async getUserInfo(
    openId: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ name?: string } | null> {
    const userIdType = openId.startsWith('ou_')
      ? 'open_id'
      : openId.startsWith('on_')
        ? 'union_id'
        : 'user_id';

    const data = await this.call(
      'GET',
      `/contact/v3/users/${openId}?user_id_type=${userIdType}`,
      {},
      options?.signal,
    );
    const user = data.data?.user;
    if (!user) return null;

    const name = user.name || user.display_name || user.nickname || user.en_name;
    return name ? { name } : null;
  }

  // ------------------------------------------------------------------
  // Outbound media + non-text messages
  // ------------------------------------------------------------------

  /**
   * Upload an image to Lark/Feishu's message-scoped image store. Returns the
   * `image_key` you'd pass through `sendMessageWithMsgType(chatId, 'image',
   * JSON.stringify({ image_key }))` to actually deliver it.
   *
   * See: https://open.feishu.cn/document/server-docs/im-v1/image/create
   */
  async uploadImage(buffer: Buffer, name?: string): Promise<{ image_key: string }> {
    const form = new FormData();
    form.append('image_type', 'message');
    form.append(
      'image',
      new Blob([new Uint8Array(buffer)], { type: 'application/octet-stream' }),
      name ?? 'image',
    );
    const data = await this.callMultipart('/im/v1/images', form);
    return { image_key: data.data.image_key };
  }

  /**
   * Upload a file (or audio / video / generic stream) to Lark/Feishu's
   * message-scoped file store. `fileType` controls how the receiver
   * previews the file. Returns the `file_key` you'd pass through
   * `sendMessageWithMsgType(chatId, 'file', JSON.stringify({ file_key }))`
   * (or `'audio' | 'media'` depending on the source).
   *
   * See: https://open.feishu.cn/document/server-docs/im-v1/file/create
   */
  async uploadFile(
    buffer: Buffer,
    name: string,
    fileType: 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream',
  ): Promise<{ file_key: string }> {
    const form = new FormData();
    form.append('file_type', fileType);
    form.append('file_name', name);
    form.append(
      'file',
      new Blob([new Uint8Array(buffer)], { type: 'application/octet-stream' }),
      name,
    );
    const data = await this.callMultipart('/im/v1/files', form);
    return { file_key: data.data.file_key };
  }

  /**
   * Send a non-text Lark/Feishu message. `content` must already be the
   * platform-specific JSON-stringified payload (e.g. `{"image_key":"..."}`
   * for `msg_type='image'`).
   *
   * See: https://open.feishu.cn/document/server-docs/im-v1/message/create
   */
  async sendMessageWithMsgType(
    chatId: string,
    msgType: 'image' | 'file' | 'audio' | 'media',
    content: string,
  ): Promise<{ messageId: string; raw: any }> {
    const data = await this.call('POST', '/im/v1/messages?receive_id_type=chat_id', {
      content,
      msg_type: msgType,
      receive_id: chatId,
    });
    return { messageId: data.data.message_id, raw: data.data };
  }

  /**
   * Reply with a non-text Lark/Feishu message (`image` / `file` / `audio` / `media`),
   * optionally inside a topic thread (`reply_in_thread: true`).
   *
   * See: https://open.feishu.cn/document/server-docs/im-v1/message/reply
   */
  async replyMessageWithMsgType(
    messageId: string,
    msgType: 'image' | 'file' | 'audio' | 'media',
    content: string,
    options?: { replyInThread?: boolean },
  ): Promise<{ messageId: string; raw: any }> {
    const data = await this.call('POST', `/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      content,
      msg_type: msgType,
      ...(options?.replyInThread ? { reply_in_thread: true } : {}),
    });
    return { messageId: data.data.message_id, raw: data.data };
  }

  // ------------------------------------------------------------------
  // Media / Resource download
  // ------------------------------------------------------------------

  /**
   * Download a message resource (image, file, audio, video, sticker).
   *
   * @see https://open.feishu.cn/document/server-docs/im-v1/message-attachment/get
   * @param messageId - The message_id that contains the resource
   * @param fileKey   - file_key or image_key from the message content
   * @param type      - Resource type: 'image' | 'file'
   */
  async downloadResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
  ): Promise<Buffer> {
    const token = await this.getTenantAccessToken();
    const url = `${this.baseUrl}/im/v1/messages/${messageId}/resources/${fileKey}?type=${type}`;

    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      method: 'GET',
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Lark downloadResource failed: ${response.status} ${text}`);
    }

    return Buffer.from(await response.arrayBuffer());
  }

  // ------------------------------------------------------------------
  // Cloud documents (docx / wiki)
  // ------------------------------------------------------------------

  /**
   * Metadata of a docx document: title + revision. Needs
   * `docx:document:readonly` (or `docx:document`) on the app, AND the
   * document must be visible to the app — via a group the bot is in, or by
   * adding the app as a collaborator.
   *
   * @see https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document/get
   */
  async getDocxDocument(
    documentId: string,
  ): Promise<{ documentId: string; revisionId?: number; title?: string }> {
    const data = await this.call('GET', `/docx/v1/documents/${documentId}`, {});
    const doc = data.data?.document ?? {};
    return {
      documentId: doc.document_id ?? documentId,
      revisionId: doc.revision_id,
      title: doc.title,
    };
  }

  /**
   * Plain-text body of a docx document (headings, paragraphs, table cells
   * flattened into text — no block structure). Same scope as
   * {@link getDocxDocument}. Rate-limited to 5 req/s per app.
   *
   * @see https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document/raw_content
   */
  async getDocxRawContent(documentId: string): Promise<string> {
    const data = await this.call('GET', `/docx/v1/documents/${documentId}/raw_content`, {});
    return typeof data.data?.content === 'string' ? data.data.content : '';
  }

  /**
   * Resolve a wiki node token to the underlying object it wraps. A wiki
   * link (`/wiki/<token>`) is a tree node, not a document; the document
   * token to feed the docx endpoints is `obj_token` (when `obj_type` is
   * `docx`). Needs `wiki:wiki:readonly` (or `wiki:wiki`) on the app.
   *
   * @see https://open.feishu.cn/document/server-docs/docs/wiki-v2/space-node/get_node
   */
  async getWikiNode(
    token: string,
  ): Promise<{ nodeToken: string; objToken?: string; objType?: string; title?: string }> {
    const params = new URLSearchParams({ token });
    const data = await this.call('GET', `/wiki/v2/spaces/get_node?${params.toString()}`, {});
    const node = data.data?.node ?? {};
    return {
      nodeToken: node.node_token ?? token,
      objToken: node.obj_token,
      objType: node.obj_type,
      title: node.title,
    };
  }

  // ------------------------------------------------------------------
  // Cloud document / sheet / Base comments (drive v1)
  // ------------------------------------------------------------------

  /**
   * Fetch Drive file metadata (including the tenant-specific canonical URL and
   * title) via `POST /drive/v1/metas/batch_query` with `with_url=true`.
   * Requires `drive:drive.metadata:readonly` on the app.
   *
   * @see https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/drive-v1/meta/batch_query
   */
  async getFileMeta(
    ref: Pick<LarkDocCommentRef, 'fileToken' | 'fileType'>,
    options?: { signal?: AbortSignal },
  ): Promise<{ docToken: string; docType: string; title?: string; url?: string } | null> {
    const data = await this.call(
      'POST',
      '/drive/v1/metas/batch_query',
      {
        request_docs: [{ doc_token: ref.fileToken, doc_type: ref.fileType }],
        with_url: true,
      },
      options?.signal,
    );
    const metas = Array.isArray(data.data?.metas) ? data.data.metas : [];
    const meta = metas.find((entry: any) => entry?.doc_token === ref.fileToken) ?? metas[0];
    if (!meta) return null;
    return {
      docToken: typeof meta.doc_token === 'string' ? meta.doc_token : ref.fileToken,
      docType: typeof meta.doc_type === 'string' ? meta.doc_type : ref.fileType,
      title: typeof meta.title === 'string' && meta.title ? meta.title : undefined,
      url: typeof meta.url === 'string' && meta.url ? meta.url : undefined,
    };
  }

  /**
   * Fetch all replies in a cloud document / sheet / Base comment thread.
   *
   * @see https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/drive-v1/file-comment-reply/list
   */
  async listCommentReplies(
    ref: LarkDocCommentRef,
    options?: { maxPages?: number; pageSize?: number; signal?: AbortSignal },
  ): Promise<LarkCommentReply[]> {
    const maxPages = options?.maxPages ?? 10;
    const pageSize = options?.pageSize ?? 100;
    const replies: LarkCommentReply[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < maxPages; page++) {
      const params = new URLSearchParams({
        file_type: ref.fileType,
        page_size: String(pageSize),
        user_id_type: 'open_id',
      });
      if (pageToken) params.set('page_token', pageToken);

      const data = await this.call(
        'GET',
        `/drive/v1/files/${encodeURIComponent(ref.fileToken)}/comments/${encodeURIComponent(ref.commentId)}/replies?${params.toString()}`,
        {},
        options?.signal,
      );
      const items = Array.isArray(data.data?.items) ? data.data.items : [];
      for (const item of items) {
        replies.push(LarkApiClient.parseCommentReply(item));
      }

      if (!data.data?.has_more || !data.data?.page_token) break;
      pageToken = data.data.page_token;
    }

    return replies;
  }

  /**
   * Fetch a single comment's metadata (`quote`, `is_whole`, `is_solved`, initial
   * replies) via `comments/batch_query`, which supports both anchored and
   * whole-document comments across doc, docx, sheet, bitable, slides, and file.
   *
   * @see https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/drive-v1/file-comment/batch_query
   */
  async getComment(
    ref: LarkDocCommentRef,
    options?: { signal?: AbortSignal },
  ): Promise<LarkComment | null> {
    const params = new URLSearchParams({
      file_type: ref.fileType,
      user_id_type: 'open_id',
    });
    const data = await this.call(
      'POST',
      `/drive/v1/files/${encodeURIComponent(ref.fileToken)}/comments/batch_query?${params.toString()}`,
      { comment_ids: [ref.commentId] },
      options?.signal,
    );
    const items = Array.isArray(data.data?.items) ? data.data.items : [];
    const item = items.find((entry: any) => entry?.comment_id === ref.commentId) ?? items[0];
    if (!item) return null;

    const rawReplies = Array.isArray(item.reply_list?.replies) ? item.reply_list.replies : [];
    return {
      commentId: item.comment_id ?? ref.commentId,
      createTime: typeof item.create_time === 'number' ? item.create_time : undefined,
      hasMore: Boolean(item.has_more),
      isSolved: typeof item.is_solved === 'boolean' ? item.is_solved : undefined,
      isWhole: Boolean(item.is_whole),
      pageToken: typeof item.page_token === 'string' ? item.page_token : undefined,
      quote: typeof item.quote === 'string' && item.quote ? item.quote : undefined,
      replies: rawReplies.map((reply: any) => LarkApiClient.parseCommentReply(reply)),
      updateTime: typeof item.update_time === 'number' ? item.update_time : undefined,
      userId: typeof item.user_id === 'string' ? item.user_id : undefined,
    };
  }

  /**
   * Post a reply to an anchored comment thread.
   *
   * @see https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/drive-v1/file-comment-reply/create
   */
  async createCommentReply(
    ref: LarkDocCommentRef,
    elements: LarkCommentElement[],
  ): Promise<{ replyId: string }> {
    const params = new URLSearchParams({
      file_type: ref.fileType,
      user_id_type: 'open_id',
    });
    const data = await this.call(
      'POST',
      `/drive/v1/files/${encodeURIComponent(ref.fileToken)}/comments/${encodeURIComponent(ref.commentId)}/replies?${params.toString()}`,
      { content: { elements } },
    );
    return { replyId: data.data?.reply_id ?? '' };
  }

  /**
   * Replace the content of an existing comment reply.
   *
   * @see https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/drive-v1/file-comment-reply/update
   */
  async updateCommentReply(
    ref: LarkDocCommentRef,
    replyId: string,
    elements: LarkCommentElement[],
  ): Promise<void> {
    const params = new URLSearchParams({
      file_type: ref.fileType,
      user_id_type: 'open_id',
    });
    await this.call(
      'PUT',
      `/drive/v1/files/${encodeURIComponent(ref.fileToken)}/comments/${encodeURIComponent(ref.commentId)}/replies/${encodeURIComponent(replyId)}?${params.toString()}`,
      { content: { elements } },
    );
  }

  /**
   * Delete a comment reply (used for best-effort placeholder cleanup).
   *
   * @see https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/drive-v1/file-comment-reply/delete
   */
  async deleteCommentReply(ref: LarkDocCommentRef, replyId: string): Promise<void> {
    const params = new URLSearchParams({ file_type: ref.fileType });
    await this.call(
      'DELETE',
      `/drive/v1/files/${encodeURIComponent(ref.fileToken)}/comments/${encodeURIComponent(ref.commentId)}/replies/${encodeURIComponent(replyId)}?${params.toString()}`,
      {},
    );
  }

  /**
   * Create a new whole-document comment. Whole-document comments reject
   * `POST .../replies` with 1069302, so answering a whole-document comment
   * opens a new whole-document comment that @-mentions the asker.
   *
   * @see https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/drive-v1/file-comment/create
   */
  async createWholeComment(
    ref: Omit<LarkDocCommentRef, 'commentId'>,
    elements: LarkCommentElement[],
  ): Promise<{ commentId: string; replyId: string }> {
    const params = new URLSearchParams({
      file_type: ref.fileType,
      user_id_type: 'open_id',
    });
    const data = await this.call(
      'POST',
      `/drive/v1/files/${encodeURIComponent(ref.fileToken)}/comments?${params.toString()}`,
      { reply_list: { replies: [{ content: { elements } }] } },
    );
    const commentId = data.data?.comment_id ?? '';
    const replyId = data.data?.reply_list?.replies?.[0]?.reply_id ?? '';
    return { commentId, replyId };
  }

  private static parseCommentReply(raw: any): LarkCommentReply {
    const rawElements = Array.isArray(raw?.content?.elements) ? raw.content.elements : [];
    const elements: LarkCommentElement[] = [];
    for (const el of rawElements) {
      if (!el || typeof el !== 'object') continue;
      if (el.type === 'text_run' && typeof el.text_run?.text === 'string') {
        elements.push({ text_run: { text: el.text_run.text }, type: 'text_run' });
      } else if (el.type === 'docs_link' && typeof el.docs_link?.url === 'string') {
        elements.push({ docs_link: { url: el.docs_link.url }, type: 'docs_link' });
      } else if (el.type === 'person' && typeof el.person?.user_id === 'string') {
        elements.push({ person: { user_id: el.person.user_id }, type: 'person' });
      }
    }
    return {
      content: { elements },
      createTime: typeof raw?.create_time === 'number' ? raw.create_time : undefined,
      replyId: typeof raw?.reply_id === 'string' ? raw.reply_id : '',
      updateTime: typeof raw?.update_time === 'number' ? raw.update_time : undefined,
      userId: typeof raw?.user_id === 'string' ? raw.user_id : undefined,
    };
  }

  // ------------------------------------------------------------------
  // Auth
  // ------------------------------------------------------------------

  async getTenantAccessToken(signal?: AbortSignal): Promise<string> {
    if (this.cachedToken && Date.now() < this.tokenExpiresAt) {
      return this.cachedToken;
    }

    const response = await fetch(`${this.baseUrl}/auth/v3/tenant_access_token/internal`, {
      body: JSON.stringify({ app_id: this.appId, app_secret: this.appSecret }),
      headers: { 'Content-Type': 'application/json' },
      method: 'POST',
      ...(signal ? { signal } : undefined),
    });

    if (!response.ok) {
      const text = await response.text();
      const parsed = LarkApiClient.parseJsonBody(text);
      throw new LarkApiError(`Lark auth failed: ${response.status} ${text}`, {
        code: typeof parsed?.code === 'number' ? parsed.code : undefined,
        httpStatus: response.status,
        permissionViolations: LarkApiClient.collectPermissionViolations(parsed?.error),
      });
    }

    const data: any = await response.json();
    if (data.code !== 0) {
      throw new LarkApiError(`Lark auth error: ${data.code} ${data.msg}`, {
        code: typeof data.code === 'number' ? data.code : undefined,
        httpStatus: response.status,
        permissionViolations: LarkApiClient.collectPermissionViolations(data.error),
      });
    }

    this.cachedToken = data.tenant_access_token;
    // Expire 5 minutes early to avoid edge cases
    this.tokenExpiresAt = Date.now() + (data.expire - 300) * 1000;

    return this.cachedToken!;
  }

  // ------------------------------------------------------------------
  // Internal
  // ------------------------------------------------------------------

  private truncateText(text: string): string {
    if (text.length > MAX_TEXT_LENGTH) return text.slice(0, MAX_TEXT_LENGTH - 3) + '...';
    return text;
  }

  /**
   * Flatten the `error` object Lark attaches to a failed response.
   *
   * `code` + `msg` alone are close to useless for the two failures operators
   * actually hit: a permission error says `230027 Permission denied` and
   * nothing about WHICH scope is missing — even though Lark puts exactly that
   * in `error.permission_violations`. Dropping it sent a real debugging session
   * hunting for a scope name in our own docs instead of reading it off the
   * response. `troubleshooter` is Lark's own log-id-scoped diagnosis link.
   */
  private static describeError(error: any): string {
    if (!error || typeof error !== 'object') return '';
    const parts: string[] = [];

    const violations = Array.isArray(error.permission_violations)
      ? error.permission_violations
      : [];
    for (const violation of violations) {
      const subject = violation?.subject ?? violation?.type;
      const description = violation?.description;
      const detail = [subject, description].filter(Boolean).join(': ');
      if (detail) parts.push(`missing permission — ${detail}`);
    }

    if (typeof error.troubleshooter === 'string' && error.troubleshooter) {
      parts.push(error.troubleshooter);
    }

    return parts.length > 0 ? ` (${parts.join('; ')})` : '';
  }

  private static collectPermissionViolations(error: any): string[] | undefined {
    if (!error || typeof error !== 'object' || !Array.isArray(error.permission_violations)) {
      return undefined;
    }
    const scopes = error.permission_violations
      .map((v: any) => v?.subject ?? v?.type)
      .filter((s: unknown): s is string => typeof s === 'string' && s.length > 0);
    return scopes.length > 0 ? scopes : undefined;
  }

  private static parseJsonBody(text: string): Record<string, any> | undefined {
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  private async call(
    method: string,
    path: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<any> {
    const token = await this.getTenantAccessToken(signal);
    const url = `${this.baseUrl}${path}`;

    const init: RequestInit = {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      method,
      ...(signal ? { signal } : undefined),
    };

    if (method !== 'GET' && method !== 'DELETE') {
      init.body = JSON.stringify(body);
    }

    const response = await fetch(url, init);

    if (!response.ok) {
      const text = await response.text();
      const parsed = LarkApiClient.parseJsonBody(text);
      throw new LarkApiError(`Lark API ${method} ${path} failed: ${response.status} ${text}`, {
        code: typeof parsed?.code === 'number' ? parsed.code : undefined,
        httpStatus: response.status,
        permissionViolations: LarkApiClient.collectPermissionViolations(parsed?.error),
      });
    }

    const data: any = await response.json();

    if (data.code !== 0) {
      throw new LarkApiError(
        `Lark API ${method} ${path} failed: ${data.code} ${data.msg}${LarkApiClient.describeError(data.error)}`,
        {
          code: typeof data.code === 'number' ? data.code : undefined,
          httpStatus: response.status,
          permissionViolations: LarkApiClient.collectPermissionViolations(data.error),
        },
      );
    }

    return data;
  }

  /**
   * `multipart/form-data` POST variant for endpoints that accept file
   * uploads (`/im/v1/images`, `/im/v1/files`). Auth header is still required;
   * the multipart boundary header is set automatically by undici when `body`
   * is a `FormData` instance.
   */
  private async callMultipart(path: string, form: FormData): Promise<any> {
    const token = await this.getTenantAccessToken();
    const url = `${this.baseUrl}${path}`;
    const response = await fetch(url, {
      body: form,
      headers: { Authorization: `Bearer ${token}` },
      method: 'POST',
    });

    if (!response.ok) {
      const text = await response.text();
      const parsed = LarkApiClient.parseJsonBody(text);
      throw new LarkApiError(`Lark API multipart POST ${path} failed: ${response.status} ${text}`, {
        code: typeof parsed?.code === 'number' ? parsed.code : undefined,
        httpStatus: response.status,
        permissionViolations: LarkApiClient.collectPermissionViolations(parsed?.error),
      });
    }

    const data: any = await response.json();
    if (data.code !== 0) {
      throw new LarkApiError(`Lark API multipart POST ${path} failed: ${data.code} ${data.msg}`, {
        code: typeof data.code === 'number' ? data.code : undefined,
        httpStatus: response.status,
        permissionViolations: LarkApiClient.collectPermissionViolations(data.error),
      });
    }
    return data;
  }
}
