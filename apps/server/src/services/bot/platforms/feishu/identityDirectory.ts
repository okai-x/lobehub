import type {
  LarkApiClient,
  LarkWireMention,
  LarkWireMessage,
  LarkWireSender,
} from '@lobechat/chat-adapter-feishu';
import {
  isLarkRosterPermissionError,
  larkErrorCode,
  parseLarkMentions,
} from '@lobechat/chat-adapter-feishu';
import { and, eq, inArray } from 'drizzle-orm';

import { agentBotProviders, agents } from '@/database/schemas';
import type { LobeChatDatabase } from '@/database/type';
import { notTrashed } from '@/database/utils/softDelete';
import { buildWorkspaceWhere, normalizeWorkspaceId } from '@/database/utils/workspace';

import { createBoundedMemoryCache } from './boundedMemoryCache';

export interface FeishuIdentityContext {
  api: LarkApiClient;
  applicationId: string;
  callerAgentId?: string | null;
  callerAgentVisibility?: 'private' | 'public' | null;
  chatId?: string;
  currentAgentName?: string | null;
  db?: LobeChatDatabase;
  platform: 'feishu' | 'lark';
  /** Optional deadline signal; aborted lookups degrade to raw IDs without poisoning caches. */
  signal?: AbortSignal;
  userId?: string;
  workspaceId?: string | null;
}

export interface ResolvedFeishuAuthor {
  id: string;
  isBot: boolean;
  isSelf: boolean;
  name: string;
}

type CachedHumanEntry = { found: true; name: string } | { found: false };

interface CachedChatRoster {
  denied?: boolean;
  fetchedPages: number;
  hasMore: boolean;
  members: Map<string, string>;
  pageToken?: string;
}

const HUMAN_TTL_SECONDS = 10 * 60;
const CHAT_ROSTER_TTL_SECONDS = 10 * 60;
const CONTACT_DENIED_TTL_SECONDS = 10 * 60;

const CHAT_ROSTER_PAGE_SIZE = 100;
const CHAT_ROSTER_MAX_PAGES = 2;
const CONTACT_LOOKUP_CONCURRENCY = 4;

const humanNameCache = createBoundedMemoryCache<CachedHumanEntry>(2000);
const contactDeniedCache = createBoundedMemoryCache<true>(500);
const chatRosterCache = createBoundedMemoryCache<CachedChatRoster>(500);

const rosterInflight = new Map<string, Promise<void>>();
const userInfoInflight = new Map<string, Promise<string | undefined>>();

export const clearFeishuIdentityCaches = (): void => {
  humanNameCache.clear();
  contactDeniedCache.clear();
  chatRosterCache.clear();
  rosterInflight.clear();
  userInfoInflight.clear();
};

const humanCacheKey = (platform: string, applicationId: string, openId: string): string =>
  `${platform}:${applicationId}:${openId}`;

const contactDeniedKey = (platform: string, applicationId: string): string =>
  `${platform}:${applicationId}`;

const chatRosterKey = (platform: string, applicationId: string, chatId: string): string =>
  `${platform}:${applicationId}:${chatId}`;

type SenderKind = 'anonymous' | 'app' | 'unknown' | 'user';

function classifySender(sender?: LarkWireSender): { id: string; kind: SenderKind } {
  const id = sender?.id ?? sender?.sender_id?.open_id ?? '';
  const senderType = sender?.sender_type ?? '';

  if (senderType === 'anonymous') return { id, kind: 'anonymous' };
  if (senderType === 'app' || senderType === 'bot') return { id, kind: 'app' };
  if (senderType === 'user') return { id, kind: id ? 'user' : 'unknown' };
  if (senderType === 'unknown') return { id, kind: 'unknown' };

  if (!senderType) {
    if (id.startsWith('ou_')) return { id, kind: 'user' };
    if (id.startsWith('cli_')) return { id, kind: 'app' };
  }

  return { id, kind: 'unknown' };
}

function harvestMentions(
  items: readonly LarkWireMessage[],
  platform: string,
  applicationId: string,
): void {
  if (!applicationId) return;
  for (const item of items) {
    for (const mention of parseLarkMentions(item.mentions)) {
      if (!mention.openId || !mention.openId.startsWith('ou_') || !mention.name) continue;
      humanNameCache.set(
        humanCacheKey(platform, applicationId, mention.openId),
        { found: true, name: mention.name },
        HUMAN_TTL_SECONDS,
      );
    }
  }
}

const isAbortSignalError = (error: unknown, signal?: AbortSignal): boolean =>
  Boolean(signal?.aborted) || (error instanceof Error && error.name === 'AbortError');

