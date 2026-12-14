import type { LobeChatDatabase } from '@lobechat/database';
import { session } from '@lobechat/database/schemas';
import type { BetterAuthOptions } from 'better-auth/minimal';
import { eq } from 'drizzle-orm';

/** 5-minute TTL exceeds the 2-minute `sessionOptions.cookieCache.maxAge`. */
export const BAN_EPOCH_TTL_SECONDS = 5 * 60;

export const buildBanEpochKey = (userId: string) => `ban-epoch:${userId}`;

export const markSessionRevocationEpoch = async (
  secondaryStorage: BetterAuthOptions['secondaryStorage'] | undefined,
  userId: string,
): Promise<void> => {
  if (!secondaryStorage) return;
  await secondaryStorage.set(buildBanEpochKey(userId), String(Date.now()), BAN_EPOCH_TTL_SECONDS);
};

export const createCookieCacheVersionResolver = (deps: {
  db?: Pick<LobeChatDatabase, 'select'>;
  secondaryStorage?: BetterAuthOptions['secondaryStorage'];
}) => {
  return async (sess: { token?: string | null }, usr: { id: string }): Promise<string> => {
    if (deps.secondaryStorage) {
      const epoch = await deps.secondaryStorage.get(buildBanEpochKey(usr.id));
      return typeof epoch === 'string' && epoch ? epoch : '1';
    }

    if (deps.db && sess.token) {
      const [row] = await deps.db
        .select({ id: session.id })
        .from(session)
        .where(eq(session.token, sess.token))
        .limit(1);
      return row ? '1' : 'revoked';
    }

    return '1';
  };
};
