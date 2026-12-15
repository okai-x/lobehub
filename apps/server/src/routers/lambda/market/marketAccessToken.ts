import { MarketAPIError } from '@lobehub/market-sdk';
import { TRPCError } from '@trpc/server';
import { serialize } from 'cookie';
import debug from 'debug';

import { type MarketUserContext } from '@/libs/trpc/lambda/middleware';
import { generateTrustedClientToken } from '@/libs/trusted-client';
import { getMarketPublicBaseUrl } from '@/server/services/market/baseUrl';

const log = debug('lambda-router:market:access-token');

/**
 * Market credentials resolved by the `marketUserInfo` middleware.
 *
 * Two kinds of bearer reach here and they are not interchangeable:
 * - `marketAccessTokenSource: 'db'` — the user's Market OAuth token from `user_settings.market`;
 * - `marketAccessTokenSource: 'cookie'` / `cookieMarketAccessToken` — the browser `mp_token`,
 *   an anonymous M2M (client_credentials) token from `market.registerM2MToken`. It carries no
 *   user identity and is only good for catalog reads.
 */
export interface MarketRequestContext extends MarketUserContext {
  resHeaders?: Headers;
}

const isMarketUnauthorized = (error: unknown): boolean =>
  error instanceof MarketAPIError && error.status === 401;

const clearExpiredMarketCookies = (resHeaders?: Headers): void => {
  resHeaders?.append('Set-Cookie', serialize('mp_token_status', '', { maxAge: -1, path: '/' }));
  resHeaders?.append(
    'Set-Cookie',
    serialize('mp_token', '', { httpOnly: true, maxAge: -1, path: '/' }),
  );
};

/**
 * Catalog reads only. Run a Market call with the resolved access token and recover from a 401:
 * - database token rejected → retry once with a different browser M2M cookie token,
 *   then anonymously (clearing the cookies only when the cookie token was rejected too);
 * - cookie token rejected → clear the stale cookies and retry anonymously.
 */
export const withMarketAccessTokenFallback = async <T>(
  ctx: MarketRequestContext,
  operation: (accessToken: string | undefined) => Promise<T>,
): Promise<T> => {
  try {
    return await operation(ctx.marketAccessToken);
  } catch (error) {
    if (!isMarketUnauthorized(error) || !ctx.marketAccessToken) throw error;

    if (ctx.marketAccessTokenSource === 'db') {
      if (ctx.cookieMarketAccessToken && ctx.cookieMarketAccessToken !== ctx.marketAccessToken) {
        log('Market rejected database OAuth token (401); retrying with browser mp_token cookie');
        try {
          return await operation(ctx.cookieMarketAccessToken);
        } catch (cookieError) {
          if (!isMarketUnauthorized(cookieError)) throw cookieError;

          log(
            'Browser mp_token cookie also rejected (401); clearing cookies, retrying anonymously',
          );
          clearExpiredMarketCookies(ctx.resHeaders);
          return operation(undefined);
        }
      }

      log('Market rejected database OAuth token (401); retrying anonymously');
      return operation(undefined);
    }

    if (ctx.marketAccessTokenSource === 'cookie') {
      log('Market rejected stale mp_token cookie (401); clearing cookies, retrying anonymously');
      clearExpiredMarketCookies(ctx.resHeaders);
    } else {
      log('Market rejected access token (401); retrying anonymously');
    }

    return operation(undefined);
  }
};

/**
 * One Market URL path segment from user input. `encodeURIComponent` keeps `/`, `?` and `#`
 * inside the segment; `.` and `..` (also as `%2e`) would still be resolved as dot-segments
 * by the URL parser, so they are rejected.
 */
export const marketPathSegment = (value: string): string => {
  if (value === '.' || value === '..') {
    throw new TRPCError({ code: 'BAD_REQUEST', message: `Invalid Market identifier: ${value}` });
  }
  return encodeURIComponent(value);
};

export interface MarketRequestInit {
  body?: unknown;
  headers?: Record<string, string>;
  method?: 'GET' | 'POST';
}

