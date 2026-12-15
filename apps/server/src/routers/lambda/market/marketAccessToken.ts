import { MarketAPIError } from '@lobehub/market-sdk';
import { serialize } from 'cookie';
import debug from 'debug';

import { type MarketUserContext } from '@/libs/trpc/lambda/middleware';
import { generateTrustedClientToken } from '@/libs/trusted-client';
import { getMarketPublicBaseUrl } from '@/server/services/market/baseUrl';

const log = debug('lambda-router:market:access-token');

/**
 * Market credentials resolved by the `marketUserInfo` middleware: the refreshed
 * database OAuth token wins, the browser `mp_token` cookie is the fallback.
 */
export interface MarketRequestContext extends MarketUserContext {
  resHeaders?: Headers;
}

const isMarketUnauthorized = (error: unknown): boolean =>
  error instanceof MarketAPIError && error.status === 401;

export const clearExpiredMarketCookies = (resHeaders?: Headers): void => {
  resHeaders?.append('Set-Cookie', serialize('mp_token_status', '', { maxAge: -1, path: '/' }));
  resHeaders?.append(
    'Set-Cookie',
    serialize('mp_token', '', { httpOnly: true, maxAge: -1, path: '/' }),
  );
};

/**
 * Run a Market call with the resolved access token and recover from a Market 401:
 * - database token rejected → retry once with a different browser cookie token,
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

/**
 * Call a Market REST endpoint as the current user. A trusted-client token wins
 * when configured; otherwise the resolved access token is sent as a bearer with
 * the 401 fallback of {@link withMarketAccessTokenFallback}.
 * Throws `MarketAPIError` (message `<failureMessage>: <statusText>`) on non-2xx.
 */
export const fetchMarketJson = <T>(
  ctx: MarketRequestContext,
  url: string | URL,
  failureMessage: string,
  init: MarketRequestInit = {},
): Promise<T> => {
  const trustedClientToken = ctx.marketUserInfo && generateTrustedClientToken(ctx.marketUserInfo);
  if (trustedClientToken) {
    return requestMarketJson(url, failureMessage, init, {
      'x-lobe-trust-token': trustedClientToken,
    });
  }

  return withMarketAccessTokenFallback(ctx, (accessToken) =>
    requestMarketJson(
      url,
      failureMessage,
      init,
      accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
    ),
  );
};

export interface MarketAccount {
  accountId: number;
  sub: string;
}

/**
 * The current user's Market account (its `accountId` differs from the LobeHub userId),
 * or `null` when no credential is available or Market rejects them.
 */
export const fetchMarketAccount = async (
  ctx: MarketRequestContext,
): Promise<MarketAccount | null> => {
  if (!ctx.marketUserInfo && !ctx.marketAccessToken) return null;

  try {
    // Public origin: the OIDC userinfo endpoint belongs to sign-in.
    return await fetchMarketJson<MarketAccount>(
      ctx,
      `${getMarketPublicBaseUrl()}/lobehub-oidc/userinfo`,
      'Failed to fetch Market user info',
    );
  } catch (error) {
    log('Error fetching Market user info: %O', error);
    return null;
  }
};
