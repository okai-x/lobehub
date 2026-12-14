// @vitest-environment node
import { is, SQL } from 'drizzle-orm';
import { PgColumn, PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockAuthEnv,
  mockDeleteSessions,
  mockDeleteUserSessions,
  mockGetBotRuntimeStatus,
  mockGetServerDB,
  mockInvalidateBot,
  mockRevokeOIDCArtifacts,
  mockSecondarySet,
  mockStartClient,
  mockStopClient,
} = vi.hoisted(() => ({
  mockAuthEnv: {
    AUTH_ADMIN_EMAILS: 'founder@pranalab.ai' as string | undefined,
  },
  mockDeleteSessions: vi.fn(async () => {}),
  mockDeleteUserSessions: vi.fn(async () => {}),
  mockGetBotRuntimeStatus: vi.fn(),
  mockGetServerDB: vi.fn(),
  mockInvalidateBot: vi.fn(async () => {}),
  mockRevokeOIDCArtifacts: vi.fn(async () => {}),
  mockSecondarySet: vi.fn(async () => {}),
  mockStartClient: vi.fn(async () => 'started' as 'started' | 'queued'),
  mockStopClient: vi.fn(async () => {}),
}));

vi.mock('@/auth', () => ({
  auth: {
    $context: Promise.resolve({
      internalAdapter: {
        deleteSessions: mockDeleteSessions,
        deleteUserSessions: mockDeleteUserSessions,
      },
      options: {
        secondaryStorage: {
          delete: vi.fn(async () => {}),
          get: vi.fn(async () => null),
          set: mockSecondarySet,
        },
      },
    }),
  },
}));

vi.mock('@/envs/auth', () => ({
  authEnv: mockAuthEnv,
}));

vi.mock('@/database/core/db-adaptor', () => ({
  getServerDB: mockGetServerDB,
}));

vi.mock('@/libs/oidc-provider/access-control', () => ({
  revokeOIDCArtifactsByUserId: mockRevokeOIDCArtifacts,
}));

vi.mock('@/server/services/bot/BotMessageRouter', () => ({
  getBotMessageRouter: () => ({
    invalidateBot: mockInvalidateBot,
  }),
}));

vi.mock('@/server/services/gateway', () => ({
  GatewayService: vi.fn(function () {
    return {
      startClient: mockStartClient,
      stopClient: mockStopClient,
    };
  }),
}));

vi.mock('@/server/services/gateway/runtimeStatus', () => ({
  getBotRuntimeStatus: mockGetBotRuntimeStatus,
}));

const { ORG_ADMIN_ROLE } = await import('./_helpers/orgAdminAuth');
const { orgAdminRouter } = await import('./orgAdmin');

const dialect = new PgDialect();

const compileFragment = (fragment: unknown): string => {
  if (!fragment) return '';
  if (is(fragment, SQL)) {
    return dialect.sqlToQuery(fragment).sql;
  }
  if (fragment instanceof PgColumn) {
    return `${fragment.table ? `"${(fragment.table as any)[Symbol.for('drizzle:Name')] ?? ''}".` : ''}"${fragment.name}"`;
  }
  if (typeof fragment === 'object') {
    return Object.values(fragment as Record<string, unknown>)
      .map(compileFragment)
      .filter(Boolean)
      .join(', ');
  }
  return String(fragment);
};

interface QueryRecorder {
  compiledSql: string[];
  deletedTables: unknown[];
  selectProjections: Array<Record<string, unknown>>;
  transactionCommitted: boolean;
  transactionStarted: boolean;
  updatedPayloads: Array<{ payload: Record<string, unknown>; table: unknown }>;
}