const awaitWithAbort = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | undefined> => {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => resolve(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
};

async function populateFromChatRoster(
  context: FeishuIdentityContext,
  neededOpenIds: ReadonlySet<string>,
): Promise<void> {
  const { api, applicationId, chatId, platform, signal } = context;
  if (!chatId || !applicationId || neededOpenIds.size === 0 || signal?.aborted) return;
  if (typeof api.listChatMembers !== 'function') return;

  const key = chatRosterKey(platform, applicationId, chatId);

  const copyMatchedToHumanCache = (roster: CachedChatRoster): Set<string> => {
    const remaining = new Set<string>();
    for (const openId of neededOpenIds) {
      const hit = humanNameCache.get(humanCacheKey(platform, applicationId, openId));
      if (hit?.found) continue;
      const memberName = roster.members.get(openId);
      if (memberName) {
        humanNameCache.set(
          humanCacheKey(platform, applicationId, openId),
          { found: true, name: memberName },
          HUMAN_TTL_SECONDS,
        );
      } else {
        remaining.add(openId);
      }
    }
    return remaining;
  };

  while (true) {
    if (signal?.aborted) return;
    const inflight = rosterInflight.get(key);
    if (inflight) {
      await awaitWithAbort(inflight, signal);
      if (signal?.aborted) return;
    }

    const current = chatRosterCache.get(key);
    if (current?.denied) return;

    const remaining = current ? copyMatchedToHumanCache(current) : neededOpenIds;
    if (remaining.size === 0) return;

    const canFetchMore =
      !current ||
      (current.hasMore &&
        current.fetchedPages < CHAT_ROSTER_MAX_PAGES &&
        Boolean(current.pageToken));
    if (!canFetchMore) return;

    if (rosterInflight.has(key)) continue;

    const previousPages = current?.fetchedPages ?? 0;
    const pageToken = current?.pageToken;

    const task = (async () => {
      const base: CachedChatRoster = current ?? {
        fetchedPages: 0,
        hasMore: false,
        members: new Map<string, string>(),
      };
      try {
        const page = await api.listChatMembers(chatId, {
          pageSize: CHAT_ROSTER_PAGE_SIZE,
          pageToken,
          ...(signal ? { signal } : undefined),
        });
        for (const member of page.items) {
          if (member?.member_id && member?.name) {
            base.members.set(member.member_id, member.name);
          }
        }
        base.fetchedPages += 1;
        base.hasMore = Boolean(page.hasMore && page.pageToken);
        base.pageToken = page.pageToken;
        chatRosterCache.set(key, base, CHAT_ROSTER_TTL_SECONDS);
      } catch (error) {
        if (isAbortSignalError(error, signal)) {
          return;
        }
        if (isLarkRosterPermissionError(error)) {
          chatRosterCache.set(
            key,
            {
              denied: true,
              fetchedPages: base.fetchedPages,
              hasMore: false,
              members: base.members,
            },
            CHAT_ROSTER_TTL_SECONDS,
          );
        } else {
          console.error(
            `[bot-platform:feishu:identity] listChatMembers failed for chat=${chatId}:`,
            error,
          );
        }
      } finally {
        rosterInflight.delete(key);
      }
    })();

    rosterInflight.set(key, task);
    await task;

    const updated = chatRosterCache.get(key);
    if (!updated) return;
    if (!updated.denied) {
      copyMatchedToHumanCache(updated);
    }
    if (updated.denied || updated.fetchedPages === previousPages) return;
  }
}

async function resolveHumanOpenId(openId: string, context: FeishuIdentityContext): Promise<string> {
  const { api, applicationId, platform, signal } = context;
  if (!openId) return 'Unknown';
  if (signal?.aborted) return openId;
  if (!applicationId) {
    if (typeof api.getUserInfo !== 'function') return openId;
    try {
      const info = await api.getUserInfo(openId, signal ? { signal } : undefined);
      return info?.name || openId;
    } catch {
      return openId;
    }
  }

  const key = humanCacheKey(platform, applicationId, openId);
  const cached = humanNameCache.get(key);
  if (cached) {
    return cached.found ? cached.name : openId;
  }

  const deniedKey = contactDeniedKey(platform, applicationId);
  if (contactDeniedCache.get(deniedKey) || typeof api.getUserInfo !== 'function') {
    return openId;
  }

  const existingInflight = userInfoInflight.get(key);
  if (existingInflight) {
    return (await awaitWithAbort(existingInflight, signal)) || openId;
  }

  const task = (async (): Promise<string | undefined> => {
    try {
      const info = await api.getUserInfo(openId, signal ? { signal } : undefined);
      if (info?.name) {
        humanNameCache.set(key, { found: true, name: info.name }, HUMAN_TTL_SECONDS);
        return info.name;
      }
      return undefined;
    } catch (error) {
      if (isAbortSignalError(error, signal)) return undefined;
      const code = larkErrorCode(error);
      const msg = error instanceof Error ? error.message : String(error);
      if (code === 99_991_672 || msg.includes('Access denied')) {
        contactDeniedCache.set(deniedKey, true, CONTACT_DENIED_TTL_SECONDS);
      } else if (code === 41_050) {
        humanNameCache.set(key, { found: false }, HUMAN_TTL_SECONDS);
      }
      return undefined;
    } finally {
      userInfoInflight.delete(key);
    }
  })();

  userInfoInflight.set(key, task);
  return (await awaitWithAbort(task, signal)) || openId;
}

async function resolveCallerVisibility(
  context: FeishuIdentityContext,
  normalizedWsId: string | null,
): Promise<'private' | 'public'> {
  if (context.callerAgentVisibility === 'private' || context.callerAgentVisibility === 'public') {
    return context.callerAgentVisibility;
  }

  // An explicit `null` from `AgentModel.getAgentVisibility` means the caller agent is
  // missing or invisible in the active scope — preserve it as `'public'` (fail-closed).
  if (context.callerAgentVisibility !== undefined) {
    return 'public';
  }

  // Personal mode (`workspaceId === null`) ignores visibility in `buildWorkspaceWhere`,
  // and missing DB / userId / callerAgentId fails closed to `'public'`.
  if (!normalizedWsId || !context.db || !context.userId || !context.callerAgentId) {
    return 'public';
  }

  try {
    const [caller] = await context.db
      .select({ visibility: agents.visibility })
      .from(agents)
      .where(
        and(
          eq(agents.id, context.callerAgentId),
          buildWorkspaceWhere({ userId: context.userId, workspaceId: normalizedWsId }, agents),
          notTrashed(agents.isDeleted),
        ),
      )
      .limit(1);

    return caller?.visibility === 'private' ? 'private' : 'public';
  } catch (error) {
    console.error(
      '[bot-platform:feishu:identity] Failed to resolve caller agent visibility:',
      error,
    );
    return 'public';
  }
}

async function resolveAppNames(
  appIds: ReadonlySet<string>,
  context: FeishuIdentityContext,
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  if (appIds.size === 0) return resolved;

  const trimmedSelfName = context.currentAgentName?.trim();
  if (context.applicationId && trimmedSelfName && appIds.has(context.applicationId)) {
    resolved.set(context.applicationId, trimmedSelfName);
  }

  const { db, platform, userId } = context;
  const normalizedWsId = normalizeWorkspaceId(context.workspaceId);

  if (db && userId) {
    const lookupAppIds: string[] = [];
    for (const appId of appIds) {
      if (!resolved.has(appId)) lookupAppIds.push(appId);
    }

    if (lookupAppIds.length > 0) {
      const effectiveCallerVisibility = await resolveCallerVisibility(context, normalizedWsId);
      const scope = {
        callerAgentVisibility: effectiveCallerVisibility,
        userId,
        workspaceId: normalizedWsId ?? undefined,
      };
      try {
        const rows = await db
          .select({
            agentName: agents.name,
            agentTitle: agents.title,
            applicationId: agentBotProviders.applicationId,
          })
          .from(agentBotProviders)
          .innerJoin(agents, eq(agents.id, agentBotProviders.agentId))
          .where(
            and(
              eq(agentBotProviders.enabled, true),
              eq(agentBotProviders.platform, platform),
              inArray(agentBotProviders.applicationId, lookupAppIds),
              buildWorkspaceWhere(scope, agentBotProviders),
              buildWorkspaceWhere(scope, agents),
              notTrashed(agents.isDeleted),
            ),
          );

        for (const row of rows) {
          const label = row.agentName?.trim() || row.agentTitle?.trim() || 'Bot';
          resolved.set(row.applicationId, label);
        }
      } catch (error) {
        console.error(
          '[bot-platform:feishu:identity] Failed to resolve workspace bot identities:',
          error,
        );
      }
    }
  }

  for (const appId of appIds) {
    if (!resolved.has(appId)) {
      resolved.set(appId, 'Bot');
    }
  }

  return resolved;
}

async function resolveHumanOpenIdsBatch(
  openIds: readonly string[],
  context: FeishuIdentityContext,
): Promise<Map<string, string>> {
  const humanNames = new Map<string, string>();
  if (openIds.length === 0) return humanNames;

  const { api, applicationId, platform } = context;
  const deniedKey = applicationId ? contactDeniedKey(platform, applicationId) : undefined;
  const toFetch: string[] = [];

  for (const openId of openIds) {
    if (applicationId) {
      const cached = humanNameCache.get(humanCacheKey(platform, applicationId, openId));
      if (cached) {
        humanNames.set(openId, cached.found ? cached.name : openId);
        continue;
      }
    }
    if ((deniedKey && contactDeniedCache.get(deniedKey)) || typeof api.getUserInfo !== 'function') {
      humanNames.set(openId, openId);
      continue;
    }
    toFetch.push(openId);
  }

  if (toFetch.length === 0) return humanNames;

  // Probe the first unresolved open_id before fanning out: if the app lacks
  // Contact permission (99991672), the probe sets the app-wide cooldown and
  // avoids launching up to 50 redundant failing requests on a cold history page.
  const [first, ...rest] = toFetch;
  humanNames.set(first, await resolveHumanOpenId(first, context));

  if (rest.length === 0) return humanNames;

  if (deniedKey && contactDeniedCache.get(deniedKey)) {
    for (const openId of rest) humanNames.set(openId, openId);
    return humanNames;
  }

  let cursor = 0;
  const workerCount = Math.min(CONTACT_LOOKUP_CONCURRENCY, rest.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < rest.length) {
        const index = cursor++;
        const openId = rest[index];
        if (deniedKey && contactDeniedCache.get(deniedKey)) {
          humanNames.set(openId, openId);
          continue;
        }
        humanNames.set(openId, await resolveHumanOpenId(openId, context));
      }
    }),
  );

  return humanNames;
}

