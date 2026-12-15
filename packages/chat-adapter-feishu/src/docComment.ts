import { z } from 'zod';

import { parseLarkDocUrl } from './docLinks';

export const LARK_COMMENT_FILE_TYPES = [
  'doc',
  'docx',
  'sheet',
  'bitable',
  'slides',
  'file',
] as const;

export type LarkCommentFileType = (typeof LARK_COMMENT_FILE_TYPES)[number];

export interface LarkDocCommentRef {
  commentId: string;
  fileToken: string;
  fileType: LarkCommentFileType;
}

export interface DocCommentEvent {
  fromOpenId: string;
  fromUserType?: 'user' | 'bot';
  isMentioned?: boolean;
  noticeType: 'add_comment' | 'add_reply';
  ref: LarkDocCommentRef;
  replyId?: string;
}

export type LarkCommentElement =
  | { text_run: { text: string }; type: 'text_run' }
  | { docs_link: { url: string }; type: 'docs_link' }
  | { person: { user_id: string }; type: 'person' };

export interface LarkCommentReply {
  content: { elements: LarkCommentElement[] };
  createTime?: number;
  replyId: string;
  updateTime?: number;
  userId?: string;
}

export interface LarkComment {
  commentId: string;
  createTime?: number;
  hasMore?: boolean;
  isSolved?: boolean;
  isWhole: boolean;
  pageToken?: string;
  quote?: string;
  replies: LarkCommentReply[];
  updateTime?: number;
  userId?: string;
}

export interface DocCommentReplyTarget {
  commentId: string;
  mentionOpenId?: string;
  replyId: string;
  whole: boolean;
}

export interface DocCommentApi {
  createCommentReply: (
    ref: LarkDocCommentRef,
    elements: LarkCommentElement[],
  ) => Promise<{ replyId: string }>;
  createWholeComment: (
    ref: Omit<LarkDocCommentRef, 'commentId'>,
    elements: LarkCommentElement[],
  ) => Promise<{ commentId: string; replyId: string }>;
  deleteCommentReply?: (ref: LarkDocCommentRef, replyId: string) => Promise<void>;
  getComment: (
    ref: LarkDocCommentRef,
    options?: { signal?: AbortSignal },
  ) => Promise<LarkComment | null>;
  updateCommentReply: (
    ref: LarkDocCommentRef,
    replyId: string,
    elements: LarkCommentElement[],
  ) => Promise<void>;
}

const MAX_ELEMENTS_PER_REPLY = 100;
const MAX_CHARS_PER_REPLY = 4000;

const COMMENT_FILE_TYPE_SET = new Set<string>(LARK_COMMENT_FILE_TYPES);

export const isLarkCommentFileType = (value: string): value is LarkCommentFileType =>
  COMMENT_FILE_TYPE_SET.has(value);

export const encodeDocCommentThreadId = (
  platform: 'lark' | 'feishu',
  ref: LarkDocCommentRef,
): string => `${platform}:doc:${ref.fileType}:${ref.fileToken}:comment:${ref.commentId}`;

export const decodeDocCommentThreadId = (
  threadId: string,
  defaultPlatform: 'lark' | 'feishu' = 'lark',
): { platform: 'lark' | 'feishu'; ref: LarkDocCommentRef } | null => {
  const parts = threadId.split(':');
  if (parts.length !== 6) return null;
  const [prefix, kind, fileType, fileToken, commentMarker, commentId] = parts;
  if (kind !== 'doc' || commentMarker !== 'comment') return null;
  if (!isLarkCommentFileType(fileType)) return null;
  if (!fileToken || !commentId) return null;
  const platform = prefix === 'lark' || prefix === 'feishu' ? prefix : defaultPlatform;
  return {
    platform,
    ref: { commentId, fileToken, fileType },
  };
};

/**
 * Encode the platform message id for a doc-comment reply.
 *
 * Anchored replies stay under the original `commentId`, so the raw `replyId`
 * suffices. Whole-document comments (`is_whole=true`) reject API replies, so
 * the bot creates a new whole-document comment and later edits its first reply;
 * encoding `whole:<commentId>:<replyId>[:<mentionOpenId>]` keeps edits
 * stateless across local and queue-mode processes.
 */
export const encodeDocCommentReplyId = (target: DocCommentReplyTarget): string => {
  if (!target.whole) return target.replyId;
  return target.mentionOpenId
    ? `whole:${target.commentId}:${target.replyId}:${target.mentionOpenId}`
    : `whole:${target.commentId}:${target.replyId}`;
};

