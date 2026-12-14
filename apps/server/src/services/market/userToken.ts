import type { MarketAuthTokens } from '@lobechat/types';
import debug from 'debug';

import { UserModel } from '@/database/models/user';
import type { LobeChatDatabase } from '@/database/type';
import { redisService } from '@/server/services/redis';

import { MarketService } from './index';

const log = debug('lobe-server:market-user-token');

/** Refresh this long before expiry so a token does not lapse mid-request. */
const EXPIRY_SKEW_MS = 60_000;
/** Market's default access-token lifetime when the exchange omits `expiresIn`. */
const DEFAULT_EXPIRES_IN_SECONDS = 3600;
/** How long a request waits for another process's refresh before giving up. */
const PEER_REFRESH_WAIT_MS = 3000;
const PEER_REFRESH_POLL_MS = 200;

const readStoredTokens = async (
  db: LobeChatDatabase,
  userId: string,
): Promise<MarketAuthTokens | undefined> => {
  const settings = await new UserModel(db, userId).getUserSettings();
  // `user_settings.market` is an untyped jsonb column written only in this shape
  // (by MarketAuthProvider and by the refresh below).
  return (settings?.market ?? undefined) as MarketAuthTokens | undefined;
};

/** Tokens stored before `expiresAt` was recorded count as valid, as they always did. */
const usableAccessToken = (tokens: MarketAuthTokens | undefined): string | undefined => {
  if (!tokens?.accessToken) return undefined;
  if (tokens.expiresAt !== undefined && tokens.expiresAt <= Date.now() + EXPIRY_SKEW_MS) {
    return undefined;
  }
  return tokens.accessToken;
};

/**
 * Exchange the stored refresh token and write the rotated pair back in the shape
 * MarketAuthProvider reads, so a browser holding the old refresh token adopts it.
 * Re-reads first: the refresh that held the claim before us may already have rotated.
 */
const refreshStoredTokens = async (
  db: LobeChatDatabase,
  userId: string,
): Promise<string | undefined> => {
  const tokens = await readStoredTokens(db, userId);
  const current = usableAccessToken(tokens);
  if (current) return current;

  const { clientId, refreshToken } = tokens ?? {};
  if (!clientId || !refreshToken) return undefined;

  const response = await new MarketService().refreshToken({ clientId, refreshToken });
  const expiresAt = Date.now() + (response.expiresIn ?? DEFAULT_EXPIRES_IN_SECONDS) * 1000;

  await new UserModel(db, userId).updateSetting({
    market: {
      accessToken: response.accessToken,
      clientId,
      expiresAt,
      refreshToken: response.refreshToken ?? refreshToken,
    } satisfies MarketAuthTokens,
  });
  log('Refreshed Market access token for user %s', userId);
  return response.accessToken;
};

const waitForPeerRefresh = async (
  db: LobeChatDatabase,
  userId: string,
): Promise<string | undefined> => {
  const deadline = Date.now() + PEER_REFRESH_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, PEER_REFRESH_POLL_MS));
    const token = usableAccessToken(await readStoredTokens(db, userId));
    if (token) return token;
  }
  return undefined;
};

/** Refresh once across server processes: Market refresh tokens are single-use. */
const refreshAcrossProcesses = async (
  db: LobeChatDatabase,
  userId: string,
): Promise<string | undefined> => {
  const claimed = await redisService.marketToken.claimRefresh(userId);
  if (claimed === false) return waitForPeerRefresh(db, userId);

  try {
    return await refreshStoredTokens(db, userId);
  } finally {
    if (claimed) await redisService.marketToken.releaseRefresh(userId);
  }
};

/** One refresh per user per process; concurrent callers share its result. */
const refreshesInFlight = new Map<string, Promise<string | undefined>>();

const refreshOnce = (db: LobeChatDatabase, userId: string): Promise<string | undefined> => {
  const inFlight = refreshesInFlight.get(userId);
  if (inFlight) return inFlight;

  const refresh = refreshAcrossProcesses(db, userId)
    .catch((error: unknown) => {
      // Keep the stored tokens: the browser may still recover the session.
      log('Failed to refresh Market access token for user %s: %O', userId, error);
      return undefined;
    })
    .finally(() => refreshesInFlight.delete(userId));
  refreshesInFlight.set(userId, refresh);
  return refresh;
};

/**
 * The user's usable Market access token. Refreshes it and writes the new tokens back to
 * `user_settings.market` when it expired or is about to; `undefined` when there is no
 * token or it cannot be refreshed, so the caller sends no Bearer and MarketService falls
 * back to the trusted-client token.
 */
export const readMarketAccessToken = async (
  db: LobeChatDatabase,
  userId: string,
): Promise<string | undefined> => {
  const tokens = await readStoredTokens(db, userId);
  const current = usableAccessToken(tokens);
  if (current) return current;
  if (!tokens?.clientId || !tokens.refreshToken) return undefined;

  return refreshOnce(db, userId);
};
