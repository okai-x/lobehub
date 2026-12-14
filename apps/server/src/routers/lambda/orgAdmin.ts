import { isFullAccessApiKey } from '@lobechat/const/apiKeyScope';
import { TRPCError } from '@trpc/server';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { auth } from '@/auth';
import { loadFederatedIdentityMap } from '@/database/models/utils/verifiedIdentity';
import {
  agentBotProviders,
  agents,
  apiKeys,
  messages,
  session,
  topics,
  users,
} from '@/database/schemas';
import { markSessionRevocationEpoch } from '@/libs/better-auth/cookie-cache-version';
import { revokeOIDCArtifactsByUserId } from '@/libs/oidc-provider/access-control';
import { authedProcedure, router } from '@/libs/trpc/lambda';
import { serverDatabase } from '@/libs/trpc/lambda/middleware';
import { getBotMessageRouter } from '@/server/services/bot/BotMessageRouter';
import { GatewayService } from '@/server/services/gateway';
import { getBotRuntimeStatus } from '@/server/services/gateway/runtimeStatus';
import type { BotRuntimeStatusSnapshot } from '@/types/botRuntimeStatus';

import {
  hasStoredAdminRole,
  isImmutableAdmin,
  isOrgAdmin,
  ORG_ADMIN_ROLE,
} from './_helpers/orgAdminAuth';

export interface OrgUsageRollup {
  costUsd: number;
  inputTokens: number;
  messageCount: number;
  outputTokens: number;
  topicCount: number;
}

export interface OrgBotRecord {
  agentAvatar: string | null;
  agentId: string;
  agentTitle: string | null;
  applicationId: string;
  botProviderId: string;
  enabled: boolean;
  lastActiveAt: string;
  model: string | null;
  ownerEmail: string | null;
  ownerId: string;
  ownerName: string | null;
  platform: string;
  provider: string | null;
  runtimeStatus: BotRuntimeStatusSnapshot;
  usage: OrgUsageRollup;
}

export interface OrgUserRecord {
  agentCount: number;
  avatar: string | null;
  banned: boolean;
  botCount: number;
  createdAt: string;
  email: string | null;
  fullName: string | null;
  immutableAdmin: boolean;
  isAdmin: boolean;
  lastActiveAt: string;
  nativeAdmin: boolean;
  role: 'admin' | 'user';
  usage: OrgUsageRollup;
  userId: string;
}

export interface OrgAdminDashboard {
  bots: OrgBotRecord[];
  overview: OrgUsageRollup & {
    activeBots: number;
    bannedUsers: number;
    connectedBots: number;
    totalBots: number;
    totalUsers: number;
  };
  users: OrgUserRecord[];
}

const botProviderIdSchema = z.object({
  botProviderId: z.string().min(1),
});

const setBotEnabledSchema = z.object({
  botProviderId: z.string().min(1),
  enabled: z.boolean(),
});

const setUserBannedSchema = z.object({
  banned: z.boolean(),
  reason: z.string().max(500).optional(),
  userId: z.string().min(1),
});

const setUserRoleSchema = z.object({
  role: z.enum(['admin', 'user']),
  userId: z.string().min(1),
});

const EMPTY_USAGE: OrgUsageRollup = {
  costUsd: 0,
  inputTokens: 0,
  messageCount: 0,
  outputTokens: 0,
  topicCount: 0,
};

const formatDisplayName = (fields: {
  firstName?: string | null;
  fullName?: string | null;
  lastName?: string | null;
  username?: string | null;
}): string | null => {
  if (fields.fullName?.trim()) return fields.fullName.trim();
  const joined = [fields.firstName?.trim(), fields.lastName?.trim()].filter(Boolean).join(' ');
  if (joined) return joined;
  if (fields.username?.trim()) return fields.username.trim();
  return null;
};

const toIsoTimestamp = (value: Date | string): string =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();

const botUsageKey = (platform: string | null | undefined, applicationId: string): string =>
  `${(platform ?? '').trim().toLowerCase()}::${applicationId.trim()}`;