export const decodeDocCommentReplyId = (
  messageId: string,
  defaultCommentId: string,
): DocCommentReplyTarget => {
  if (messageId.startsWith('whole:')) {
    const [, commentId, replyId, mentionOpenId] = messageId.split(':');
    if (commentId && replyId) {
      return {
        commentId,
        ...(mentionOpenId ? { mentionOpenId } : {}),
        replyId,
        whole: true,
      };
    }
  }
  return {
    commentId: defaultCommentId,
    replyId: messageId,
    whole: false,
  };
};

// ------------------------------------------------------------------
// Event boundary parsing
// ------------------------------------------------------------------

const userIdSchema = z.union([
  z.string(),
  z.object({
    open_id: z.string().optional(),
    union_id: z.string().optional(),
    user_id: z.string().optional(),
  }),
]);

const noticeMetaSchema = z
  .object({
    file_token: z.string().optional(),
    file_type: z.string().optional(),
    from_user_id: userIdSchema.optional(),
    from_user_type: z.string().optional(),
    is_mentioned: z.boolean().optional(),
    notice_type: z.string().optional(),
  })
  .loose();

/**
 * Tolerant boundary schema for `drive.notice.comment_add_v1`.
 *
 * Official SDK types nest `file_type`, `file_token`, `from_user_id`, and
 * `notice_type` inside `notice_meta` while keeping `comment_id`, `reply_id`,
 * and `is_mentioned` at the top level. Live Feishu payloads have also placed
 * file fields at top level and `is_mentioned` / undocumented `from_user_type`
 * inside `notice_meta`. Parse once here into `DocCommentEvent`.
 */
const rawDocCommentEventSchema = z
  .object({
    comment_id: z.string().optional(),
    file_token: z.string().optional(),
    file_type: z.string().optional(),
    from_user_id: userIdSchema.optional(),
    from_user_type: z.string().optional(),
    is_mentioned: z.boolean().optional(),
    notice_meta: noticeMetaSchema.optional(),
    notice_type: z.string().optional(),
    reply_id: z.string().optional(),
  })
  .loose();

const readOpenId = (value: z.infer<typeof userIdSchema> | undefined): string => {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  return value.open_id?.trim() ?? '';
};

export const parseDocCommentEvent = (event: unknown): DocCommentEvent | null => {
  const parsed = rawDocCommentEventSchema.safeParse(event);
  if (!parsed.success) return null;

  const data = parsed.data;
  const meta = data.notice_meta;

  const fileType = (meta?.file_type ?? data.file_type ?? '').trim();
  const fileToken = (meta?.file_token ?? data.file_token ?? '').trim();
  const commentId = (data.comment_id ?? '').trim();
  const noticeType = (meta?.notice_type ?? data.notice_type ?? '').trim();
  const fromOpenId = readOpenId(meta?.from_user_id) || readOpenId(data.from_user_id);

  if (!isLarkCommentFileType(fileType)) return null;
  if (!fileToken || !commentId || !fromOpenId) return null;
  if (noticeType !== 'add_comment' && noticeType !== 'add_reply') return null;

  const rawFromUserType = (meta?.from_user_type ?? data.from_user_type ?? '').trim();
  const fromUserType =
    rawFromUserType === 'user' || rawFromUserType === 'bot' ? rawFromUserType : undefined;
  const replyId = data.reply_id?.trim() || undefined;
  const isMentioned = data.is_mentioned ?? meta?.is_mentioned;

  return {
    fromOpenId,
    ...(fromUserType ? { fromUserType } : {}),
    ...(isMentioned !== undefined ? { isMentioned } : {}),
    noticeType,
    ref: { commentId, fileToken, fileType },
    ...(replyId ? { replyId } : {}),
  };
};

// ------------------------------------------------------------------
// File URLs
// ------------------------------------------------------------------

const FILE_URL_SEGMENTS: Record<LarkCommentFileType, string> = {
  bitable: 'base',
  doc: 'doc',
  docx: 'docx',
  file: 'file',
  sheet: 'sheets',
  slides: 'slides',
};

export const defaultLarkTenantDomain = (platform: 'lark' | 'feishu'): string =>
  platform === 'lark' ? 'larksuite.com' : 'feishu.cn';

export const fileUrlFor = (
  ref: Pick<LarkDocCommentRef, 'fileToken' | 'fileType'>,
  tenantDomain: string,
): string => {
  const host = tenantDomain
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  return `https://${host}/${FILE_URL_SEGMENTS[ref.fileType]}/${ref.fileToken}`;
};

