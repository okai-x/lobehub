// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { generateTrustedClientToken } from '@/libs/trusted-client';

import { agentRouter } from './agent';

const { mockMarketSDK, mockCreateAgentVersionHeader } = vi.hoisted(() => {
  const mockCreateAgentVersionHeader = vi.fn();
  const mockMarketSDK = {
    agents: {
      createAgent: vi.fn(),
      createAgentVersion: vi.fn(async () => {
        mockCreateAgentVersionHeader(mockMarketSDK.headers['x-lobe-owner-account-id']);
        return { success: true };
      }),
      getAgentDetail: vi.fn(),
    },
    headers: {} as Record<string, string>,
  };

  return { mockCreateAgentVersionHeader, mockMarketSDK };
});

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

describe('agentRouter.publishOrCreate', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(generateTrustedClientToken).mockReturnValue('trust-token');
    mockMarketSDK.headers = {};
    mockMarketSDK.agents.getAgentDetail.mockResolvedValue({
      identifier: 'existing-agent',
      name: 'Existing Agent',
      ownerId: 123,
    });
    fetchSpy = vi.spyOn(globalThis, 'fetch' as never);
    fetchSpy.mockResolvedValue(
      new Response(JSON.stringify({ accountId: 999, sub: 'user-1' }), {
        status: 200,
      }),
    );
  });

  it('uses the acting organization account for ownership checks and version uploads', async () => {
    const caller = agentRouter.createCaller({ serverDB: {}, userId: 'user-1' } as any);

    const result = await caller.publishOrCreate({
      actAs: 123,
      identifier: 'existing-agent',
      name: 'Existing Agent',
    });

    expect(result).toEqual({
      identifier: 'existing-agent',
      isNewAgent: false,
      success: true,
    });
    expect(mockMarketSDK.agents.createAgent).not.toHaveBeenCalled();
    expect(mockMarketSDK.agents.createAgentVersion).toHaveBeenCalledWith({
      identifier: 'existing-agent',
      name: 'Existing Agent',
    });
    expect(mockCreateAgentVersionHeader).toHaveBeenCalledWith('123');
    expect(mockMarketSDK.headers['x-lobe-owner-account-id']).toBeUndefined();
  });
});

describe('agentRouter.getOnboardingFull Market credentials', () => {
  const onboarding = { productivity: [{ identifier: 'agent-a' }] };
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  const requestHeaders = (call: number) =>
    (fetchSpy.mock.calls[call] as [URL, RequestInit])[1].headers as Record<string, string>;

  beforeEach(() => {
    vi.clearAllMocks();
    // Self-hosted: no Market trusted client configured.
    vi.mocked(generateTrustedClientToken).mockReturnValue(undefined);
    fetchSpy = vi.spyOn(globalThis, 'fetch' as never);
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify(onboarding)));
  });

  it('sends the browser mp_token cookie as bearer when the database has no Market token', async () => {
    const caller = agentRouter.createCaller({
      cookieMarketAccessToken: 'cookie-token',
      marketAccessToken: 'cookie-token',
      marketAccessTokenSource: 'cookie',
      serverDB: {},
      userId: 'user-1',
    } as any);

    const result = await caller.getOnboardingFull({ locale: 'zh-CN' });

    expect(result).toEqual(onboarding);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(requestHeaders(0).Authorization).toBe('Bearer cookie-token');
  });

  it('retries with the cookie token when Market rejects the database token with 401', async () => {
    fetchSpy.mockImplementationOnce(
      async () => new Response('Missing bearer token', { status: 401, statusText: 'Unauthorized' }),
    );
    const resHeaders = new Headers();
    const caller = agentRouter.createCaller({
      cookieMarketAccessToken: 'cookie-token',
      marketAccessToken: 'revoked-db-token',
      marketAccessTokenSource: 'db',
      resHeaders,
      serverDB: {},
      userId: 'user-1',
    } as any);

    const result = await caller.getOnboardingFull({ locale: 'zh-CN' });

    expect(result).toEqual(onboarding);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(requestHeaders(0).Authorization).toBe('Bearer revoked-db-token');
    expect(requestHeaders(1).Authorization).toBe('Bearer cookie-token');
    expect(resHeaders.getSetCookie()).toHaveLength(0);
  });

  it('keeps the trusted-client token and sends no bearer when a trusted client is configured', async () => {
    vi.mocked(generateTrustedClientToken).mockReturnValue('trust-token');
    const caller = agentRouter.createCaller({
      cookieMarketAccessToken: 'cookie-token',
      marketAccessToken: 'db-token',
      marketAccessTokenSource: 'db',
      serverDB: {},
      userId: 'user-1',
    } as any);

    await caller.getOnboardingFull({ locale: 'zh-CN' });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(requestHeaders(0)['x-lobe-trust-token']).toBe('trust-token');
    expect(requestHeaders(0).Authorization).toBeUndefined();
  });
});

describe('agentRouter Market path segments', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(generateTrustedClientToken).mockReturnValue('trust-token');
    fetchSpy = vi.spyOn(globalThis, 'fetch' as never);
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ source: null })));
  });

  it('keeps a `../` identifier inside its own path segment', async () => {
    const caller = agentRouter.createCaller({ serverDB: {}, userId: 'user-1' } as any);

    await caller.getAgentForkSource({ identifier: '../../admin/users#' });

    const [url] = fetchSpy.mock.calls[0] as [string];
    expect(new URL(url).pathname).toBe('/api/v1/agents/..%2F..%2Fadmin%2Fusers%23/fork-source');
  });

  it('rejects a bare dot-segment identifier without calling Market', async () => {
    const caller = agentRouter.createCaller({ serverDB: {}, userId: 'user-1' } as any);

    await expect(caller.getAgentForks({ identifier: '..' })).rejects.toThrow(
      'Invalid Market identifier',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
