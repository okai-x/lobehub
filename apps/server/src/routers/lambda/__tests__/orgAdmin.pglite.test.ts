// @vitest-environment node
import type { LobeChatDatabase } from '@lobechat/database';
import {
  account,
  agentBotProviders,
  agents,
  messages,
  session,
  topics,
  users,
} from '@lobechat/database/schemas';
import { getTestDB } from '@lobechat/database/test-utils';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { UserModel } from '@/database/models/user';

const {
  mockAuthEnv,
  mockDeleteSessions,
  mockDeleteUserSessions,
  mockGetBotRuntimeStatus,
  mockInvalidateBot,
  mockSecondarySet,
  mockStartClient,
  mockStopClient,
} = vi.hoisted(() => ({
  mockAuthEnv: {
    AUTH_ADMIN_EMAILS: 'kai@pranalab.ai,kai2@pranalab.ai' as string | undefined,
  },
  mockDeleteSessions: vi.fn(async () => {}),
  mockDeleteUserSessions: vi.fn(async () => {}),
  mockGetBotRuntimeStatus: vi.fn(),
  mockInvalidateBot: vi.fn(async () => {}),
  mockSecondarySet: vi.fn(async () => {}),
  mockStartClient: vi.fn(async () => 'started' as 'started' | 'queued'),
  mockStopClient: vi.fn(async () => {}),
}));

let testDB: LobeChatDatabase;

vi.mock('@/database/core/db-adaptor', () => ({
  getServerDB: vi.fn(async () => testDB),
}));