// ------------------------------------------------------------------
// Reading comment replies
// ------------------------------------------------------------------

export const replyMentionsUser = (reply: LarkCommentReply, openId: string): boolean =>
  reply.content.elements.some((el) => el.type === 'person' && el.person.user_id === openId);

export const renderCommentReplyText = (
  reply: LarkCommentReply,
  options?: {
    resolveUserName?: (openId: string) => string | undefined;
    stripUserId?: string;
  },
): string => {
  const parts: string[] = [];
  let strippedMention = false;

  for (const el of reply.content.elements) {
    switch (el.type) {
      case 'text_run': {
        parts.push(el.text_run.text);
        break;
      }
      case 'docs_link': {
        if (el.docs_link.url) parts.push(el.docs_link.url);
        break;
      }
      case 'person': {
        const userId = el.person.user_id;
        if (!userId) break;
        if (options?.stripUserId && userId === options.stripUserId) {
          strippedMention = true;
          break;
        }
        const resolved = options?.resolveUserName?.(userId)?.trim();
        const label = resolved
          ? resolved.startsWith('@')
            ? resolved
            : `@${resolved}`
          : `@${userId}`;
        parts.push(label);
        break;
      }
    }
  }

  let text = parts.join('').replaceAll('\r\n', '\n');
  if (strippedMention) {
    // Collapse double horizontal spaces left where a mention was stripped
    // without disturbing newlines or code indentation on subsequent lines.
    text = text.replaceAll(/^[ \t]+/gm, (ws, offset: number) => (offset === 0 ? '' : ws));
    text = text.replaceAll(/([^ \t\n])[ \t]{2,}(?=[^ \t\n])/g, '$1 ');
  }
  return text.trim();
};

// ------------------------------------------------------------------
// Markdown → Drive comment elements (chunked to API limits)
// ------------------------------------------------------------------

const URL_SCAN_RE = /https?:\/\/[^\s"'<>)\]]+/g;
const FENCED_CODE_RE = /```[^\n]*\n([\S\s]*?)```/g;
const INLINE_CODE_RE = /`([^`\n]+)`/g;

const flattenProseSegment = (segment: string): string => {
  const inlineCodeSpans: string[] = [];
  const withPlaceholders = segment.replaceAll(INLINE_CODE_RE, (_, code: string) => {
    const idx = inlineCodeSpans.length;
    inlineCodeSpans.push(code);
    return `\uE000CODE${idx}\uE001`;
  });

  const flattened = withPlaceholders
    // Headings → plain line
    .replaceAll(/^#{1,6}[ \t]+/gm, '')
    // Blockquotes → plain line
    .replaceAll(/^>[ \t]?/gm, '')
    // Images ![alt](url) → alt or url
    .replaceAll(
      /!\[([^\]]*)\]\(([^)]+)\)/g,
      (_, alt: string, url: string) => alt.trim() || url.trim(),
    )
    // Links [label](url) → label (url) unless identical
    .replaceAll(/\[([^\]]+)\]\(([^)]+)\)/g, (_, label: string, url: string) => {
      const trimmedLabel = label.trim();
      const trimmedUrl = url.trim();
      return trimmedLabel === trimmedUrl ? trimmedUrl : `${trimmedLabel} (${trimmedUrl})`;
    })
    // Bold **text** (non-greedy within a line)
    .replaceAll(/(?<!\\)\*\*([^\n*]+?)\*\*/g, '$1')
    // Bold __text__ only when containing whitespace and bounded away from identifiers
    // so `__init__`, `foo__bar__baz`, and `src/__tests__/a_b.ts` are never corrupted.
    .replaceAll(/(?<![\w\\])__([^_\n]*\s[^_\n]*?)__(?!\w)/g, '$1')
    // Strikethrough ~~text~~
    .replaceAll(/(?<!\\)~~([^\n~]+?)~~/g, '$1')
    // Italic *text* bounded away from word characters and multiplication/bullets
    .replaceAll(/(?<![\w*\\])\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*(?![\w*])/g, '$1')
    // Horizontal rules
    .replaceAll(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, '');

  return flattened.replaceAll(/\uE000CODE(\d+)\uE001/g, (_, idx: string) => {
    return inlineCodeSpans[Number(idx)] ?? '';
  });
};

const flattenMarkdownForComment = (markdown: string): string => {
  const normalized = markdown.replaceAll('\r\n', '\n');
  const output: string[] = [];
  let cursor = 0;

  // Preserve fenced code block contents verbatim (removing only fence lines)
  // so comments, `#`, `*`, `_`, `---`, and indentation inside code survive intact.
  for (const match of normalized.matchAll(FENCED_CODE_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      output.push(flattenProseSegment(normalized.slice(cursor, start)));
    }
    output.push(match[1].replace(/\n$/, ''));
    cursor = start + match[0].length;
  }

  if (cursor < normalized.length) {
    output.push(flattenProseSegment(normalized.slice(cursor)));
  }

  return output
    .join('')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim();
};

