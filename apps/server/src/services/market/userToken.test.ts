// @vitest-environment node
import type { MarketAuthTokens } from '@lobechat/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { readMarketAccessToken } from './userToken';

const mocks = vi.hoisted(() => ({
  claimRefresh: vi.fn(),
  refreshToken: vi.fn(),
  releaseRefresh: vi.fn(),
  stored: new Map<string, MarketAuthTokens | undefined>(),
}));

vi.mock('@/database/models/user', () => ({
  UserModel: class {
    constructor(
      _db: unknown,
      private readonly userId: string,
    ) {}
    getUserSettings = async () => ({ market: mocks.stored.get(this.userId) });
    updateSetting = async ({ market }: { market: MarketAuthTokens }) => {
      mocks.stored.set(this.userId, market);
    };
  },
}));

vi.mock('./index', () => ({
  MarketService: class {
    refreshToken = mocks.refreshToken;
  },
}));

vi.mock('@/server/services/redis', () => ({
  redisService: {
    marketToken: { claimRefresh: mocks.claimRefresh, releaseRefresh: mocks.releaseRefresh },
  },
}));

const db = {} as never;
const HOUR = 3_600_000;

const expiredTokens = (overrides: Partial<MarketAuthTokens> = {}): MarketAuthTokens => ({
  accessToken: 'old-access',
  clientId: 'lobechat-com',
  expiresAt: Date.now() - 1000,
  refreshToken: 'old-refresh',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.stored.clear();
  mocks.claimRefresh.mockResolvedValue(true);
  mocks.releaseRefresh.mockResolvedValue(undefined);
  mocks.refreshToken.mockResolvedValue({
    accessToken: 'new-access',
    expiresIn: 3600,
    refreshToken: 'new-refresh',
    tokenType: 'Bearer',
  });
});

describe('readMarketAccessToken', () => {
  it('returns a stored token that is still valid without refreshing', async () => {
    mocks.stored.set('u1', expiredTokens({ expiresAt: Date.now() + HOUR }));

    expect(await readMarketAccessToken(db, 'u1')).toBe('old-access');
    expect(mocks.refreshToken).not.toHaveBeenCalled();
  });

  it('returns a token stored without an expiry as it always did', async () => {
    mocks.stored.set('u1', { accessToken: 'legacy-access' });

    expect(await readMarketAccessToken(db, 'u1')).toBe('legacy-access');
  });

  it('refreshes an expired token and writes the rotated pair back for the browser', async () => {
    mocks.stored.set('u1', expiredTokens());

    expect(await readMarketAccessToken(db, 'u1')).toBe('new-access');
    expect(mocks.refreshToken).toHaveBeenCalledWith({
      clientId: 'lobechat-com',
      refreshToken: 'old-refresh',
    });
    expect(mocks.stored.get('u1')).toEqual({
      accessToken: 'new-access',
      clientId: 'lobechat-com',
      expiresAt: expect.any(Number),
      refreshToken: 'new-refresh',
    });
    expect(mocks.stored.get('u1')!.expiresAt).toBeGreaterThan(Date.now() + HOUR - 5000);
    expect(mocks.releaseRefresh).toHaveBeenCalledWith('u1');
  });

  it('refreshes a token about to expire', async () => {
    mocks.stored.set('u1', expiredTokens({ expiresAt: Date.now() + 10_000 }));

    expect(await readMarketAccessToken(db, 'u1')).toBe('new-access');
  });

  it('spends the single-use refresh token once for concurrent callers', async () => {
    mocks.stored.set('u1', expiredTokens());

    const tokens = await Promise.all([
      readMarketAccessToken(db, 'u1'),
      readMarketAccessToken(db, 'u1'),
      readMarketAccessToken(db, 'u1'),
    ]);

    expect(tokens).toEqual(['new-access', 'new-access', 'new-access']);
    expect(mocks.refreshToken).toHaveBeenCalledTimes(1);
  });

  it('refreshes once without Redis', async () => {
    mocks.claimRefresh.mockResolvedValue(null);
    mocks.stored.set('u1', expiredTokens());

    const tokens = await Promise.all([
      readMarketAccessToken(db, 'u1'),
      readMarketAccessToken(db, 'u1'),
    ]);

    expect(tokens).toEqual(['new-access', 'new-access']);
    expect(mocks.refreshToken).toHaveBeenCalledTimes(1);
    expect(mocks.releaseRefresh).not.toHaveBeenCalled();
  });

  it('adopts the token another process refreshed while it held the claim', async () => {
    mocks.claimRefresh.mockResolvedValue(false);
    mocks.stored.set('u1', expiredTokens());
    setTimeout(() => {
      mocks.stored.set(
        'u1',
        expiredTokens({ accessToken: 'peer-access', expiresAt: Date.now() + HOUR }),
      );
    }, 50);

    expect(await readMarketAccessToken(db, 'u1')).toBe('peer-access');
    expect(mocks.refreshToken).not.toHaveBeenCalled();
  });

  it('returns undefined and keeps the stored tokens when the refresh fails', async () => {
    mocks.refreshToken.mockRejectedValue(new Error('invalid_grant'));
    const tokens = expiredTokens();
    mocks.stored.set('u1', tokens);

    expect(await readMarketAccessToken(db, 'u1')).toBeUndefined();
    expect(mocks.stored.get('u1')).toEqual(tokens);
    expect(mocks.releaseRefresh).toHaveBeenCalledWith('u1');
  });

  it('returns undefined for an expired token saved before the issuing client was recorded', async () => {
    mocks.stored.set('u1', expiredTokens({ clientId: undefined }));

    expect(await readMarketAccessToken(db, 'u1')).toBeUndefined();
    expect(mocks.refreshToken).not.toHaveBeenCalled();
  });

  it('returns undefined when the user never connected Market', async () => {
    expect(await readMarketAccessToken(db, 'u1')).toBeUndefined();
  });
});