vi.mock('@/envs/auth', () => ({
  authEnv: mockAuthEnv,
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

const { orgAdminRouter } = await import('../orgAdmin');

const encodeFakeJwt = (payload: Record<string, unknown>) =>
  `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.sig`;

describe('orgAdminRouter · real PGlite integration', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockAuthEnv.AUTH_ADMIN_EMAILS = 'kai@pranalab.ai,kai2@pranalab.ai';
    process.env.AUTH_MICROSOFT_TENANT_ID = '55015a36-7802-4ec8-9f2a-089a1e96f16f';
    mockStartClient.mockResolvedValue('started');
    mockGetBotRuntimeStatus.mockImplementation(async (platform: string, applicationId: string) => ({
      applicationId,
      platform,
      status: 'connected',
      updatedAt: 1_700_000_000_000,
    }));

    testDB = await getTestDB();
    await testDB.delete(messages);
    await testDB.delete(topics);
    await testDB.delete(agentBotProviders);
    await testDB.delete(agents);
    await testDB.delete(session);
    await testDB.delete(account);
    await testDB.delete(users);
  });

  it('authorizes Entra SSO allowlisted admin, rejects unverified credential+linked-OAuth squatter, preserves native admin, separates lark/feishu/web usage, and executes zero prohibited SQL columns', async () => {
    // 1. Real Entra SSO admin (emailVerified = false, Microsoft id_token asserts email + tid)
    await testDB.insert(users).values([
      {
        email: 'kai@pranalab.ai',
        emailVerified: false,
        fullName: 'Kai Entra',
        id: 'user_entra',
        role: 'user',
      },
      // 2. Unverified credential squatter on allowlisted email + unrelated GitHub OAuth account
      {
        email: 'kai2@pranalab.ai',
        emailVerified: false,
        fullName: 'Squatter',
        id: 'user_squatter',
        role: 'user',
      },
      // 3. Native Better Auth platform admin
      {
        email: 'root@pranalab.ai',
        emailVerified: true,
        fullName: 'Platform Root',
        id: 'user_native_admin',
        role: 'admin',
      },
    ]);

    await testDB.insert(account).values([
      {
        accountId: 'entra-oid-1',
        id: 'acc_entra_1',
        idToken: encodeFakeJwt({
          email: 'kai@pranalab.ai',
          preferred_username: 'kai@pranalab.ai',
          tid: '55015a36-7802-4ec8-9f2a-089a1e96f16f',
        }),
        providerId: 'microsoft',
        updatedAt: new Date(),
        userId: 'user_entra',
      },
      {
        accountId: 'cred-1',
        id: 'acc_squatter_cred',
        providerId: 'credential',
        updatedAt: new Date(),
        userId: 'user_squatter',
      },
      {
        accountId: 'gh-evil-1',
        id: 'acc_squatter_gh',
        idToken: encodeFakeJwt({ email: 'other@evil.com' }),
        providerId: 'github',
        updatedAt: new Date(),
        userId: 'user_squatter',
      },
    ]);

    await testDB.insert(session).values({
      expiresAt: new Date(Date.now() + 3600_000),
      id: 'sess_entra_1',
      token: 'tok_entra_1',
      updatedAt: new Date(),
      userId: 'user_entra',
    });

    // Verify UserModel.getUserState & UserModel.getBanState against real Postgres
    const entraState = await new UserModel(testDB, 'user_entra').getUserState(async () => ({}));
    expect(entraState.hasFederatedAccount).toBe(true);

    const entraBanState = await UserModel.getBanState(testDB, 'user_entra', 'tok_entra_1');
    expect(entraBanState).toMatchObject({
      banned: false,
      emailVerified: false,
      hasFederatedAccount: true,
      sessionActive: true,
    });
    const missingSessionState = await UserModel.getBanState(testDB, 'user_entra', 'tok_deleted');
    expect(missingSessionState?.sessionActive).toBe(false);

    const squatterState = await new UserModel(testDB, 'user_squatter').getUserState(
      async () => ({}),
    );
    expect(squatterState.hasFederatedAccount).toBe(false);

    // Squatter MUST be rejected by orgAdminProcedure
    const squatterCaller = orgAdminRouter.createCaller({
      serverDB: testDB,
      userId: 'user_squatter',
    } as any);
    await expect(squatterCaller.dashboard()).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Create 1 agent with 2 bot bindings sharing the same applicationId on 'lark' vs 'feishu'
    await testDB.insert(agents).values({
      id: 'agt_shared',
      model: 'claude-3-7-sonnet',
      provider: 'anthropic',
      systemRole: 'SECRET_SYSTEM_PROMPT_NEVER_READ',
      title: 'Shared Bot Agent',
      userId: 'user_entra',
    });

    await testDB.insert(agentBotProviders).values([
      {
        agentId: 'agt_shared',
        applicationId: 'cli_same',
        credentials: 'ENCRYPTED_SECRET_LARK',
        enabled: true,
        platform: 'lark',
        userId: 'user_entra',
      },
      {
        agentId: 'agt_shared',
        applicationId: 'cli_same',
        credentials: 'ENCRYPTED_SECRET_FEISHU',
        enabled: true,
        platform: 'feishu',
        userId: 'user_entra',
      },
    ]);

    // 1 web chat topic + 1 lark topic + 1 feishu topic on the same agent
    await testDB.insert(topics).values([
      {
        agentId: 'agt_shared',
        historySummary: 'PRIVATE_HISTORY_SUMMARY',
        id: 'tpc_web',
        title: 'PRIVATE_WEB_TITLE',
        userId: 'user_entra',
      },
      {
        agentId: 'agt_shared',
        id: 'tpc_lark',
        metadata: { bot: { applicationId: 'cli_same', platform: 'lark' } } as any,
        title: 'PRIVATE_LARK_TITLE',
        userId: 'user_entra',
      },
      {
        agentId: 'agt_shared',
        id: 'tpc_feishu',
        metadata: { bot: { applicationId: 'cli_same', platform: 'feishu' } } as any,
        title: 'PRIVATE_FEISHU_TITLE',
        userId: 'user_entra',
      },
    ]);

    await testDB.insert(messages).values([
      {
        agentId: 'agt_shared',
        content: 'SECRET_WEB_CHAT_CONTENT',
        id: 'msg_web_1',
        role: 'assistant',
        topicId: 'tpc_web',
        usage: { cost: 2, totalInputTokens: 2000, totalOutputTokens: 1000 },
        userId: 'user_entra',
      },
      {
        agentId: 'agt_shared',
        content: 'SECRET_LARK_CONTENT',
        id: 'msg_lark_1',
        role: 'assistant',
        topicId: 'tpc_lark',
        usage: { cost: 1, totalInputTokens: 1000, totalOutputTokens: 500 },
        userId: 'user_entra',
      },
      {
        agentId: 'agt_shared',
        content: 'SECRET_FEISHU_CONTENT',
        id: 'msg_feishu_1',
        role: 'assistant',
        topicId: 'tpc_feishu',
        usage: { cost: 0.5, totalInputTokens: 500, totalOutputTokens: 250 },
        userId: 'user_entra',
      },
    ]);

    // Capture EVERY real SQL statement executed against PGlite during dashboard()
    const client = (testDB as any).$client;
    const executedSql: string[] = [];
    const origQuery = client.query.bind(client);
    const querySpy = vi.spyOn(client, 'query').mockImplementation((...args: any[]) => {
      const sqlText = typeof args[0] === 'string' ? args[0] : args[0]?.text;
      if (typeof sqlText === 'string') executedSql.push(sqlText);
      return origQuery(...args);
    });

    const entraCaller = orgAdminRouter.createCaller({
      serverDB: testDB,
      userId: 'user_entra',
    } as any);
    const dashboardRes = await entraCaller.dashboard();
    querySpy.mockRestore();

    expect(dashboardRes.success).toBe(true);
    expect(executedSql.length).toBeGreaterThanOrEqual(7);

    // Real SQL privacy assertion on every executed PostgreSQL statement
    const allExecutedSql = executedSql.join('\n');
    expect(allExecutedSql).not.toMatch(
      /\b(?:content|system_role|editor_data|credentials|history_summary|reasoning)\b/i,
    );
    expect(allExecutedSql).not.toMatch(/"topics"\."title"/i);
    expect(allExecutedSql).not.toMatch(/select\s+\*/i);

    const serialized = JSON.stringify(dashboardRes.data);
    expect(serialized).not.toContain('SECRET_');
    expect(serialized).not.toContain('PRIVATE_');

    // Exact (platform, applicationId) bot usage separation — no web chat bleed, no lark/feishu merge
    const larkBot = dashboardRes.data.bots.find((b) => b.platform === 'lark');
    const feishuBot = dashboardRes.data.bots.find((b) => b.platform === 'feishu');
    expect(larkBot?.usage).toEqual({
      costUsd: 1,
      inputTokens: 1000,
      messageCount: 1,
      outputTokens: 500,
      topicCount: 1,
    });
    expect(feishuBot?.usage).toEqual({
      costUsd: 0.5,
      inputTokens: 500,
      messageCount: 1,
      outputTokens: 250,
      topicCount: 1,
    });

    // Owner total includes web + lark + feishu without double counting
    const entraUser = dashboardRes.data.users.find((u) => u.userId === 'user_entra');
    expect(entraUser).toMatchObject({
      immutableAdmin: true,
      isAdmin: true,
      nativeAdmin: false,
      usage: {
        costUsd: 3.5,
        inputTokens: 3500,
        messageCount: 3,
        outputTokens: 1750,
        topicCount: 3,
      },
    });

    // Native Better Auth admin preservation
    const nativeAdminUser = dashboardRes.data.users.find((u) => u.userId === 'user_native_admin');
    expect(nativeAdminUser).toMatchObject({
      immutableAdmin: false,
      isAdmin: true,
      nativeAdmin: true,
      role: 'admin',
    });

    await expect(
      entraCaller.setUserRole({ role: 'user', userId: 'user_native_admin' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    await entraCaller.setUserRole({ role: 'admin', userId: 'user_native_admin' });
    const [nativeRowAfter] = await testDB
      .select({ role: users.role })
      .from(users)
      .where(eq(users.id, 'user_native_admin'));
    expect(nativeRowAfter.role).toBe('admin');

    // Squatter on allowlisted email CAN be banned (no email-only ban exemption!)
    const banSquatter = await entraCaller.setUserBanned({
      banned: true,
      reason: 'Unverified squatter',
      userId: 'user_squatter',
    });
    expect(banSquatter).toEqual({ message: 'User banned', success: true });
    expect(mockDeleteUserSessions).toHaveBeenCalledWith('user_squatter');
    expect(mockSecondarySet).toHaveBeenCalledWith(
      'ban-epoch:user_squatter',
      expect.any(String),
      300,
    );

    // Unbanning also evicts sessions & rotates ban-epoch so prior cached sessions never resurrect
    mockDeleteUserSessions.mockClear();
    mockSecondarySet.mockClear();
    await testDB.insert(session).values({
      expiresAt: new Date(Date.now() + 3600_000),
      id: 'sess_stale',
      token: 'tok_stale',
      updatedAt: new Date(),
      userId: 'user_squatter',
    });
    await entraCaller.setUserBanned({ banned: false, userId: 'user_squatter' });
    const remainingSessions = await testDB
      .select({ id: session.id })
      .from(session)
      .where(eq(session.userId, 'user_squatter'));
    expect(remainingSessions).toHaveLength(0);
    expect(mockDeleteSessions).toHaveBeenCalledWith(['tok_stale']);
    expect(mockDeleteUserSessions).toHaveBeenCalledWith('user_squatter');
    expect(mockSecondarySet).toHaveBeenCalledWith(
      'ban-epoch:user_squatter',
      expect.any(String),
      300,
    );
  });

  it('prevents concurrent setBotEnabled rollback from clobbering a newer write via CAS updatedAt', async () => {
    await testDB.insert(users).values({
      email: 'kai@pranalab.ai',
      emailVerified: true,
      id: 'user_admin',
      role: 'org_admin',
    });
    await testDB.insert(agents).values({
      id: 'agt_1',
      title: 'Bot Agent',
      userId: 'user_admin',
    });
    const [bot] = await testDB
      .insert(agentBotProviders)
      .values({
        agentId: 'agt_1',
        applicationId: 'cli_race',
        enabled: false,
        platform: 'lark',
        userId: 'user_admin',
      })
      .returning();

    // Simulate a concurrent write superseding request 1 before request 1's startClient fails
    mockStartClient.mockImplementationOnce(async () => {
      await testDB
        .update(agentBotProviders)
        .set({ enabled: true, updatedAt: new Date(Date.now() + 10_000) })
        .where(eq(agentBotProviders.id, bot.id));
      throw new Error('stale request 1 timeout');
    });

    const caller = orgAdminRouter.createCaller({
      serverDB: testDB,
      userId: 'user_admin',
    } as any);

    await expect(
      caller.setBotEnabled({ botProviderId: bot.id, enabled: true }),
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

    // Request 2's enabled=true MUST survive (CAS rollback matched 0 rows)
    const [rowAfter] = await testDB
      .select({ enabled: agentBotProviders.enabled })
      .from(agentBotProviders)
      .where(eq(agentBotProviders.id, bot.id));
    expect(rowAfter.enabled).toBe(true);
    // invalidateBot ran once before startClient, NOT again on skipped rollback
    expect(mockInvalidateBot).toHaveBeenCalledTimes(1);
  });
});
