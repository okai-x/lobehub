import { type LobeChatDatabase } from '@lobechat/database';

import { UserModel } from '@/database/models/user';
import { type TrustedClientUserInfo } from '@/libs/trusted-client';
import { readMarketAccessToken } from '@/server/services/market/userToken';

import { trpc } from '../init';

interface ContextWithServerDB {
  marketAccessToken?: string;
  serverDB?: LobeChatDatabase;
  userId?: string | null;
  workspaceId?: string | null;
}

export type MarketAccessTokenSource = 'cookie' | 'db';

export interface MarketUserContext {
  cookieMarketAccessToken?: string;
  marketAccessToken?: string;
  marketAccessTokenSource?: MarketAccessTokenSource;
  marketUserInfo?: TrustedClientUserInfo;
}

const cookieOnlyContext = (cookieMarketAccessToken?: string): MarketUserContext => ({
  cookieMarketAccessToken,
  marketAccessToken: cookieMarketAccessToken,
  marketAccessTokenSource: cookieMarketAccessToken ? 'cookie' : undefined,
  marketUserInfo: undefined,
});

export const resolveMarketUserContext = async (
  ctx: ContextWithServerDB,
): Promise<MarketUserContext> => {
  const cookieMarketAccessToken = ctx.marketAccessToken;

  // If userId or serverDB is not available, skip fetching user info
  if (!ctx.userId || !ctx.serverDB) return cookieOnlyContext(cookieMarketAccessToken);

  try {
    const user = await UserModel.findById(ctx.serverDB, ctx.userId);

    if (!user || !user.email) return cookieOnlyContext(cookieMarketAccessToken);

    const marketUserInfo: TrustedClientUserInfo = {
      email: user.email,
      name: user.fullName || user.username || undefined,
      userId: ctx.userId,
      // In a workspace context, the token acts as the workspace's mirrored
      // organization; absent for personal requests.
      ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
    };

    const marketTokenFromDB = await readMarketAccessToken(ctx.serverDB, ctx.userId);

    if (marketTokenFromDB) {
      return {
        cookieMarketAccessToken,
        // Prioritize database token over cookie token
        marketAccessToken: marketTokenFromDB,
        marketAccessTokenSource: 'db',
        marketUserInfo,
      };
    }

    return {
      cookieMarketAccessToken,
      marketAccessToken: cookieMarketAccessToken,
      marketAccessTokenSource: cookieMarketAccessToken ? 'cookie' : undefined,
      marketUserInfo,
    };
  } catch {
    // If fetching user info fails, continue without it
    return cookieOnlyContext(cookieMarketAccessToken);
  }
};

/**
 * Middleware that fetches user info for Market trusted client authentication
 * This requires serverDatabase middleware to be applied first
 */
export const marketUserInfo = trpc.middleware(async (opts) => {
  const ctx = opts.ctx as ContextWithServerDB;
  const marketContext = await resolveMarketUserContext(ctx);

  return opts.next({ ctx: marketContext });
});