const createMockServerDB = (
  selectQueue: unknown[][],
  options?: { onUpdate?: () => void; returningQueue?: unknown[][] },
) => {
  let selectIndex = 0;
  let returningIndex = 0;
  const recorder: QueryRecorder = {
    compiledSql: [],
    deletedTables: [],
    selectProjections: [],
    transactionCommitted: false,
    transactionStarted: false,
    updatedPayloads: [],
  };

  const nextSelectResult = () => selectQueue[selectIndex++] ?? [];

  const makeDbObject = (): any => ({
    delete: vi.fn((table: unknown) => {
      recorder.deletedTables.push(table);
      return {
        where: vi.fn(async (expr: unknown) => {
          recorder.compiledSql.push(`DELETE WHERE ${compileFragment(expr)}`);
          return [];
        }),
      };
    }),
    select: vi.fn((projection: Record<string, unknown>) => {
      recorder.selectProjections.push(projection);
      recorder.compiledSql.push(`SELECT ${compileFragment(projection)}`);
      const rows = nextSelectResult();
      const chain: any = Object.assign(Promise.resolve(rows), {
        from: vi.fn(() => chain),
        groupBy: vi.fn(async (...cols: unknown[]) => {
          recorder.compiledSql.push(`GROUP BY ${cols.map(compileFragment).join(', ')}`);
          return rows;
        }),
        innerJoin: vi.fn((_table: unknown, onExpr: unknown) => {
          recorder.compiledSql.push(`INNER JOIN ON ${compileFragment(onExpr)}`);
          return chain;
        }),
        leftJoin: vi.fn((_table: unknown, onExpr: unknown) => {
          recorder.compiledSql.push(`LEFT JOIN ON ${compileFragment(onExpr)}`);
          return chain;
        }),
        limit: vi.fn(async () => rows),
        where: vi.fn((expr: unknown) => {
          recorder.compiledSql.push(`WHERE ${compileFragment(expr)}`);
          return chain;
        }),
      });
      return chain;
    }),
    transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => {
      recorder.transactionStarted = true;
      const tx = makeDbObject();
      const result = await cb(tx);
      recorder.transactionCommitted = true;
      return result;
    }),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((payload: Record<string, unknown>) => ({
        where: vi.fn((expr: unknown) => {
          recorder.compiledSql.push(`UPDATE WHERE ${compileFragment(expr)}`);
          recorder.updatedPayloads.push({ payload, table });
          options?.onUpdate?.();
          const returningRows = options?.returningQueue?.[returningIndex++] ?? [{ id: 'bot-1' }];
          return Object.assign(Promise.resolve([]), {
            returning: vi.fn(async () => returningRows),
          });
        }),
      })),
    })),
  });

  const db = makeDbObject();
  mockGetServerDB.mockResolvedValue(db);

  return { db, recorder };
};

const adminCallerRow = {
  banned: false,
  email: 'admin@pranalab.ai',
  emailVerified: true,
  id: 'admin-1',
  role: ORG_ADMIN_ROLE,
};

const encodeFakeJwt = (payload: Record<string, unknown>) =>
  `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.sig`;

