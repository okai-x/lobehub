import { decodeLarkThreadId } from '@lobechat/chat-adapter-feishu';

/**
 * Is this conversation the platform's **whole group chat**?
 *
 * A Feishu/Lark flat group main is mention-only from its very first
 * message, so the "Multiple people are talking in this thread now…" notice
 * explains nothing there — it just spams the room (see the 中信 Agent Sentry
 * report). Suppress it for those conversations.
 *
 * True Lark topic threads (`<platform>:group:<chatId>:thread:<omt_xxx>:<om_root>`)
 * are bounded sub-conversations, NOT the whole group chat, so they return `false`.
 */
export const isWholeGroupChatThreadId = (threadId: string): boolean => {
  const colonIdx = threadId.indexOf(':');
  if (colonIdx === -1) return false;
  const platform = threadId.slice(0, colonIdx);
  // Only Feishu/Lark flat group chats are affected; every other platform keeps
  // its existing announcement behaviour.
  if (platform !== 'feishu' && platform !== 'lark') return false;
  const decoded = decodeLarkThreadId(threadId, platform);
  if (decoded.kind === 'doc-comment') return false;
  return decoded.chatType === 'group' && !decoded.threadId;
};
