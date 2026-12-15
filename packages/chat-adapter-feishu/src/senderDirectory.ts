import type { LarkApiClient } from './api';
import { isLarkRosterPermissionError, larkErrorCode } from './api';
import { type LarkWireMention, parseLarkMentions } from './messageProjection';

type CachedSenderEntry = { kind: 'name'; name: string } | { kind: 'out_of_scope' };

interface CachedChatRoster {
  denied?: boolean;
  fetchedPages: number;
  hasMore: boolean;
  members: Map<string, string>;
  pageToken?: string;
}

export class BoundedTtlCache<V> {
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

export interface LarkSenderDirectoryDeps {
  api: LarkApiClient;
  getBotUserId: () => string | undefined;
  resolveMemberName?: (chatId: string, openId: string) => Promise<string | undefined>;
  resolveUserName?: (openId: string, chatId?: string) => Promise<string | undefined>;
}

/**
 * In-memory directory of Lark/Feishu human sender display names, backed by
 * mention harvesting, chat-member roster pages, optional caller hooks, and
 * contact user lookups with permission-denial backoff.
 */
export class LarkSenderDirectory {
  private static readonly CHAT_ROSTER_MAX_ENTRIES = 200;
  private static readonly CHAT_ROSTER_MAX_PAGES = 2;
  private static readonly CHAT_ROSTER_PAGE_SIZE = 100;
  private static readonly CONTACT_LOOKUP_CONCURRENCY = 4;
  private static readonly SENDER_NAME_MAX_ENTRIES = 1000;
  private static readonly SENDER_NAME_TTL_MS = 10 * 60_000;

  private readonly senderNameCache = new BoundedTtlCache<CachedSenderEntry>(
    LarkSenderDirectory.SENDER_NAME_MAX_ENTRIES,
  );
  private contactPermissionDeniedUntil = 0;
  private readonly chatRosterCache = new BoundedTtlCache<CachedChatRoster>(
    LarkSenderDirectory.CHAT_ROSTER_MAX_ENTRIES,
  );
  private readonly chatRosterInflight = new Map<string, Promise<void>>();

  constructor(private readonly deps: LarkSenderDirectoryDeps) {}

  harvestMentions(mentions?: readonly LarkWireMention[]): void {
    const now = Date.now();
    const botUserId = this.deps.getBotUserId();
    for (const mention of parseLarkMentions(mentions)) {
      if (!mention.openId || !mention.name) continue;
      if (botUserId && mention.openId === botUserId) continue;
      this.senderNameCache.set(
        mention.openId,
        { kind: 'name', name: mention.name },
        LarkSenderDirectory.SENDER_NAME_TTL_MS,
        now,
      );
    }
  }

  lookupCached(openId: string, chatId?: string): string | undefined {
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

  async resolveBatch(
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
        !this.deps.resolveUserName &&
        !this.deps.resolveMemberName
      ) {
        continue;
      }
      remaining.push(openId);
    }
    if (remaining.length === 0) return;

    const hasHooks = Boolean(this.deps.resolveUserName || this.deps.resolveMemberName);

    // Probe the first unresolved open_id before fanning out: if Contact lookup
    // trips 99991672 (app-wide permission denial), skip all remaining lookups
    // immediately (1 request total instead of up to 50).
    const [first, ...rest] = remaining;
    await this.resolveViaHooksOrContact(first, chatId);

    if (rest.length === 0) return;
    if (!hasHooks && Date.now() < this.contactPermissionDeniedUntil) return;

    let cursor = 0;
    const workerCount = Math.min(LarkSenderDirectory.CONTACT_LOOKUP_CONCURRENCY, rest.length);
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

  async resolveOne(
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
    if (this.deps.resolveUserName) {
      try {
        const name = await this.deps.resolveUserName(openId, chatId);
        if (name) {
          this.senderNameCache.set(
            openId,
            { kind: 'name', name },
            LarkSenderDirectory.SENDER_NAME_TTL_MS,
          );
          return name;
        }
      } catch (error) {
        console.error('[adapter-lark] resolveUserName hook failed:', error);
      }
    }

    if (chatId && this.deps.resolveMemberName) {
      try {
        const name = await this.deps.resolveMemberName(chatId, openId);
        if (name) {
          this.senderNameCache.set(
            openId,
            { kind: 'name', name },
            LarkSenderDirectory.SENDER_NAME_TTL_MS,
          );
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
      const info = await this.deps.api.getUserInfo(openId);
      if (info?.name) {
        this.senderNameCache.set(
          openId,
          { kind: 'name', name: info.name },
          LarkSenderDirectory.SENDER_NAME_TTL_MS,
        );
        return info.name;
      }
    } catch (err) {
      const code = larkErrorCode(err);
      const msg = String(err);
      if (code === 99_991_672 || msg.includes('Access denied')) {
        this.contactPermissionDeniedUntil = Date.now() + LarkSenderDirectory.SENDER_NAME_TTL_MS;
        console.warn(
          '[adapter-lark] contact user lookup paused for 10m: missing contact permission',
        );
      } else if (code === 41_050) {
        this.senderNameCache.set(
          openId,
          { kind: 'out_of_scope' },
          LarkSenderDirectory.SENDER_NAME_TTL_MS,
        );
      }
    }

    return undefined;
  }

  private async populateChatRoster(
    chatId: string,
    neededOpenIds: ReadonlySet<string>,
  ): Promise<void> {
    if (neededOpenIds.size === 0 || typeof this.deps.api.listChatMembers !== 'function') return;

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
            LarkSenderDirectory.SENDER_NAME_TTL_MS,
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
          current.fetchedPages < LarkSenderDirectory.CHAT_ROSTER_MAX_PAGES &&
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
          const page = await this.deps.api.listChatMembers(chatId, {
            pageSize: LarkSenderDirectory.CHAT_ROSTER_PAGE_SIZE,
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
          this.chatRosterCache.set(chatId, base, LarkSenderDirectory.SENDER_NAME_TTL_MS);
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
              LarkSenderDirectory.SENDER_NAME_TTL_MS,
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
}