const assistantInputTokensSql = sql<number>`COALESCE(SUM(CASE WHEN ${messages.role} = 'assistant' THEN COALESCE((${messages.usage}->>'totalInputTokens')::bigint, (${messages.metadata}->'usage'->>'totalInputTokens')::bigint, (${messages.metadata}->>'totalInputTokens')::bigint, 0) ELSE 0 END), 0)::double precision`;

const assistantOutputTokensSql = sql<number>`COALESCE(SUM(CASE WHEN ${messages.role} = 'assistant' THEN COALESCE((${messages.usage}->>'totalOutputTokens')::bigint, (${messages.metadata}->'usage'->>'totalOutputTokens')::bigint, (${messages.metadata}->>'totalOutputTokens')::bigint, 0) ELSE 0 END), 0)::double precision`;

const assistantCostUsdSql = sql<number>`COALESCE(SUM(CASE WHEN ${messages.role} = 'assistant' THEN COALESCE((${messages.usage}->>'cost')::numeric, (${messages.metadata}->'usage'->>'cost')::numeric, (${messages.metadata}->>'cost')::numeric, 0) ELSE 0 END), 0)::double precision`;

const readBotRuntimeStatus = async (
  platform: string,
  applicationId: string,
): Promise<BotRuntimeStatusSnapshot> => {
  try {
    return await getBotRuntimeStatus(platform, applicationId);
  } catch (error) {
    console.error('[orgAdmin:runtimeStatus] failed to read status:', {
      applicationId,
      error,
      platform,
    });
    return {
      applicationId,
      errorCode: 'status_unavailable',
      errorMessage: 'Status unavailable',
      platform,
      status: 'disconnected',
      updatedAt: 0,
    };
  }
};

const logAdminAudit = (entry: {
  action: 'reconnectBot' | 'setBotEnabled' | 'setUserBanned' | 'setUserRole';
  actorUserId: string;
  details: Record<string, unknown>;
  targetId: string;
}) => {
  console.info(
    '[orgAdmin:audit]',
    JSON.stringify({
      ...entry,
      timestamp: new Date().toISOString(),
    }),
  );
};

const revokeBetterAuthSessions = async (userId: string, sessionTokens: string[]) => {
  const authCtx = await auth.$context;
  if (sessionTokens.length > 0) {
    await authCtx.internalAdapter.deleteSessions(sessionTokens);
  }
  await authCtx.internalAdapter.deleteUserSessions(userId);
  await markSessionRevocationEpoch(authCtx.options.secondaryStorage, userId);
};

const orgAdminProcedure = authedProcedure.use(serverDatabase).use(async ({ ctx, next }) => {
  if (ctx.apiKeyWorkspaceId) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Workspace-scoped credentials cannot access organization admin endpoints',
    });
  }

  if (ctx.apiKeyScopes !== undefined && !isFullAccessApiKey(ctx.apiKeyScopes)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Restricted API keys cannot access organization admin endpoints',
    });
  }

  const [caller] = await ctx.serverDB
    .select({
      banned: users.banned,
      email: users.email,
      emailVerified: users.emailVerified,
      id: users.id,
      role: users.role,
    })
    .from(users)
    .where(eq(users.id, ctx.userId))
    .limit(1);

  if (!caller) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization admin access required',
    });
  }

  const federatedMap = await loadFederatedIdentityMap(ctx.serverDB, [caller]);
  const resolvedCaller = {
    ...caller,
    hasFederatedAccount: federatedMap.get(caller.id) ?? false,
  };

  if (!isOrgAdmin(resolvedCaller)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Organization admin access required',
    });
  }

  return next({
    ctx: {
      adminCaller: resolvedCaller,
    },
  });
});