const splitPlainText = (text: string, maxChars: number): string[] => {
  if (text.length <= maxChars) return text ? [text] : [];
  const pieces: string[] = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    let cut = remaining.lastIndexOf('\n\n', maxChars);
    if (cut <= 0) cut = remaining.lastIndexOf('\n', maxChars);
    if (cut <= 0) cut = maxChars;
    pieces.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut).replace(/^\n+/, '');
  }
  if (remaining) pieces.push(remaining);
  return pieces;
};

const tokenizeLineToElements = (text: string): LarkCommentElement[] => {
  const elements: LarkCommentElement[] = [];
  let cursor = 0;

  for (const match of text.matchAll(URL_SCAN_RE)) {
    const rawUrl = match[0];
    const start = match.index ?? 0;
    const cleanedUrl = rawUrl.replace(/[.,;:!?)]+$/, '');
    const docLink = parseLarkDocUrl(cleanedUrl);
    if (!docLink) continue;

    if (start > cursor) {
      elements.push({ text_run: { text: text.slice(cursor, start) }, type: 'text_run' });
    }
    elements.push({ docs_link: { url: cleanedUrl }, type: 'docs_link' });
    cursor = start + cleanedUrl.length;
  }

  if (cursor < text.length) {
    elements.push({ text_run: { text: text.slice(cursor) }, type: 'text_run' });
  }

  return elements;
};

const elementCharLength = (el: LarkCommentElement): number =>
  el.type === 'text_run' ? el.text_run.text.length : 0;

export const commentElementsFromMarkdown = (
  markdown: string,
  options?: { mentionOpenId?: string },
): LarkCommentElement[][] => {
  const plain = flattenMarkdownForComment(markdown);
  if (!plain) return [];

  const rawElements = tokenizeLineToElements(plain);
  const splitElements: LarkCommentElement[] = [];
  for (const el of rawElements) {
    if (el.type === 'text_run' && el.text_run.text.length > MAX_CHARS_PER_REPLY) {
      for (const piece of splitPlainText(el.text_run.text, MAX_CHARS_PER_REPLY)) {
        splitElements.push({ text_run: { text: piece }, type: 'text_run' });
      }
    } else {
      splitElements.push(el);
    }
  }

  const mentionPrefix: LarkCommentElement[] = options?.mentionOpenId
    ? [
        { person: { user_id: options.mentionOpenId }, type: 'person' },
        { text_run: { text: ' ' }, type: 'text_run' },
      ]
    : [];

  const chunks: LarkCommentElement[][] = [];
  let current: LarkCommentElement[] = [...mentionPrefix];
  let currentChars = mentionPrefix.reduce((sum, el) => sum + elementCharLength(el), 0);

  const flush = () => {
    if (current.length > 0) chunks.push(current);
    current = [...mentionPrefix];
    currentChars = mentionPrefix.reduce((sum, el) => sum + elementCharLength(el), 0);
  };

  for (const el of splitElements) {
    const len = elementCharLength(el);
    const fitsElements = current.length + 1 <= MAX_ELEMENTS_PER_REPLY;
    const fitsChars = currentChars + len <= MAX_CHARS_PER_REPLY;

    if ((!fitsElements || !fitsChars) && current.length > mentionPrefix.length) {
      flush();
    }

    // If a single piece still overflows after accounting for the mention prefix, trim into pieces.
    const availableChars = MAX_CHARS_PER_REPLY - currentChars;
    if (el.type === 'text_run' && el.text_run.text.length > availableChars && availableChars > 0) {
      const pieces = splitPlainText(el.text_run.text, availableChars);
      for (let i = 0; i < pieces.length; i++) {
        if (i > 0) flush();
        current.push({ text_run: { text: pieces[i] }, type: 'text_run' });
        currentChars += pieces[i].length;
      }
      continue;
    }

    current.push(el);
    currentChars += len;
  }

  if (current.length > mentionPrefix.length) {
    chunks.push(current);
  }

  return chunks;
};

