// @vitest-environment node
import { MarketAPIError } from '@lobehub/market-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { generateTrustedClientToken } from '@/libs/trusted-client';

import {
  fetchMarketAccount,
  fetchMarketCatalogJson,
  fetchMarketUserJson,
  type MarketRequestContext,
} from './marketAccessToken';

vi.mock('@/libs/trusted-client', () => ({
  generateTrustedClientToken: vi.fn(),
}));

const userInfo = { email: 'actor@example.com', name: 'Actor', userId: 'user-1' };
const url = 'https://market.example/api/v1/agents/onboarding-full';
const unauthorized = () =>
  new Response('invalid_token', { status: 401, statusText: 'Unauthorized' });

let fetchSpy: ReturnType<typeof vi.spyOn>;

const sentAuthorization = () =>
  fetchSpy.mock.calls.map(
    (call) => ((call as [string, RequestInit])[1].headers as Record<string, string>).Authorization,
  );

beforeEach(() => {
  vi.clearAllMocks();
  // Self-hosted: no trusted client configured.
  vi.mocked(generateTrustedClientToken).mockReturnValue(undefined);
  fetchSpy = vi.spyOn(globalThis, 'fetch' as never);
  fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ ok: true })));
});

describe('fetchMarketCatalogJson', () => {
  it('tries the database user token, then the M2M cookie, keeping a healthy cookie', async () => {
    fetchSpy.mockImplementationOnce(async () => unauthorized());
    const resHeaders = new Headers();
    const ctx: MarketRequestContext = {
      cookieMarketAccessToken: 'm2m-cookie',
      marketAccessToken: 'db-token',
      marketAccessTokenSource: 'db',
      marketUserInfo: userInfo,
      resHeaders,
    };

    await expect(fetchMarketCatalogJson(ctx, url, 'Failed')).resolves.toEqual({ ok: true });

    expect(sentAuthorization()).toEqual(['Bearer db-token', 'Bearer m2m-cookie']);
    expect(resHeaders.getSetCookie()).toHaveLength(0);
  });

  it('evicts the cookies and retries anonymously only when the cookie itself is rejected', async () => {
    fetchSpy.mockImplementationOnce(async () => unauthorized());
    const resHeaders = new Headers();
    const ctx: MarketRequestContext = {
      cookieMarketAccessToken: 'expired-cookie',
      marketAccessToken: 'expired-cookie',
      marketAccessTokenSource: 'cookie',
      resHeaders,
    };

    await fetchMarketCatalogJson(ctx, url, 'Failed');

    expect(sentAuthorization()).toEqual(['Bearer expired-cookie', undefined]);
    expect(resHeaders.getSetCookie()).toEqual([
      expect.stringContaining('mp_token_status='),
      expect.stringContaining('mp_token='),
    ]);
  });

  it('evicts the cookies after both database and cookie tokens are rejected', async () => {
    fetchSpy
      .mockImplementationOnce(async () => unauthorized())
      .mockImplementationOnce(async () => unauthorized());
    const resHeaders = new Headers();
    const ctx: MarketRequestContext = {
      cookieMarketAccessToken: 'expired-cookie',
      marketAccessToken: 'db-token',
      marketAccessTokenSource: 'db',
      resHeaders,
    };

    await fetchMarketCatalogJson(ctx, url, 'Failed');

    expect(sentAuthorization()).toEqual(['Bearer db-token', 'Bearer expired-cookie', undefined]);
    expect(resHeaders.getSetCookie()).toHaveLength(2);
  });

  it('sends only the trusted-client token when one is configured', async () => {
    vi.mocked(generateTrustedClientToken).mockReturnValue('trust-token');

    await fetchMarketCatalogJson(
      { marketAccessToken: 'db-token', marketAccessTokenSource: 'db', marketUserInfo: userInfo },
      url,
      'Failed',
    );

    const headers = (fetchSpy.mock.calls[0] as [string, RequestInit])[1].headers;
    expect(headers).toMatchObject({ 'x-lobe-trust-token': 'trust-token' });
    expect(sentAuthorization()).toEqual([undefined]);
  });
});

describe('fetchMarketUserJson', () => {
  it('never sends the anonymous M2M cookie as a user credential', async () => {
    await fetchMarketUserJson(
      {
        cookieMarketAccessToken: 'm2m-cookie',
        marketAccessToken: 'm2m-cookie',
        marketAccessTokenSource: 'cookie',
        marketUserInfo: userInfo,
      },
      url,
      'Failed to fork agent',
      { body: { identifier: 'a' }, method: 'POST' },
    );

    expect(sentAuthorization()).toEqual([undefined]);
  });

  it('sends one request with the database token and does not retry or evict on 401', async () => {
    fetchSpy.mockImplementation(async () => unauthorized());
    const resHeaders = new Headers();

    const error = await fetchMarketUserJson(
      {
        cookieMarketAccessToken: 'm2m-cookie',
        marketAccessToken: 'db-token',
        marketAccessTokenSource: 'db',
        resHeaders,
      },
      url,
      'Failed to fork agent',
      { method: 'POST' },
    ).catch((e) => e);

    expect(error).toBeInstanceOf(MarketAPIError);
    expect(error.status).toBe(401);
    expect(error.message).toBe('Failed to fork agent: Unauthorized');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sentAuthorization()).toEqual(['Bearer db-token']);
    expect(resHeaders.getSetCookie()).toHaveLength(0);
  });
});

describe('fetchMarketAccount', () => {
  it('returns null without a request when there is neither a trusted client nor a user token', async () => {
    const account = await fetchMarketAccount({
      cookieMarketAccessToken: 'm2m-cookie',
      marketAccessToken: 'm2m-cookie',
      marketAccessTokenSource: 'cookie',
      marketUserInfo: userInfo,
    });

    expect(account).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('looks up the account with the database user token', async () => {
    fetchSpy.mockImplementation(
      async () => new Response(JSON.stringify({ accountId: 42, sub: 'user-1' })),
    );

    const account = await fetchMarketAccount({
      marketAccessToken: 'db-token',
      marketAccessTokenSource: 'db',
      marketUserInfo: userInfo,
    });

    expect(account).toEqual({ accountId: 42, sub: 'user-1' });
    expect(sentAuthorization()).toEqual(['Bearer db-token']);
  });

  it('returns null on a rejected token without retrying', async () => {
    fetchSpy.mockImplementation(async () => unauthorized());

    const account = await fetchMarketAccount({
      cookieMarketAccessToken: 'm2m-cookie',
      marketAccessToken: 'db-token',
      marketAccessTokenSource: 'db',
    });

    expect(account).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