export const orgAdminRouter = router({
  dashboard: orgAdminProcedure.query(
    async ({ ctx }): Promise<{ data: OrgAdminDashboard; success: true }> => {
      try {
        const [
          userRows,
          botRows,
          agentCountRows,
          userTopicRows,
          botTopicRows,
          userMessageRows,
          botMessageRows,
        ] = await Promise.all([
          ctx.serverDB
            .select({
              avatar: users.avatar,
              banned: users.banned,
              createdAt: users.createdAt,
              email: users.email,
              emailVerified: users.emailVerified,
              firstName: users.firstName,
              fullName: users.fullName,
              id: users.id,
              lastActiveAt: users.lastActiveAt,
              lastName: users.lastName,
              role: users.role,
              username: users.username,
            })
            .from(users),
          ctx.serverDB
            .select({
              agentAvatar: agents.avatar,
              agentId: agentBotProviders.agentId,
              agentName: agents.name,
              agentTitle: agents.title,
              applicationId: agentBotProviders.applicationId,
              botProviderId: agentBotProviders.id,
              enabled: agentBotProviders.enabled,
              lastActiveAt: agentBotProviders.lastActiveAt,
              model: agents.model,
              ownerEmail: users.email,
              ownerFirstName: users.firstName,
              ownerFullName: users.fullName,
              ownerId: agentBotProviders.userId,
              ownerLastName: users.lastName,
              ownerUsername: users.username,
              platform: agentBotProviders.platform,
              provider: agents.provider,
            })
            .from(agentBotProviders)
            .leftJoin(agents, eq(agentBotProviders.agentId, agents.id))
            .leftJoin(users, eq(agentBotProviders.userId, users.id)),
          ctx.serverDB
            .select({
              agentCount: sql<number>`COUNT(*)::int`,
              userId: agents.userId,
            })
            .from(agents)
            .where(
              sql`${agents.isDeleted} IS NOT TRUE AND COALESCE(${agents.virtual}, false) = false`,
            )
            .groupBy(agents.userId),
          ctx.serverDB
            .select({
              topicCount: sql<number>`COUNT(*)::int`,
              userId: topics.userId,
            })
            .from(topics)
            .where(sql`${topics.isDeleted} IS NOT TRUE`)
            .groupBy(topics.userId),
          ctx.serverDB
            .select({
              applicationId: sql<string>`${topics.metadata}->'bot'->>'applicationId'`,
              platform: sql<string>`${topics.metadata}->'bot'->>'platform'`,
              topicCount: sql<number>`COUNT(*)::int`,
            })
            .from(topics)
            .where(
              sql`${topics.isDeleted} IS NOT TRUE AND ${topics.metadata}->'bot'->>'applicationId' IS NOT NULL`,
            )
            .groupBy(
              sql`${topics.metadata}->'bot'->>'platform'`,
              sql`${topics.metadata}->'bot'->>'applicationId'`,
            ),
          ctx.serverDB
            .select({
              costUsd: assistantCostUsdSql,
              inputTokens: assistantInputTokensSql,
              messageCount: sql<number>`COUNT(*)::int`,
              outputTokens: assistantOutputTokensSql,
              userId: messages.userId,
            })
            .from(messages)
            .where(sql`${messages.isDeleted} IS NOT TRUE`)
            .groupBy(messages.userId),
          ctx.serverDB
            .select({
              applicationId: sql<string>`${topics.metadata}->'bot'->>'applicationId'`,
              costUsd: assistantCostUsdSql,
              inputTokens: assistantInputTokensSql,
              messageCount: sql<number>`COUNT(*)::int`,
              outputTokens: assistantOutputTokensSql,
              platform: sql<string>`${topics.metadata}->'bot'->>'platform'`,
            })
            .from(messages)
            .innerJoin(topics, eq(messages.topicId, topics.id))
            .where(
              sql`${messages.isDeleted} IS NOT TRUE AND ${topics.isDeleted} IS NOT TRUE AND ${topics.metadata}->'bot'->>'applicationId' IS NOT NULL`,
            )
            .groupBy(
              sql`${topics.metadata}->'bot'->>'platform'`,
              sql`${topics.metadata}->'bot'->>'applicationId'`,
            ),
        ]);

        const [federatedMap, runtimeStatuses] = await Promise.all([
          loadFederatedIdentityMap(ctx.serverDB, userRows),
          Promise.all(botRows.map((bot) => readBotRuntimeStatus(bot.platform, bot.applicationId))),
        ]);

        const agentCountByUser = new Map<string, number>();
        for (const row of agentCountRows) {
          agentCountByUser.set(row.userId, Number(row.agentCount) || 0);
        }

        const botCountByUser = new Map<string, number>();
        for (const bot of botRows) {
          botCountByUser.set(bot.ownerId, (botCountByUser.get(bot.ownerId) ?? 0) + 1);
        }

        const topicCountByUser = new Map<string, number>();
        for (const row of userTopicRows) {
          topicCountByUser.set(row.userId, Number(row.topicCount) || 0);
        }

        const topicCountByBot = new Map<string, number>();
        for (const row of botTopicRows) {
          if (!row.applicationId) continue;
          const key = botUsageKey(row.platform, row.applicationId);
          topicCountByBot.set(key, (topicCountByBot.get(key) ?? 0) + (Number(row.topicCount) || 0));
        }

        const usageByUser = new Map<string, Omit<OrgUsageRollup, 'topicCount'>>();
        for (const row of userMessageRows) {
          usageByUser.set(row.userId, {
            costUsd: Number(row.costUsd) || 0,
            inputTokens: Number(row.inputTokens) || 0,
            messageCount: Number(row.messageCount) || 0,
            outputTokens: Number(row.outputTokens) || 0,
          });
        }

        const usageByBot = new Map<string, Omit<OrgUsageRollup, 'topicCount'>>();
        for (const row of botMessageRows) {
          if (!row.applicationId) continue;
          const key = botUsageKey(row.platform, row.applicationId);
          const prev = usageByBot.get(key);
          usageByBot.set(key, {
            costUsd: (prev?.costUsd ?? 0) + (Number(row.costUsd) || 0),
            inputTokens: (prev?.inputTokens ?? 0) + (Number(row.inputTokens) || 0),
            messageCount: (prev?.messageCount ?? 0) + (Number(row.messageCount) || 0),
            outputTokens: (prev?.outputTokens ?? 0) + (Number(row.outputTokens) || 0),
          });
        }

        const botRecords: OrgBotRecord[] = botRows
          .map((row, index) => {
            const key = botUsageKey(row.platform, row.applicationId);
            const messageUsage = usageByBot.get(key);
            return {
              agentAvatar: row.agentAvatar ?? null,
              agentId: row.agentId,
              agentTitle: row.agentTitle || row.agentName || null,
              applicationId: row.applicationId,
              botProviderId: row.botProviderId,
              enabled: row.enabled,
              lastActiveAt: toIsoTimestamp(row.lastActiveAt),
              model: row.model ?? null,
              ownerEmail: row.ownerEmail ?? null,
              ownerId: row.ownerId,
              ownerName: formatDisplayName({
                firstName: row.ownerFirstName,
                fullName: row.ownerFullName,
                lastName: row.ownerLastName,
                username: row.ownerUsername,
              }),
              platform: row.platform,
              provider: row.provider ?? null,
              runtimeStatus: runtimeStatuses[index],
              usage: {
                costUsd: messageUsage?.costUsd ?? EMPTY_USAGE.costUsd,
                inputTokens: messageUsage?.inputTokens ?? EMPTY_USAGE.inputTokens,
                messageCount: messageUsage?.messageCount ?? EMPTY_USAGE.messageCount,
                outputTokens: messageUsage?.outputTokens ?? EMPTY_USAGE.outputTokens,
                topicCount: topicCountByBot.get(key) ?? EMPTY_USAGE.topicCount,
              },
            };
          })
          .sort(
            (a, b) =>
              b.lastActiveAt.localeCompare(a.lastActiveAt) ||
              a.botProviderId.localeCompare(b.botProviderId),
          );

        const userRecords: OrgUserRecord[] = userRows
          .map((row) => {
            const identity = {
              email: row.email,
              emailVerified: Boolean(row.emailVerified),
              hasFederatedAccount: federatedMap.get(row.id) ?? false,
            };
            const immutableAdmin = isImmutableAdmin(identity);
            const nativeAdmin = row.role === 'admin';
            const banned = Boolean(row.banned);
            const messageUsage = usageByUser.get(row.id);
            return {
              agentCount: agentCountByUser.get(row.id) ?? 0,
              avatar: row.avatar ?? null,
              banned,
              botCount: botCountByUser.get(row.id) ?? 0,
              createdAt: toIsoTimestamp(row.createdAt),
              email: row.email ?? null,
              fullName: formatDisplayName({
                firstName: row.firstName,
                fullName: row.fullName,
                lastName: row.lastName,
                username: row.username,
              }),
              immutableAdmin,
              isAdmin: isOrgAdmin({ ...identity, banned, role: row.role }),
              lastActiveAt: toIsoTimestamp(row.lastActiveAt),
              nativeAdmin,
              role:
                immutableAdmin || hasStoredAdminRole(row.role)
                  ? ('admin' as const)
                  : ('user' as const),
              usage: {
                costUsd: messageUsage?.costUsd ?? EMPTY_USAGE.costUsd,
                inputTokens: messageUsage?.inputTokens ?? EMPTY_USAGE.inputTokens,
                messageCount: messageUsage?.messageCount ?? EMPTY_USAGE.messageCount,
                outputTokens: messageUsage?.outputTokens ?? EMPTY_USAGE.outputTokens,
                topicCount: topicCountByUser.get(row.id) ?? EMPTY_USAGE.topicCount,
              },
              userId: row.id,
            };
          })
          .sort(
            (a, b) =>
              b.lastActiveAt.localeCompare(a.lastActiveAt) || a.userId.localeCompare(b.userId),
          );

        const usageTotals = userRecords.reduce<OrgUsageRollup>(
          (acc, user) => ({
            costUsd: acc.costUsd + user.usage.costUsd,
            inputTokens: acc.inputTokens + user.usage.inputTokens,
            messageCount: acc.messageCount + user.usage.messageCount,
            outputTokens: acc.outputTokens + user.usage.outputTokens,
            topicCount: acc.topicCount + user.usage.topicCount,
          }),
          { ...EMPTY_USAGE },
        );

        const overview: OrgAdminDashboard['overview'] = {
          ...usageTotals,
          activeBots: botRecords.filter((bot) => bot.enabled).length,
          bannedUsers: userRecords.filter((user) => user.banned).length,
          connectedBots: botRecords.filter(
            (bot) => bot.enabled && bot.runtimeStatus.status === 'connected',
          ).length,
          totalBots: botRecords.length,
          totalUsers: userRecords.length,
        };

        return {
          data: {
            bots: botRecords,
            overview,
            users: userRecords,
          },
          success: true,
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        console.error('[orgAdmin:dashboard]', error);
        throw new TRPCError({
          cause: error,
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to load organization admin dashboard',
        });
      }
    },
  ),

  reconnectBot: orgAdminProcedure.input(botProviderIdSchema).mutation(async ({ ctx, input }) => {
    try {
      const [row] = await ctx.serverDB
        .select({
          applicationId: agentBotProviders.applicationId,
          enabled: agentBotProviders.enabled,
          id: agentBotProviders.id,
          platform: agentBotProviders.platform,
          userId: agentBotProviders.userId,
        })
        .from(agentBotProviders)
        .where(eq(agentBotProviders.id, input.botProviderId))
        .limit(1);

      if (!row) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Bot integration not found' });
      }
      if (!row.enabled) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Cannot reconnect a disabled bot',
        });
      }

      await getBotMessageRouter().invalidateBot(row.platform, row.applicationId);

      const gateway = new GatewayService();
      try {
        await gateway.stopClient(row.platform, row.applicationId, row.userId);
      } catch (error) {
        console.error('[orgAdmin:reconnectBot] stopClient failed before restart:', error);
      }

      const outcome = await gateway.startClient(row.platform, row.applicationId, row.userId);
      const runtimeStatus = await readBotRuntimeStatus(row.platform, row.applicationId);

      logAdminAudit({
        action: 'reconnectBot',
        actorUserId: ctx.userId,
        details: { applicationId: row.applicationId, outcome, platform: row.platform },
        targetId: row.id,
      });

      return {
        data: {
          outcome,
          runtimeStatus,
        },
        message: outcome === 'queued' ? 'Bot reconnect queued' : 'Bot reconnected',
        success: true as const,
      };
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      console.error('[orgAdmin:reconnectBot]', error);
      throw new TRPCError({
        cause: error,
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to reconnect bot',
      });
    }
  }),

  setBotEnabled: orgAdminProcedure.input(setBotEnabledSchema).mutation(async ({ ctx, input }) => {
    try {
      const [row] = await ctx.serverDB
        .select({
          applicationId: agentBotProviders.applicationId,
          enabled: agentBotProviders.enabled,
          id: agentBotProviders.id,
          platform: agentBotProviders.platform,
          userId: agentBotProviders.userId,
        })
        .from(agentBotProviders)
        .where(eq(agentBotProviders.id, input.botProviderId))
        .limit(1);

      if (!row) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Bot integration not found' });
      }

      const previousEnabled = row.enabled;
      const writeTimestamp = new Date();

      // Persist the desired state first because GatewayService.startClient queries enabled rows.
      await ctx.serverDB
        .update(agentBotProviders)
        .set({ enabled: input.enabled, updatedAt: writeTimestamp })
        .where(eq(agentBotProviders.id, row.id));

      let outcome: 'started' | 'queued' | undefined;
      try {
        await getBotMessageRouter().invalidateBot(row.platform, row.applicationId);

        const gateway = new GatewayService();
        if (input.enabled) {
          outcome = await gateway.startClient(row.platform, row.applicationId, row.userId);
        } else {
          await gateway.stopClient(row.platform, row.applicationId, row.userId);
        }
      } catch (runtimeError) {
        // Optimistic CAS rollback: only revert if no newer concurrent write superseded ours.
        const reverted = await ctx.serverDB
          .update(agentBotProviders)
          .set({ enabled: previousEnabled, updatedAt: new Date() })
          .where(
            and(eq(agentBotProviders.id, row.id), eq(agentBotProviders.updatedAt, writeTimestamp)),
          )
          .returning({ id: agentBotProviders.id });

        if (reverted.length > 0) {
          try {
            await getBotMessageRouter().invalidateBot(row.platform, row.applicationId);
          } catch (invalidateError) {
            console.error(
              '[orgAdmin:setBotEnabled] rollback invalidateBot failed:',
              invalidateError,
            );
          }
        }
        throw runtimeError;
      }

      const runtimeStatus = await readBotRuntimeStatus(row.platform, row.applicationId);

      logAdminAudit({
        action: 'setBotEnabled',
        actorUserId: ctx.userId,
        details: {
          applicationId: row.applicationId,
          enabled: input.enabled,
          outcome,
          platform: row.platform,
        },
        targetId: row.id,
      });

      return {
        data: {
          enabled: input.enabled,
          outcome,
          runtimeStatus,
        },
        message: input.enabled
          ? outcome === 'queued'
            ? 'Bot enabled and queued to connect'
            : 'Bot enabled'
          : 'Bot disabled',
        success: true as const,
      };
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      console.error('[orgAdmin:setBotEnabled]', error);
      throw new TRPCError({
        cause: error,
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to update bot status',
      });
    }
  }),

  setUserBanned: orgAdminProcedure.input(setUserBannedSchema).mutation(async ({ ctx, input }) => {
    try {
      if (input.userId === ctx.userId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Cannot ban your own account',
        });
      }

      const [target] = await ctx.serverDB
        .select({
          banned: users.banned,
          email: users.email,
          emailVerified: users.emailVerified,
          id: users.id,
          role: users.role,
        })
        .from(users)
        .where(eq(users.id, input.userId))
        .limit(1);

      if (!target) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }

      const federatedMap = await loadFederatedIdentityMap(ctx.serverDB, [target]);
      const resolvedTarget = {
        ...target,
        hasFederatedAccount: federatedMap.get(target.id) ?? false,
      };

      if (input.banned && isImmutableAdmin(resolvedTarget)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Cannot ban an AUTH_ADMIN_EMAILS super-admin',
        });
      }

      const now = new Date();
      const revokedSessionTokens = await ctx.serverDB.transaction(async (tx) => {
        const existingSessions = await tx
          .select({ token: session.token })
          .from(session)
          .where(eq(session.userId, target.id));

        await tx
          .update(users)
          .set({
            banExpires: null,
            banReason: input.banned ? input.reason?.trim() || null : null,
            banned: input.banned,
            updatedAt: now,
          })
          .where(eq(users.id, target.id));

        if (input.banned) {
          await tx
            .update(apiKeys)
            .set({ enabled: false, updatedAt: now })
            .where(eq(apiKeys.userId, target.id));
          await revokeOIDCArtifactsByUserId(tx as unknown as typeof ctx.serverDB, target.id);
        }

        // Delete remaining DB sessions on both ban and unban so a failed prior eviction
        // cannot resurrect a pre-ban session when the account is reactivated.
        await tx.delete(session).where(eq(session.userId, target.id));

        return existingSessions.map((entry) => entry.token);
      });

      // Run Better Auth session + cookieCache epoch invalidation on both ban and unban.
      await revokeBetterAuthSessions(target.id, revokedSessionTokens);

      logAdminAudit({
        action: 'setUserBanned',
        actorUserId: ctx.userId,
        details: { banned: input.banned, reason: input.reason?.trim() || null },
        targetId: target.id,
      });

      return {
        message: input.banned ? 'User banned' : 'User unbanned',
        success: true as const,
      };
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      console.error('[orgAdmin:setUserBanned]', error);
      throw new TRPCError({
        cause: error,
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to update user ban status',
      });
    }
  }),

  setUserRole: orgAdminProcedure.input(setUserRoleSchema).mutation(async ({ ctx, input }) => {
    try {
      if (input.userId === ctx.userId && input.role !== 'admin') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Cannot revoke your own admin role',
        });
      }

      const [target] = await ctx.serverDB
        .select({
          banned: users.banned,
          email: users.email,
          emailVerified: users.emailVerified,
          id: users.id,
          role: users.role,
        })
        .from(users)
        .where(eq(users.id, input.userId))
        .limit(1);

      if (!target) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }

      const federatedMap = await loadFederatedIdentityMap(ctx.serverDB, [target]);
      const resolvedTarget = {
        ...target,
        hasFederatedAccount: federatedMap.get(target.id) ?? false,
      };

      if (input.role !== 'admin' && isImmutableAdmin(resolvedTarget)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Cannot revoke an AUTH_ADMIN_EMAILS super-admin',
        });
      }

      // Preserve native Better Auth platform admins ('admin'): never downgrade or strip them.
      if (target.role === 'admin') {
        if (input.role !== 'admin') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'Native platform admin role cannot be modified from Organization Admin Console',
          });
        }

        return {
          message: 'Role updated',
          success: true as const,
        };
      }

      if (target.banned && input.role === 'admin') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Unban user before granting admin role',
        });
      }

      const persistedRole = input.role === 'admin' ? ORG_ADMIN_ROLE : 'user';
      if (target.role !== persistedRole) {
        await ctx.serverDB
          .update(users)
          .set({ role: persistedRole, updatedAt: new Date() })
          .where(eq(users.id, target.id));
      }

      logAdminAudit({
        action: 'setUserRole',
        actorUserId: ctx.userId,
        details: { persistedRole, requestedRole: input.role },
        targetId: target.id,
      });

      return {
        message: 'Role updated',
        success: true as const,
      };
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      console.error('[orgAdmin:setUserRole]', error);
      throw new TRPCError({
        cause: error,
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to update user role',
      });
    }
  }),
});
