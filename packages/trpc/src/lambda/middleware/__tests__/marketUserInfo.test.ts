// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveMarketUserContext } from '../marketUserInfo';

const mocks = vi.hoisted(() => ({
  findById: vi.fn(),
  readMarketAccessToken: vi.fn(),
}));

vi.mock('@/database/models/user', () => ({
  UserModel: {
    findById: mocks.findById,
  },
}));

vi.mock('@/server/services/market/userToken', () => ({
  readMarketAccessToken: mocks.readMarketAccessToken,
}));

describe('resolveMarketUserContext', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('tracks db token provenance while preserving the incoming browser cookie token', async () => {
    mocks.findById.mockResolvedValue({
      email: 'actor@example.com',
      fullName: 'Actor',
      username: 'actor',
    });
    mocks.readMarketAccessToken.mockResolvedValue('db-oauth-token');

    const result = await resolveMarketUserContext({
      marketAccessToken: 'cookie-m2m-token',
      serverDB: {} as any,
      userId: 'user-1',
    });

    expect(result).toEqual({
      cookieMarketAccessToken: 'cookie-m2m-token',
      marketAccessToken: 'db-oauth-token',
      marketAccessTokenSource: 'db',
      marketUserInfo: {
        email: 'actor@example.com',
        name: 'Actor',
        userId: 'user-1',
      },
    });
  });

  it('marks cookie provenance when no database token exists', async () => {
    mocks.findById.mockResolvedValue({
      email: 'actor@example.com',
      fullName: 'Actor',
      username: 'actor',
    });
    mocks.readMarketAccessToken.mockResolvedValue(undefined);

    const result = await resolveMarketUserContext({
      marketAccessToken: 'cookie-m2m-token',
      serverDB: {} as any,
      userId: 'user-1',
    });

    expect(result).toEqual({
      cookieMarketAccessToken: 'cookie-m2m-token',
      marketAccessToken: 'cookie-m2m-token',
      marketAccessTokenSource: 'cookie',
      marketUserInfo: {
        email: 'actor@example.com',
        name: 'Actor',
        userId: 'user-1',
      },
    });
  });

  it('preserves cookie provenance for unauthenticated requests with an mp_token cookie', async () => {
    const result = await resolveMarketUserContext({
      marketAccessToken: 'cookie-m2m-token',
      serverDB: {} as any,
      userId: null,
    });

    expect(result).toEqual({
      cookieMarketAccessToken: 'cookie-m2m-token',
      marketAccessToken: 'cookie-m2m-token',
      marketAccessTokenSource: 'cookie',
      marketUserInfo: undefined,
    });
  });

  it('leaves token source undefined when neither database nor cookie token exists', async () => {
    mocks.findById.mockResolvedValue({
      email: 'actor@example.com',
      fullName: 'Actor',
      username: 'actor',
    });
    mocks.readMarketAccessToken.mockResolvedValue(undefined);

    const result = await resolveMarketUserContext({
      serverDB: {} as any,
      userId: 'user-1',
    });

    expect(result).toEqual({
      cookieMarketAccessToken: undefined,
      marketAccessToken: undefined,
      marketAccessTokenSource: undefined,
      marketUserInfo: {
        email: 'actor@example.com',
        name: 'Actor',
        userId: 'user-1',
      },
    });
  });
});