describe('orgAdminRouter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthEnv.AUTH_ADMIN_EMAILS = 'founder@pranalab.ai';
    mockStartClient.mockResolvedValue('started');
    mockGetBotRuntimeStatus.mockResolvedValue({
      applicationId: 'cli_a1',
      platform: 'feishu',
      status: 'connected',
      updatedAt: 1_700_000_000_000,
    });
  });

  describe('access guard', () => {
    it('rejects non-admin callers with FORBIDDEN', async () => {
      const { db } = createMockServerDB([
        [
          {
            banned: false,
            email: 'member@pranalab.ai',
            emailVerified: true,
            id: 'user-1',
            role: 'user',
          },
        ],
      ]);
      const caller = orgAdminRouter.createCaller({ serverDB: db, userId: 'user-1' } as any);

      await expect(caller.dashboard()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('rejects unverified credential accounts with allowlisted emails even with linked different-email OAuth', async () => {
      const { db } = createMockServerDB([
        [
          {
            banned: false,
            email: 'founder@pranalab.ai',
            emailVerified: false,
            id: 'user-spoof',
            role: 'user',
          },
        ],
        // explicit accounts lookup for unverified caller
        [
          { idToken: null, providerId: 'credential', userId: 'user-spoof' },
          {
            idToken: encodeFakeJwt({ email: 'evil@other.com' }),
            providerId: 'github',
            userId: 'user-spoof',
          },
        ],
      ]);
      const caller = orgAdminRouter.createCaller({ serverDB: db, userId: 'user-spoof' } as any);

      await expect(caller.dashboard()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('rejects banned DB admins with FORBIDDEN', async () => {
      const { db } = createMockServerDB([
        [
          {
            banned: true,
            email: 'admin@pranalab.ai',
            emailVerified: true,
            id: 'admin-1',
            role: ORG_ADMIN_ROLE,
          },
        ],
      ]);
      const caller = orgAdminRouter.createCaller({ serverDB: db, userId: 'admin-1' } as any);

      await expect(caller.dashboard()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('rejects workspace-bound full-access API keys even for org admins', async () => {
      const { db } = createMockServerDB([[adminCallerRow]]);
      const caller = orgAdminRouter.createCaller({
        apiKeyScopes: null,
        apiKeyWorkspaceId: 'ws-1',
        serverDB: db,
        userId: 'admin-1',
        workspaceId: 'ws-1',
      } as any);

      await expect(caller.dashboard()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(db.select).not.toHaveBeenCalled();
    });

    it('rejects restricted API keys even without a workspace binding', async () => {
      const { db } = createMockServerDB([[adminCallerRow]]);
      const caller = orgAdminRouter.createCaller({
        apiKeyScopes: ['agent:read'],
        apiKeyWorkspaceId: null,
        serverDB: db,
        userId: 'admin-1',
      } as any);

      await expect(caller.dashboard()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('dashboard', () => {
    it('attributes usage by exact (platform, applicationId), tolerates status errors, and never queries private columns', async () => {
      const now = new Date('2026-12-10T10:00:00.000Z');
      const earlier = new Date('2026-12-09T08:00:00.000Z');

      const entraAccountRow = {
        idToken: encodeFakeJwt({
          email: 'founder@pranalab.ai',
          preferred_username: 'founder@pranalab.ai',
        }),
        providerId: 'microsoft',
        userId: 'user-founder',
      };

      const { db, recorder } = createMockServerDB([
        // 1. orgAdminProcedure caller lookup (Entra SSO user with emailVerified=false)
        [
          {
            banned: false,
            email: 'founder@pranalab.ai',
            emailVerified: false,
            id: 'user-founder',
            role: 'user',
          },
        ],
        // 2. orgAdminProcedure accounts lookup for caller
        [entraAccountRow],
        // 3. users
        [
          {
            avatar: 'https://example.com/a.png',
            banned: false,
            createdAt: earlier,
            email: 'founder@pranalab.ai',
            emailVerified: false,
            firstName: null,
            fullName: 'Founder',
            id: 'user-founder',
            lastActiveAt: now,
            lastName: null,
            role: 'user',
            username: 'founder',
          },
          {
            avatar: null,
            banned: true,
            createdAt: earlier,
            email: 'bob@pranalab.ai',
            emailVerified: true,
            firstName: 'Bob',
            fullName: null,
            id: 'user-bob',
            lastActiveAt: earlier,
            lastName: 'Lee',
            role: ORG_ADMIN_ROLE,
            username: 'bob',
          },
        ],
        // 4. bots: same appId under distinct platforms ('lark' vs 'feishu')
        [
          {
            agentAvatar: '🤖',
            agentId: 'agt-shared',
            agentName: null,
            agentTitle: 'Shared Agent',
            applicationId: 'cli_same',
            botProviderId: 'bot-lark',
            enabled: true,
            lastActiveAt: now,
            model: 'claude-3-7-sonnet',
            ownerEmail: 'founder@pranalab.ai',
            ownerFirstName: null,
            ownerFullName: 'Founder',
            ownerId: 'user-founder',
            ownerLastName: null,
            ownerUsername: 'founder',
            platform: 'lark',
            provider: 'anthropic',
          },
          {
            agentAvatar: '🤖',
            agentId: 'agt-shared',
            agentName: null,
            agentTitle: 'Shared Agent',
            applicationId: 'cli_same',
            botProviderId: 'bot-feishu',
            enabled: true,
            lastActiveAt: earlier,
            model: 'claude-3-7-sonnet',
            ownerEmail: 'founder@pranalab.ai',
            ownerFirstName: null,
            ownerFullName: 'Founder',
            ownerId: 'user-founder',
            ownerLastName: null,
            ownerUsername: 'founder',
            platform: 'feishu',
            provider: 'anthropic',
          },
        ],
        // 5. non-virtual agent counts
        [{ agentCount: 1, userId: 'user-founder' }],
        // 6. user topic counts
        [{ topicCount: 4, userId: 'user-founder' }],
        // 7. bot topic counts (exact platform key!)
        [
          { applicationId: 'cli_same', platform: 'lark', topicCount: 2 },
          { applicationId: 'cli_same', platform: 'feishu', topicCount: 1 },
        ],
        // 8. user message rollups
        [
          {
            costUsd: 3.5,
            inputTokens: 3000,
            messageCount: 30,
            outputTokens: 1500,
            userId: 'user-founder',
          },
        ],
        // 9. bot message rollups
        [
          {
            applicationId: 'cli_same',
            costUsd: 1,
            inputTokens: 1000,
            messageCount: 10,
            outputTokens: 500,
            platform: 'lark',
          },
          {
            applicationId: 'cli_same',
            costUsd: 0.5,
            inputTokens: 500,
            messageCount: 5,
            outputTokens: 250,
            platform: 'feishu',
          },
        ],
        // 10. dashboard accounts lookup for unverified user-founder
        [entraAccountRow],
      ]);

      mockGetBotRuntimeStatus
        .mockResolvedValueOnce({
          applicationId: 'cli_same',
          platform: 'lark',
          status: 'connected',
          updatedAt: 100,
        })
        .mockRejectedValueOnce(new Error('Redis connection refused'));

      const caller = orgAdminRouter.createCaller({ serverDB: db, userId: 'user-founder' } as any);
      const result = await caller.dashboard();

      expect(result.success).toBe(true);
      expect(result.data.bots[0]).toMatchObject({
        botProviderId: 'bot-lark',
        platform: 'lark',
        runtimeStatus: { status: 'connected' },
        usage: {
          costUsd: 1,
          inputTokens: 1000,
          messageCount: 10,
          outputTokens: 500,
          topicCount: 2,
        },
      });
      expect(result.data.bots[1]).toMatchObject({
        botProviderId: 'bot-feishu',
        platform: 'feishu',
        runtimeStatus: {
          errorCode: 'status_unavailable',
          errorMessage: 'Status unavailable',
          status: 'disconnected',
        },
        usage: {
          costUsd: 0.5,
          inputTokens: 500,
          messageCount: 5,
          outputTokens: 250,
          topicCount: 1,
        },
      });

      const allSql = recorder.compiledSql.join('\n');
      expect(allSql).not.toMatch(
        /\b(?:content|system_role|editor_data|credentials|history_summary|reasoning)\b/i,
      );
      expect(allSql).not.toMatch(/"topics"\."title"/i);
    });
  });

  describe('setBotEnabled', () => {
    it('updates DB first, invalidates bot cache, starts gateway client, and returns outcome', async () => {
      const callOrder: string[] = [];
      const auditSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
      mockInvalidateBot.mockImplementation(async () => {
        callOrder.push('invalidateBot');
      });
      mockStartClient.mockImplementation(async () => {
        callOrder.push('startClient');
        return 'queued';
      });

      const { db } = createMockServerDB(
        [
          [adminCallerRow],
          [
            {
              applicationId: 'cli_a1',
              enabled: false,
              id: 'bot-1',
              platform: 'feishu',
              userId: 'owner-1',
            },
          ],
        ],
        { onUpdate: () => callOrder.push('dbUpdate') },
      );

      const caller = orgAdminRouter.createCaller({ serverDB: db, userId: 'admin-1' } as any);
      const res = await caller.setBotEnabled({ botProviderId: 'bot-1', enabled: true });

      expect(callOrder).toEqual(['dbUpdate', 'invalidateBot', 'startClient']);
      expect(res).toMatchObject({
        data: { enabled: true, outcome: 'queued', runtimeStatus: { status: 'connected' } },
        message: 'Bot enabled and queued to connect',
        success: true,
      });
      expect(auditSpy).toHaveBeenCalledWith(
        '[orgAdmin:audit]',
        expect.stringContaining('"action":"setBotEnabled"'),
      );
      auditSpy.mockRestore();
    });

    it('rolls back DB enabled flag via CAS when gateway fails, and skips invalidateBot if a concurrent write won', async () => {
      mockStartClient.mockRejectedValueOnce(new Error('gateway unreachable'));

      const { db, recorder } = createMockServerDB(
        [
          [adminCallerRow],
          [
            {
              applicationId: 'cli_a1',
              enabled: false,
              id: 'bot-1',
              platform: 'feishu',
              userId: 'owner-1',
            },
          ],
        ],
        { returningQueue: [[{ id: 'bot-1' }], [{ id: 'bot-1' }]] },
      );

      const caller = orgAdminRouter.createCaller({ serverDB: db, userId: 'admin-1' } as any);
      await expect(
        caller.setBotEnabled({ botProviderId: 'bot-1', enabled: true }),
      ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

      expect(recorder.updatedPayloads).toHaveLength(2);
      expect(recorder.updatedPayloads[0]?.payload).toMatchObject({ enabled: true });
      expect(recorder.updatedPayloads[1]?.payload).toMatchObject({ enabled: false });
      expect(mockInvalidateBot).toHaveBeenCalledTimes(2);

      // Now simulate CAS mismatch (returning []) -> rollback invalidateBot skipped!
      mockInvalidateBot.mockClear();
      mockStartClient.mockRejectedValueOnce(new Error('stale failure'));
      const { db: dbRace } = createMockServerDB(
        [
          [adminCallerRow],
          [
            {
              applicationId: 'cli_a1',
              enabled: false,
              id: 'bot-1',
              platform: 'feishu',
              userId: 'owner-1',
            },
          ],
        ],
        { returningQueue: [[], []] },
      );
      const raceCaller = orgAdminRouter.createCaller({
        serverDB: dbRace,
        userId: 'admin-1',
      } as any);
      await expect(
        raceCaller.setBotEnabled({ botProviderId: 'bot-1', enabled: true }),
      ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
      expect(mockInvalidateBot).toHaveBeenCalledTimes(1);
    });
  });

  describe('reconnectBot', () => {
    it('rejects disabled bots and preserves queued outcome with audit log', async () => {
      const { db } = createMockServerDB([
        [adminCallerRow],
        [
          {
            applicationId: 'cli_a1',
            enabled: false,
            id: 'bot-1',
            platform: 'feishu',
            userId: 'owner-1',
          },
        ],
      ]);
      const caller = orgAdminRouter.createCaller({ serverDB: db, userId: 'admin-1' } as any);
      await expect(caller.reconnectBot({ botProviderId: 'bot-1' })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });

      const auditSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
      mockStopClient.mockRejectedValueOnce(new Error('not running'));
      mockStartClient.mockResolvedValueOnce('queued');
      const { db: db2 } = createMockServerDB([
        [adminCallerRow],
        [
          {
            applicationId: 'cli_a1',
            enabled: true,
            id: 'bot-1',
            platform: 'feishu',
            userId: 'owner-1',
          },
        ],
      ]);
      const caller2 = orgAdminRouter.createCaller({ serverDB: db2, userId: 'admin-1' } as any);
      const res = await caller2.reconnectBot({ botProviderId: 'bot-1' });
      expect(res).toMatchObject({
        data: { outcome: 'queued', runtimeStatus: { status: 'connected' } },
        message: 'Bot reconnect queued',
        success: true,
      });
      auditSpy.mockRestore();
    });
  });

  describe('setUserBanned', () => {
    it('protects verified immutable admins from ban, allows banning unverified squatters, and evicts sessions on BOTH ban and unban', async () => {
      // Verified immutable admin cannot be banned
      const { db } = createMockServerDB([
        [adminCallerRow],
        [
          {
            banned: false,
            email: 'founder@pranalab.ai',
            emailVerified: true,
            id: 'user-founder',
            role: 'user',
          },
        ],
      ]);
      const caller = orgAdminRouter.createCaller({ serverDB: db, userId: 'admin-1' } as any);
      await expect(
        caller.setUserBanned({ banned: true, userId: 'user-founder' }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      // Recovery unban of a banned verified immutable admin succeeds AND evicts any stale sessions
      const { db: dbUnban } = createMockServerDB([
        [adminCallerRow],
        [
          {
            banned: true,
            email: 'founder@pranalab.ai',
            emailVerified: true,
            id: 'user-founder',
            role: 'user',
          },
        ],
        [{ token: 'stale-tok' }],
      ]);
      const unbanCaller = orgAdminRouter.createCaller({
        serverDB: dbUnban,
        userId: 'admin-1',
      } as any);
      const unbanRes = await unbanCaller.setUserBanned({ banned: false, userId: 'user-founder' });
      expect(unbanRes).toEqual({ message: 'User unbanned', success: true });
      expect(mockDeleteSessions).toHaveBeenCalledWith(['stale-tok']);
      expect(mockDeleteUserSessions).toHaveBeenCalledWith('user-founder');
      expect(mockSecondarySet).toHaveBeenCalledWith(
        'ban-epoch:user-founder',
        expect.any(String),
        300,
      );
    });
  });

  describe('setUserRole', () => {
    it('preserves native Better Auth admin role and writes decoupled org_admin for regular members', async () => {
      // Native admin cannot be revoked from Org Admin Console
      const { db: dbNative } = createMockServerDB([
        [adminCallerRow],
        [
          {
            banned: false,
            email: 'root@pranalab.ai',
            emailVerified: true,
            id: 'user-native',
            role: 'admin',
          },
        ],
      ]);
      const nativeCaller = orgAdminRouter.createCaller({
        serverDB: dbNative,
        userId: 'admin-1',
      } as any);
      await expect(
        nativeCaller.setUserRole({ role: 'user', userId: 'user-native' }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      // Repeated grant on native admin is a no-op that never overwrites 'admin'
      const { db: dbNativeGrant, recorder: recNativeGrant } = createMockServerDB([
        [adminCallerRow],
        [
          {
            banned: false,
            email: 'root@pranalab.ai',
            emailVerified: true,
            id: 'user-native',
            role: 'admin',
          },
        ],
      ]);
      const nativeGrantCaller = orgAdminRouter.createCaller({
        serverDB: dbNativeGrant,
        userId: 'admin-1',
      } as any);
      const grantNativeRes = await nativeGrantCaller.setUserRole({
        role: 'admin',
        userId: 'user-native',
      });
      expect(grantNativeRes).toEqual({ message: 'Role updated', success: true });
      expect(recNativeGrant.updatedPayloads).toHaveLength(0);

      // Granting admin on a regular member writes ORG_ADMIN_ROLE ('org_admin')
      const { db, recorder } = createMockServerDB([
        [adminCallerRow],
        [
          {
            banned: false,
            email: 'bob@pranalab.ai',
            emailVerified: true,
            id: 'user-bob',
            role: 'user',
          },
        ],
      ]);
      const caller = orgAdminRouter.createCaller({ serverDB: db, userId: 'admin-1' } as any);
      await caller.setUserRole({ role: 'admin', userId: 'user-bob' });
      expect(recorder.updatedPayloads[0]?.payload).toMatchObject({ role: ORG_ADMIN_ROLE });
    });
  });
});
