import { and, eq, inArray } from 'drizzle-orm';

import { account, session, users } from '../../schemas';
import type { LobeChatDatabase } from '../../type';

export interface AccountIdentityRow {
  idToken: string | null;
  providerId: string;
  userId: string;
}

export interface UserIdentityCandidate {
  email?: string | null;
  emailVerified?: boolean | null;
  id: string;
}

interface DecodedIdTokenClaims {
  email?: unknown;
  preferred_username?: unknown;
  tid?: unknown;
  upn?: unknown;
}

const decodeJwtPayload = (token: string | null): DecodedIdTokenClaims | null => {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;

  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed as DecodedIdTokenClaims;
  } catch {
    return null;
  }
};

const matchesIdTokenEmail = (
  row: AccountIdentityRow,
  targetEmail: string,
  microsoftTenantId?: string,
): boolean => {
  if (row.providerId === 'credential') return false;

  const claims = decodeJwtPayload(row.idToken);
  if (!claims) return false;

  if (
    row.providerId === 'microsoft' &&
    microsoftTenantId &&
    typeof claims.tid === 'string' &&
    claims.tid.trim() &&
    claims.tid.trim() !== microsoftTenantId.trim()
  ) {
    return false;
  }

  const candidates = [claims.email, claims.preferred_username, claims.upn];
  return candidates.some(
    (claim) => typeof claim === 'string' && claim.trim().toLowerCase() === targetEmail,
  );
};

/**
 * Determines whether a user row has verified ownership of `user.email`:
 * 1. `users.emailVerified === true`, OR
 * 2. A federated (non-credential) account's OIDC `id_token` asserts `user.email`
 *    (enforcing `AUTH_MICROSOFT_TENANT_ID` when `providerId === 'microsoft'` and `tid` is present), OR
 * 3. The user has no `credential` row and exactly one federated account row
 *    (Better Auth provisioned `users.email` directly from that sole SSO provider).
 */
export const evaluateVerifiedEmailOwnership = (
  user: UserIdentityCandidate,
  accountsForUser: AccountIdentityRow[],
  microsoftTenantId = process.env.AUTH_MICROSOFT_TENANT_ID,
): boolean => {
  if (user.emailVerified === true) return true;

  const targetEmail = user.email?.trim().toLowerCase();
  if (!targetEmail) return false;

  if (accountsForUser.some((row) => matchesIdTokenEmail(row, targetEmail, microsoftTenantId))) {
    return true;
  }

  const hasCredential = accountsForUser.some((row) => row.providerId === 'credential');
  if (
    !hasCredential &&
    accountsForUser.length === 1 &&
    accountsForUser[0].providerId !== 'credential'
  ) {
    return true;
  }

  return false;
};

/**
 * Loads federated SSO verification status for candidate users in one explicit
 * `accounts` query (never a correlated subquery, so Drizzle cannot strip outer
 * table qualifiers on single-table selects).
 */
export const loadFederatedIdentityMap = async (
  db: LobeChatDatabase,
  candidates: UserIdentityCandidate[],
): Promise<Map<string, boolean>> => {
  const result = new Map<string, boolean>();
  if (candidates.length === 0) return result;

  const unverifiedIds: string[] = [];
  for (const user of candidates) {
    if (user.emailVerified === true || !user.email?.trim()) {
      result.set(user.id, false);
    } else {
      unverifiedIds.push(user.id);
    }
  }

  if (unverifiedIds.length === 0) return result;

  const accountRows = await db
    .select({
      idToken: account.idToken,
      providerId: account.providerId,
      userId: account.userId,
    })
    .from(account)
    .where(inArray(account.userId, unverifiedIds));

  const accountsByUser = new Map<string, AccountIdentityRow[]>();
  for (const row of accountRows) {
    const list = accountsByUser.get(row.userId);
    if (list) list.push(row);
    else accountsByUser.set(row.userId, [row]);
  }

  for (const user of candidates) {
    if (result.has(user.id)) continue;
    result.set(user.id, evaluateVerifiedEmailOwnership(user, accountsByUser.get(user.id) ?? []));
  }

  return result;
};

export interface UserBanState {
  banExpires: Date | null;
  banned: boolean | null;
  email: string | null;
  emailVerified: boolean;
  hasFederatedAccount: boolean;
  sessionActive: boolean;
}

/**
 * Reads user ban metadata, verified federated email ownership, and optional
 * `auth_sessions` liveness without correlated SQL subqueries.
 */
export const loadUserBanState = async (
  db: LobeChatDatabase,
  userId: string,
  sessionToken?: string | null,
): Promise<UserBanState | null> => {
  const [[row], sessionRows] = await Promise.all([
    db
      .select({
        banExpires: users.banExpires,
        banned: users.banned,
        email: users.email,
        emailVerified: users.emailVerified,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
    sessionToken
      ? db
          .select({ id: session.id })
          .from(session)
          .where(and(eq(session.token, sessionToken), eq(session.userId, userId)))
          .limit(1)
      : Promise.resolve(null),
  ]);

  if (!row) return null;

  const federatedMap = await loadFederatedIdentityMap(db, [
    { email: row.email, emailVerified: row.emailVerified, id: userId },
  ]);

  return {
    banExpires: row.banExpires,
    banned: row.banned,
    email: row.email,
    emailVerified: Boolean(row.emailVerified),
    hasFederatedAccount: federatedMap.get(userId) ?? false,
    sessionActive: sessionRows === null ? true : sessionRows.length > 0,
  };
};
