// @vitest-environment node
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { describe, expect, it } from 'vitest';

import {
  createCookieCacheVersionResolver,
  markSessionRevocationEpoch,
} from './cookie-cache-version';
import { sessionOptions } from './session-options';

const BASE_URL = 'http://localhost:3000';

const getCookie = (setCookie: string | null, name: string) => {
  const match = setCookie?.match(new RegExp(`(?:^|,\\s*)(better-auth\\.${name}=[^;]+)`));
  return match?.[1];
};

describe('Better Auth cookieCache revocation', () => {
  it('immediately invalidates a cached session_data cookie on ban and keeps it invalid after unban with secondaryStorage', async () => {
    const db: Record<string, any[]> = { account: [], session: [], user: [], verification: [] };
    const kv = new Map<string, string>();

    const secondaryStorage = {
      delete: async (key: string) => {
        kv.delete(key);
      },
      get: async (key: string) => kv.get(key) ?? null,
      set: async (key: string, value: string) => {
        kv.set(key, value);
      },
    };

    const auth = betterAuth({
      baseURL: BASE_URL,
      database: memoryAdapter(db),
      emailAndPassword: { enabled: true },
      secondaryStorage,
      secret: 'test-secret-test-secret-test-secret',
      session: {
        ...sessionOptions,
        cookieCache: {
          ...sessionOptions.cookieCache,
          version: createCookieCacheVersionResolver({ secondaryStorage }),
        },
      },
    });

    const signUp = await auth.api.signUpEmail({
      body: { email: 'bob@pranalab.ai', name: 'Bob', password: 'password-123456' },
      returnHeaders: true,
    });
    const sessionTokenCookie = getCookie(signUp.headers.get('set-cookie'), 'session_token')!;
    expect(sessionTokenCookie).toBeDefined();

    // Populate the 2-minute signed cookieCache (`better-auth.session_data`)
    const firstGet = await auth.handler(
      new Request(`${BASE_URL}/api/auth/get-session`, {
        headers: { cookie: sessionTokenCookie, origin: BASE_URL },
      }),
    );
    expect(firstGet.status).toBe(200);
    const sessionDataCookie = getCookie(firstGet.headers.get('set-cookie'), 'session_data')!;
    expect(sessionDataCookie).toBeDefined();

    const cachedHeaders = new Headers({
      cookie: `${sessionTokenCookie}; ${sessionDataCookie}`,
      origin: BASE_URL,
    });

    // Before ban: cookieCache serves the session cleanly
    const beforeBan = await auth.api.getSession({ headers: cachedHeaders });
    expect(beforeBan?.user.email).toBe('bob@pranalab.ai');

    const userId = beforeBan!.user.id;
    const rawToken = beforeBan!.session.token;

    // Simulate orgAdminRouter.setUserBanned({ banned: true }): delete DB + Redis sessions + set ban-epoch
    db.session = [];
    const authCtx = await auth.$context;
    await authCtx.internalAdapter.deleteSessions([rawToken]);
    await authCtx.internalAdapter.deleteUserSessions(userId);
    await markSessionRevocationEpoch(secondaryStorage, userId);

    // Immediately during the 2-minute cache window: cached cookie MUST resolve to null!
    const afterBan = await auth.api.getSession({ headers: cachedHeaders });
    expect(afterBan).toBeNull();

    // Even after a quick unban (rotating ban-epoch again), the pre-ban cookie MUST remain null!
    await markSessionRevocationEpoch(secondaryStorage, userId);
    const afterUnban = await auth.api.getSession({ headers: cachedHeaders });
    expect(afterUnban).toBeNull();
  });

  it('immediately invalidates a cached session_data cookie when auth_sessions row is deleted in Postgres-only mode', async () => {
    const db: Record<string, any[]> = { account: [], session: [], user: [], verification: [] };

    const mockDrizzleSelect = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => (db.session.length > 0 ? [{ id: db.session[0].id }] : []),
          }),
        }),
      }),
    };

    const auth = betterAuth({
      baseURL: BASE_URL,
      database: memoryAdapter(db),
      emailAndPassword: { enabled: true },
      secret: 'test-secret-test-secret-test-secret',
      session: {
        ...sessionOptions,
        cookieCache: {
          ...sessionOptions.cookieCache,
          version: createCookieCacheVersionResolver({ db: mockDrizzleSelect as any }),
        },
      },
    });

    const signUp = await auth.api.signUpEmail({
      body: { email: 'alice@pranalab.ai', name: 'Alice', password: 'password-123456' },
      returnHeaders: true,
    });
    const sessionTokenCookie = getCookie(signUp.headers.get('set-cookie'), 'session_token')!;

    const firstGet = await auth.handler(
      new Request(`${BASE_URL}/api/auth/get-session`, {
        headers: { cookie: sessionTokenCookie, origin: BASE_URL },
      }),
    );
    const sessionDataCookie = getCookie(firstGet.headers.get('set-cookie'), 'session_data')!;
    expect(sessionDataCookie).toBeDefined();

    const cachedHeaders = new Headers({
      cookie: `${sessionTokenCookie}; ${sessionDataCookie}`,
      origin: BASE_URL,
    });
    expect((await auth.api.getSession({ headers: cachedHeaders }))?.user.email).toBe(
      'alice@pranalab.ai',
    );

    // Delete the DB session row (simulating ban)
    db.session = [];

    // Cached cookie must immediately fail version check and return null
    expect(await auth.api.getSession({ headers: cachedHeaders })).toBeNull();
  });
});
