import { decodeDocCommentThreadId, encodeDocCommentThreadId } from './docComment';
import type { LarkThreadId } from './types';

/**
 * Encode a Lark/Feishu thread ID.
 *
 *   - `lark:p2p:oc_xxx`                              single chat (DM with bot)
 *   - `lark:group:oc_xxx`                            flat group chat (including inline quote-replies)
 *   - `lark:group:oc_xxx:thread:omt_xxx:om_root`     Lark topic thread (Topic Group or Reply-in-Thread)
 *   - `lark:group:oc_xxx:thread:omt_xxx`             5-segment thread ID when root message ID is absent
 *   - `lark:doc:<fileType>:<fileToken>:comment:<id>` cloud document / sheet / Base comment thread
 *   - `lark:oc_xxx`                                  legacy / unknown chat type
 */
export function encodeLarkThreadId(data: LarkThreadId): string {
  if (data.kind === 'doc-comment') {
    return encodeDocCommentThreadId(data.platform, data.ref);
  }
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
 * - 6-segment doc comment `<platform>:doc:<fileType>:<fileToken>:comment:<commentId>`
 * - 6-segment topic thread `<platform>:group:<chatId>:thread:<threadId>:<rootMessageId>`
 * - 5-segment topic thread `<platform>:group:<chatId>:thread:<threadId>`
 * - 3-segment chat `<platform>:<chatType>:<chatId>`
 * - legacy 2-segment `<platform>:<chatId>` (single segment tail, no extra colons)
 * - bare `<chatId>` (no colons)
 *
 * Unknown or malformed multi-segment shapes throw rather than silently
 * decoding as legacy chat IDs.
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

  const nextColon = rest.indexOf(':');
  if (nextColon === -1) {
    return { chatId: rest, platform };
  }

  const maybeType = rest.slice(0, nextColon);
  const afterType = rest.slice(nextColon + 1);

  if (maybeType === 'p2p') {
    if (!afterType || afterType.includes(':')) {
      throw new Error(`Invalid Lark p2p thread ID: ${threadId}`);
    }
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
      const larkThreadId = (rootColon === -1 ? threadRest : threadRest.slice(0, rootColon)).trim();
      const rootMessageId = rootColon === -1 ? '' : threadRest.slice(rootColon + 1).trim();
      if (!larkThreadId || rootMessageId.includes(':')) {
        throw new Error(`Invalid Lark group thread ID: ${threadId}`);
      }
      return {
        chatId,
        chatType: 'group',
        platform,
        ...(rootMessageId ? { rootMessageId } : {}),
        threadId: larkThreadId,
      };
    }
    if (!afterType || afterType.includes(':')) {
      throw new Error(`Invalid Lark group thread ID: ${threadId}`);
    }
    return {
      chatId: afterType,
      chatType: 'group',
      platform,
    };
  }

  if (maybeType === 'doc') {
    const docDecoded = decodeDocCommentThreadId(threadId, platform);
    if (!docDecoded) {
      throw new Error(`Invalid Lark doc-comment thread ID: ${threadId}`);
    }
    return {
      chatId: docDecoded.ref.fileToken,
      kind: 'doc-comment',
      platform: docDecoded.platform,
      ref: docDecoded.ref,
    };
  }

  throw new Error(`Unknown Lark thread ID shape: ${threadId}`);
}
