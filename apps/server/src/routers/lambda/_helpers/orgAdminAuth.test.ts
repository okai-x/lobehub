// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockAuthEnv } = vi.hoisted(() => ({
  mockAuthEnv: {
    AUTH_ADMIN_EMAILS: '' as string | undefined,
  },
}));

vi.mock('@/envs/auth', () => ({
  authEnv: mockAuthEnv,
}));

const {
  hasStoredAdminRole,
  hasVerifiedAdminIdentity,
  isConfiguredAdminEmail,
  isImmutableAdmin,
  isOrgAdmin,
  ORG_ADMIN_ROLE,
} = await import('./orgAdminAuth');

describe('orgAdminAuth', () => {
  beforeEach(() => {
    mockAuthEnv.AUTH_ADMIN_EMAILS = undefined;
  });

  describe('isConfiguredAdminEmail', () => {
    it('returns false when env is unset or email is empty', () => {
      expect(isConfiguredAdminEmail('alice@pranalab.ai')).toBe(false);
      expect(isConfiguredAdminEmail('')).toBe(false);
      expect(isConfiguredAdminEmail('   ')).toBe(false);
      expect(isConfiguredAdminEmail(null)).toBe(false);
      expect(isConfiguredAdminEmail(undefined)).toBe(false);
    });

    it('matches comma-separated emails case-insensitively with whitespace trimmed', () => {
      mockAuthEnv.AUTH_ADMIN_EMAILS = '  Founder@PranaLab.ai , , ops@pranalab.ai  ';

      expect(isConfiguredAdminEmail('founder@pranalab.ai')).toBe(true);
      expect(isConfiguredAdminEmail('  OPS@PRANALAB.AI ')).toBe(true);
      expect(isConfiguredAdminEmail('member@pranalab.ai')).toBe(false);
    });
  });

  describe('hasVerifiedAdminIdentity & isImmutableAdmin', () => {
    it('rejects unverified credential accounts even when email is allowlisted', () => {
      mockAuthEnv.AUTH_ADMIN_EMAILS = 'boss@pranalab.ai';

      expect(hasVerifiedAdminIdentity({ emailVerified: false, hasFederatedAccount: false })).toBe(
        false,
      );
      expect(
        isImmutableAdmin({
          email: 'boss@pranalab.ai',
          emailVerified: false,
          hasFederatedAccount: false,
        }),
      ).toBe(false);
    });

    it('accepts allowlisted accounts with verified email or federated SSO provider', () => {
      mockAuthEnv.AUTH_ADMIN_EMAILS = 'boss@pranalab.ai';

      expect(
        isImmutableAdmin({
          email: 'boss@pranalab.ai',
          emailVerified: true,
          hasFederatedAccount: false,
        }),
      ).toBe(true);
      // Microsoft Entra SSO omits email_verified while creating a non-credential account row.
      expect(
        isImmutableAdmin({
          email: 'BOSS@pranalab.ai',
          emailVerified: false,
          hasFederatedAccount: true,
        }),
      ).toBe(true);
    });
  });

  describe('isOrgAdmin', () => {
    it('grants access to org_admin and legacy admin roles unless banned', () => {
      expect(hasStoredAdminRole(ORG_ADMIN_ROLE)).toBe(true);
      expect(hasStoredAdminRole('admin')).toBe(true);
      expect(hasStoredAdminRole('user')).toBe(false);

      expect(isOrgAdmin({ banned: false, email: 'admin@pranalab.ai', role: ORG_ADMIN_ROLE })).toBe(
        true,
      );
      expect(isOrgAdmin({ banned: null, email: 'admin@pranalab.ai', role: 'admin' })).toBe(true);
      expect(isOrgAdmin({ banned: true, email: 'admin@pranalab.ai', role: ORG_ADMIN_ROLE })).toBe(
        false,
      );
    });

    it('denies access to unverified allowlisted accounts and regular members', () => {
      mockAuthEnv.AUTH_ADMIN_EMAILS = 'boss@pranalab.ai';

      expect(
        isOrgAdmin({
          banned: false,
          email: 'boss@pranalab.ai',
          emailVerified: false,
          hasFederatedAccount: false,
          role: 'user',
        }),
      ).toBe(false);
      expect(isOrgAdmin({ banned: false, email: 'dev@pranalab.ai', role: 'user' })).toBe(false);
      expect(isOrgAdmin({ banned: false, email: 'dev@pranalab.ai', role: null })).toBe(false);
    });

    it('preserves access for verified/federated AUTH_ADMIN_EMAILS even when role is user or banned is true', () => {
      mockAuthEnv.AUTH_ADMIN_EMAILS = 'boss@pranalab.ai';

      expect(
        isOrgAdmin({
          banned: true,
          email: 'BOSS@pranalab.ai',
          emailVerified: false,
          hasFederatedAccount: true,
          role: 'user',
        }),
      ).toBe(true);
      expect(
        isOrgAdmin({
          banned: false,
          email: 'boss@pranalab.ai',
          emailVerified: true,
          hasFederatedAccount: false,
          role: null,
        }),
      ).toBe(true);
    });
  });
});
