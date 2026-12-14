import { RedisKeys } from '@/server/modules/Redis';

import { getRedisServiceClient } from './client';

const getClient = () => getRedisServiceClient('integrations');

/** Longer than one Market token exchange; a crashed refresher frees the claim on its own. */
const REFRESH_CLAIM_TTL_SECONDS = 30;

export const marketToken = {
  /**
   * Claim the right to refresh one user's Market access token across server processes.
   * `true` when this caller holds the claim, `false` when another refresher does,
   * `null` without Redis (the caller coordinates within its own process instead).
   */
  async claimRefresh(userId: string): Promise<boolean | null> {
    const redis = await getClient();
    if (!redis) return null;

    const reply = await redis.set(RedisKeys.integrations.marketTokenRefresh(userId), '1', {
      ex: REFRESH_CLAIM_TTL_SECONDS,
      nx: true,
    });
    return reply === 'OK';
  },

  /** Give up the refresh claim once the new tokens are stored (or the refresh failed). */
  async releaseRefresh(userId: string): Promise<void> {
    const redis = await getClient();
    if (!redis) return;

    await redis.del(RedisKeys.integrations.marketTokenRefresh(userId));
  },
};
