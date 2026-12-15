import type { LarkDocCommentRef } from './docComment';

/**
 * Lark/Feishu adapter configuration.
 */
export interface LarkAdapterConfig {
  /** Lark app ID */
  appId: string;
  /** Lark app secret */
  appSecret: string;
  /** AES decrypt key for encrypted events (optional) */
  encryptKey?: string;
  /** 'lark' (international) or 'feishu' (China) — determines API base URL */
  platform?: 'lark' | 'feishu';
  /** Optional hook to resolve a human member's display name within a specific chat */
  resolveMemberName?: (chatId: string, openId: string) => Promise<string | undefined>;
  /** Optional hook to resolve a user's display name by openId (and optional chatId) */
  resolveUserName?: (openId: string, chatId?: string) => Promise<string | undefined>;
  /** Bot handle override (defaults to synthetic `lobehub-${platform}-${appId}`) */
  userName?: string;
  /** Verification token for webhook event validation (optional — skip verification when unset) */
  verificationToken?: string;
}

/**
 * Lark IM chat or topic thread ID components.
 */
export interface LarkChatThreadId {
  /** Lark chat ID (group or P2P) */
  chatId: string;
  /**
   * Lark chat type, encoded into the threadId so the sync `isDM(threadId)`
   * the Chat SDK requires can derive the answer without a side cache.
   * `undefined` means unknown — produced by paths that don't have the chat
   * type at hand (e.g. `parseMessage` for historical fetches), and decoded
   * back from the legacy 2-segment threadId format for backward compat.
   */
  chatType?: 'p2p' | 'group';
  kind?: 'chat';
  /** Platform variant */
  platform: 'lark' | 'feishu';
  /**
   * Root message ID (`message.root_id || message.message_id`) for replies into
   * a Lark topic thread (`omt_xxx`). Only populated when `threadId` is non-empty.
   */
  rootMessageId?: string;
  /**
   * Lark topic thread ID (`omt_xxx`). Only populated when `message.thread_id`
   * is non-empty (Topic Groups or "Reply in Thread"); inline quote-replies in
   * a flat group have empty `thread_id` and keep the 3-segment group ID.
   */
  threadId?: string;
}

/**
 * Lark cloud document / sheet / Base comment thread ID components.
 */
export interface LarkDocCommentThreadId {
  /** Document / file token (mirrors `ref.fileToken` for allowlist matching). */
  chatId: string;
  kind: 'doc-comment';
  platform: 'lark' | 'feishu';
  ref: LarkDocCommentRef;
}

/**
 * Lark thread ID components.
 */
export type LarkThreadId = LarkChatThreadId | LarkDocCommentThreadId;

/**
 * Lark sender info from im.message.receive_v1 event.
 */
export interface LarkSender {
  sender_id: {
    open_id: string;
    union_id?: string;
    user_id?: string;
  };
  sender_type: string;
  tenant_key?: string;
}

/**
 * Lark message body from im.message.receive_v1 event.
 */
export interface LarkMessageBody {
  chat_id: string;
  chat_type?: string;
  content: string;
  create_time: string;
  mentions?: LarkMention[];
  message_id: string;
  message_type: string;
  /**
   * ID of the message this one replies to (the quoted message). Feishu only
   * sends the ID — the quoted content and attachments have to be fetched via
   * `GET /im/v1/messages/:message_id`.
   */
  parent_id?: string;
  /** Root message ID of the reply chain / topic thread, when applicable. */
  root_id?: string;
  /** Topic thread ID, when the message lives in a thread. */
  thread_id?: string;
}

export interface LarkMention {
  id: { open_id: string; union_id?: string; user_id?: string };
  key: string;
  name: string;
  tenant_key?: string;
}

export interface LarkProjectedMention {
  id?: string;
  idType?: string;
  key: string;
  name?: string;
  openId?: string;
}

/**
 * Lark event header.
 */
export interface LarkEventHeader {
  app_id: string;
  create_time: string;
  event_id: string;
  event_type: string;
  tenant_key: string;
  token: string;
}

/**
 * Lark im.message.receive_v1 event body.
 */
export interface LarkMessageEvent {
  message: LarkMessageBody;
  sender: LarkSender;
}

/**
 * Full Lark webhook payload (Event Subscription v2).
 */
export interface LarkWebhookPayload {
  challenge?: string;
  encrypt?: string;
  event?: LarkMessageEvent | Record<string, unknown>;
  header?: LarkEventHeader;
  /** Verification token — present at top level in url_verification events */
  token?: string;
  type?: string;
}

/** Raw message type for the adapter generic */
export type LarkRawMessage = LarkMessageBody;
