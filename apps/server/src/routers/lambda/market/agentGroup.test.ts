// @vitest-environment node
import { MarketAPIError } from '@lobehub/market-sdk';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { generateTrustedClientToken } from '@/libs/trusted-client';
import { readMarketAccessToken } from '@/server/services/market/userToken';

import { agentGroupRouter } from './agentGroup';

const { mockMarketSDK } = vi.hoisted(() => ({
  mockMarketSDK: {
    agentGroups: {
      deprecate: vi.fn(),
      getAgentGroupDetail: vi.fn(),
    },
    headers: {} as Record<string, string>,
  },
}));

vi.mock('@/business/server/trpc-middlewares/rbacPermission', () => ({
  withScopedPermission: vi.fn(function () {
    return (opts: any) => opts.next({ ctx: opts.ctx });
  }),
}));

vi.mock('@/database/models/user', () => ({
  UserModel: vi.fn(function () {
    return {
      getUserState: vi.fn(async () => ({ settings: {} })),
    };
  }),
}));

vi.mock('@/libs/trpc/lambda/middleware', () => ({
  marketSDK: vi.fn(function (opts: any) {
    return opts.next({
      ctx: {
        ...opts.ctx,
        marketSDK: mockMarketSDK,
      },
    });
  }),
  marketUserInfo: vi.fn(function (opts: any) {
    return opts.next({
      ctx: {
        ...opts.ctx,
        marketUserInfo: { email: 'actor@example.com', name: 'Actor', userId: 'user-1' },
      },
    });
  }),
  serverDatabase: vi.fn(function (opts: any) {
    return opts.next({ ctx: opts.ctx });
  }),
}));

vi.mock('@/libs/trusted-client', () => ({
  generateTrustedClientToken: vi.fn(function () {
    return 'trust-token';
  }),
}));

vi.mock('@/server/services/market/userToken', () => ({
  readMarketAccessToken: vi.fn(async () => undefined),
}));

describe('agentGroupRouter.forkAgentGroup', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(generateTrustedClientToken).mockReturnValue('trust-token');
    mockMarketSDK.headers = {};
    fetchSpy = vi.spyOn(globalThis, 'fetch' as never);
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({
          group: { identifier: 'forked-group' },
          groupVersion: { versionNumber: 1 },
          memberAgents: [],
        }),
        { status: 200 },
      ),
    );
  });

  it('attributes workspace forks to the acting organization account', async () => {
    const caller = agentGroupRouter.createCaller({ serverDB: {}, userId: 'user-1' } as any);

    await caller.forkAgentGroup({
      actAs: 321,
      identifier: 'forked-group',
      name: 'Forked Group',
      sourceIdentifier: 'source-group',
      status: 'published',
      visibility: 'public',
    } as unknown as Parameters<typeof caller.forkAgentGroup>[0]);

    const [, requestInit] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect((requestInit.headers as Record<string, string>)['x-lobe-owner-account-id']).toBe('321');
  });
});

describe('agentGroupRouter.checkOwnership', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(generateTrustedClientToken).mockReturnValue('trust-token');
    mockMarketSDK.agentGroups.getAgentGroupDetail.mockResolvedValue({
      group: {
        avatar: '👥',
        identifier: 'workspace-group',
        name: 'Workspace Group',
        ownerId: 321,
      },
    });
    fetchSpy = vi.spyOn(globalThis, 'fetch' as never);
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ accountId: 999, sub: 'user-1' }), {
        status: 200,
      }),
    );
  });

  it('uses the acting organization account when checking workspace-owned groups', async () => {
    const caller = agentGroupRouter.createCaller({ serverDB: {}, userId: 'user-1' } as any);

    const result = await caller.checkOwnership({
      actAs: 321,
      identifier: 'workspace-group',
    } as unknown as Parameters<typeof caller.checkOwnership>[0]);

    expect(result).toMatchObject({
      exists: true,
      isOwner: true,
      originalGroup: null,
    });
  });
});

describe('agentGroupRouter.deprecateAgentGroup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMarketSDK.agentGroups.deprecate.mockResolvedValue({ success: true });
  });

  it('deprecates the requested group and returns the Market result', async () => {
    const caller = agentGroupRouter.createCaller({ serverDB: {}, userId: 'user-1' } as any);

    const result = await caller.deprecateAgentGroup({ identifier: 'group-1' });

    expect(mockMarketSDK.agentGroups.deprecate).toHaveBeenCalledWith('group-1');
    expect(result).toEqual({ success: true });
  });

  it('maps a Market 404 to NOT_FOUND', async () => {
    mockMarketSDK.agentGroups.deprecate.mockRejectedValue(new MarketAPIError(404, 'Not Found'));
    const caller = agentGroupRouter.createCaller({ serverDB: {}, userId: 'user-1' } as any);

    const error = await caller.deprecateAgentGroup({ identifier: 'missing' }).catch((e) => e);

    expect(error).toBeInstanceOf(TRPCError);
    expect(error.code).toBe('NOT_FOUND');
  });
});

describe('agentGroupRouter.getAgentGroupForkSource Market credentials', () => {
  const forkSource = { source: null };
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  const requestHeaders = (call: number) =>
    (fetchSpy.mock.calls[call] as [string, RequestInit])[1].headers as Record<string, string>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(generateTrustedClientToken).mockReturnValue(undefined);
    fetchSpy = vi.spyOn(globalThis, 'fetch' as never);
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify(forkSource)));
  });

  it('sends the browser mp_token cookie as bearer when the database has no Market token', async () => {
    vi.mocked(readMarketAccessToken).mockResolvedValue(undefined);
    const caller = agentGroupRouter.createCaller({
      cookieMarketAccessToken: 'cookie-token',
      marketAccessToken: 'cookie-token',
      marketAccessTokenSource: 'cookie',
      serverDB: {},
      userId: 'user-1',
    } as any);

    const result = await caller.getAgentGroupForkSource({ identifier: 'group-1' });

    expect(result).toEqual(forkSource);
    expect(requestHeaders(0).Authorization).toBe('Bearer cookie-token');
  });

  it('retries with the cookie token when Market rejects the database token with 401', async () => {
    vi.mocked(readMarketAccessToken).mockResolvedValue('revoked-db-token');
    fetchSpy.mockImplementationOnce(
      async () => new Response('invalid_token', { status: 401, statusText: 'Unauthorized' }),
    );
    const caller = agentGroupRouter.createCaller({
      cookieMarketAccessToken: 'cookie-token',
      marketAccessToken: 'revoked-db-token',
      marketAccessTokenSource: 'db',
      resHeaders: new Headers(),
      serverDB: {},
      userId: 'user-1',
    } as any);

    const result = await caller.getAgentGroupForkSource({ identifier: 'group-1' });

    expect(result).toEqual(forkSource);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(requestHeaders(1).Authorization).toBe('Bearer cookie-token');
  });

  it('keeps the trusted-client token and sends no bearer when a trusted client is configured', async () => {
    vi.mocked(generateTrustedClientToken).mockReturnValue('trust-token');
    const caller = agentGroupRouter.createCaller({
      marketAccessToken: 'db-token',
      marketAccessTokenSource: 'db',
      serverDB: {},
      userId: 'user-1',
    } as any);

    await caller.getAgentGroupForkSource({ identifier: 'group-1' });

    expect(requestHeaders(0)['x-lobe-trust-token']).toBe('trust-token');
    expect(requestHeaders(0).Authorization).toBeUndefined();
  });
});