// ------------------------------------------------------------------
// Shared outbound delivery (adapter + server PlatformMessenger)
// ------------------------------------------------------------------

export interface DocCommentDeliveryMetadata {
  isWhole: boolean;
  mentionOpenId?: string;
}

export const resolveDocCommentDeliveryMetadata = async (
  api: DocCommentApi,
  ref: LarkDocCommentRef,
  hint?: Partial<DocCommentDeliveryMetadata>,
): Promise<DocCommentDeliveryMetadata> => {
  if (hint?.isWhole !== undefined && (!hint.isWhole || hint.mentionOpenId)) {
    return { isWhole: hint.isWhole, mentionOpenId: hint.mentionOpenId };
  }
  try {
    const comment = await api.getComment(ref);
    if (comment) {
      const lastAuthor = comment.replies.at(-1)?.userId ?? comment.userId;
      return {
        isWhole: hint?.isWhole ?? comment.isWhole,
        mentionOpenId: hint?.mentionOpenId ?? lastAuthor,
      };
    }
  } catch (error) {
    console.error(
      `[adapter-lark] getComment failed for ${ref.fileType}:${ref.fileToken}:${ref.commentId}, falling back to anchored reply:`,
      error,
    );
  }
  return {
    isWhole: hint?.isWhole ?? false,
    mentionOpenId: hint?.mentionOpenId,
  };
};

export const postDocCommentReply = async (
  api: DocCommentApi,
  ref: LarkDocCommentRef,
  markdown: string,
  hint?: Partial<DocCommentDeliveryMetadata>,
): Promise<{ messageId: string; messageIds: string[]; meta: DocCommentDeliveryMetadata }> => {
  const meta = await resolveDocCommentDeliveryMetadata(api, ref, hint);
  const chunks = commentElementsFromMarkdown(
    markdown,
    meta.isWhole && meta.mentionOpenId ? { mentionOpenId: meta.mentionOpenId } : undefined,
  );
  if (chunks.length === 0) return { messageId: '', messageIds: [], meta };

  const deliveredIds: string[] = [];
  for (const elements of chunks) {
    if (meta.isWhole) {
      const created = await api.createWholeComment(
        { fileToken: ref.fileToken, fileType: ref.fileType },
        elements,
      );
      deliveredIds.push(
        encodeDocCommentReplyId({
          commentId: created.commentId,
          mentionOpenId: meta.mentionOpenId,
          replyId: created.replyId,
          whole: true,
        }),
      );
    } else {
      const created = await api.createCommentReply(ref, elements);
      deliveredIds.push(created.replyId);
    }
  }

  return { messageId: deliveredIds[0] ?? '', messageIds: deliveredIds, meta };
};

export const editDocCommentReply = async (
  api: DocCommentApi,
  ref: LarkDocCommentRef,
  messageId: string,
  markdown: string,
): Promise<{ messageId: string; messageIds: string[] }> => {
  const target = decodeDocCommentReplyId(messageId, ref.commentId);
  const chunks = commentElementsFromMarkdown(
    markdown,
    target.whole && target.mentionOpenId ? { mentionOpenId: target.mentionOpenId } : undefined,
  );
  if (chunks.length === 0) return { messageId, messageIds: [messageId] };

  const targetRef: LarkDocCommentRef = { ...ref, commentId: target.commentId };
  await api.updateCommentReply(targetRef, target.replyId, chunks[0]);

  const deliveredIds = [messageId];
  for (const elements of chunks.slice(1)) {
    if (target.whole) {
      const created = await api.createWholeComment(
        { fileToken: ref.fileToken, fileType: ref.fileType },
        elements,
      );
      deliveredIds.push(
        encodeDocCommentReplyId({
          commentId: created.commentId,
          mentionOpenId: target.mentionOpenId,
          replyId: created.replyId,
          whole: true,
        }),
      );
    } else {
      const created = await api.createCommentReply(targetRef, elements);
      deliveredIds.push(created.replyId);
    }
  }

  return { messageId, messageIds: deliveredIds };
};

export const deleteDocCommentReply = async (
  api: DocCommentApi,
  ref: LarkDocCommentRef,
  messageId: string,
): Promise<void> => {
  if (typeof api.deleteCommentReply !== 'function') return;
  const target = decodeDocCommentReplyId(messageId, ref.commentId);
  await api.deleteCommentReply({ ...ref, commentId: target.commentId }, target.replyId);
};