/**
 * Batch-resolve authors for a page of Feishu/Lark REST messages with strict
 * per-`(platform, applicationId)` `open_id` isolation and workspace-scoped
 * sibling bot resolution.
 */
export async function resolveFeishuMessageAuthors(
  items: readonly LarkWireMessage[],
  context: FeishuIdentityContext,
): Promise<ResolvedFeishuAuthor[]> {
  if (items.length === 0) return [];

  harvestMentions(items, context.platform, context.applicationId);

  const classified = items.map((item) => classifySender(item.sender));

  const uncachedHumanIds = new Set<string>();
  const appIds = new Set<string>();

  for (const entry of classified) {
    if (entry.kind === 'user' && entry.id) {
      if (context.applicationId) {
        const hit = humanNameCache.get(
          humanCacheKey(context.platform, context.applicationId, entry.id),
        );
        if (!hit?.found) uncachedHumanIds.add(entry.id);
      } else {
        uncachedHumanIds.add(entry.id);
      }
    } else if (entry.kind === 'app' && entry.id) {
      appIds.add(entry.id);
    }
  }

  const [, appNames] = await Promise.all([
    populateFromChatRoster(context, uncachedHumanIds),
    resolveAppNames(appIds, context),
  ]);

  const uniqueHumans = new Set<string>();
  for (const entry of classified) {
    if (entry.kind === 'user' && entry.id) uniqueHumans.add(entry.id);
  }
  const humanNames = await resolveHumanOpenIdsBatch([...uniqueHumans], context);

  return classified.map((entry) => {
    switch (entry.kind) {
      case 'user': {
        return {
          id: entry.id,
          isBot: false,
          isSelf: false,
          name: humanNames.get(entry.id) ?? (entry.id || 'Unknown'),
        };
      }
      case 'app': {
        const isSelf = Boolean(context.applicationId) && entry.id === context.applicationId;
        return {
          id: entry.id,
          isBot: true,
          isSelf,
          name: (entry.id ? appNames.get(entry.id) : undefined) ?? 'Bot',
        };
      }
      case 'anonymous': {
        return {
          id: entry.id,
          isBot: false,
          isSelf: false,
          name: 'Anonymous',
        };
      }
      default: {
        return {
          id: entry.id,
          isBot: false,
          isSelf: false,
          name: 'Unknown',
        };
      }
    }
  });
}

/**
 * Resolve a single Feishu/Lark sender (e.g. a quoted parent message's sender)
 * through the same workspace-scoped identity directory.
 */
export async function resolveFeishuSenderAuthor(
  sender: LarkWireSender | undefined,
  context: FeishuIdentityContext,
  mentions?: readonly LarkWireMention[],
): Promise<ResolvedFeishuAuthor> {
  const [author] = await resolveFeishuMessageAuthors([{ mentions, sender }], context);
  return author;
}