const requestMarketJson = async <T>(
  url: string | URL,
  failureMessage: string,
  init: MarketRequestInit,
  authHeaders: Record<string, string>,
): Promise<T> => {
  const response = await fetch(url, {
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    headers: { 'Content-Type': 'application/json', ...authHeaders, ...init.headers },
    method: init.method ?? 'GET',
  });

  if (!response.ok) {
    const errorText = await response.text();
    log('%s: %s %s - %s', failureMessage, response.status, response.statusText, errorText);
    throw new MarketAPIError(
      response.status,
      `${failureMessage}: ${response.statusText}`,
      errorText,
    );
  }

  return (await response.json()) as T;
};

const trustedClientHeaders = (ctx: MarketRequestContext): Record<string, string> | undefined => {
  const trustedClientToken = ctx.marketUserInfo && generateTrustedClientToken(ctx.marketUserInfo);
  return trustedClientToken ? { 'x-lobe-trust-token': trustedClientToken } : undefined;
};

const bearerHeaders = (accessToken: string | undefined): Record<string, string> =>
  accessToken ? { Authorization: `Bearer ${accessToken}` } : {};

/**
 * Credentials that identify the user: the trusted-client token when configured, else the
 * user's database Market OAuth token. Never the anonymous M2M `mp_token` cookie.
 */
const userAuthHeaders = (ctx: MarketRequestContext): Record<string, string> | undefined =>
  trustedClientHeaders(ctx) ??
  (ctx.marketAccessTokenSource === 'db' ? bearerHeaders(ctx.marketAccessToken) : undefined);

/**
 * GET a Market catalog endpoint that accepts anonymous M2M credentials. The trusted-client
 * token wins when configured; otherwise the DB user token, then the browser M2M cookie, with
 * the 401 recovery of {@link withMarketAccessTokenFallback}.
 * Throws `MarketAPIError` (message `<failureMessage>: <statusText>`) on non-2xx.
 */
export const fetchMarketCatalogJson = <T>(
  ctx: MarketRequestContext,
  url: string | URL,
  failureMessage: string,
): Promise<T> => {
  const trusted = trustedClientHeaders(ctx);
  if (trusted) return requestMarketJson(url, failureMessage, {}, trusted);

  return withMarketAccessTokenFallback(ctx, (accessToken) =>
    requestMarketJson(url, failureMessage, {}, bearerHeaders(accessToken)),
  );
};

/**
 * Call a Market endpoint as the current user (identity lookups and writes): a single request
 * with the trusted-client token or the user's database OAuth token. No M2M cookie, no retry.
 * Throws `MarketAPIError` (message `<failureMessage>: <statusText>`) on non-2xx.
 */
export const fetchMarketUserJson = <T>(
  ctx: MarketRequestContext,
  url: string | URL,
  failureMessage: string,
  init: MarketRequestInit = {},
): Promise<T> => requestMarketJson(url, failureMessage, init, userAuthHeaders(ctx) ?? {});

export interface MarketAccount {
  accountId: number;
  sub: string;
}

/**
 * The current user's Market account (its `accountId` differs from the LobeHub userId),
 * or `null` when no user credential is available or Market rejects it.
 */
export const fetchMarketAccount = async (
  ctx: MarketRequestContext,
): Promise<MarketAccount | null> => {
  const authHeaders = userAuthHeaders(ctx);
  if (!authHeaders?.['x-lobe-trust-token'] && !authHeaders?.Authorization) {
    log('No user Market credential; skipping Market user info lookup');
    return null;
  }

  try {
    // Public origin: the OIDC userinfo endpoint belongs to sign-in.
    return await requestMarketJson<MarketAccount>(
      `${getMarketPublicBaseUrl()}/lobehub-oidc/userinfo`,
      'Failed to fetch Market user info',
      {},
      authHeaders,
    );
  } catch (error) {
    log('Error fetching Market user info: %O', error);
    return null;
  }
};
