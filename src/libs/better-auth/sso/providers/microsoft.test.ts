import { describe, expect, it, vi } from 'vitest';

vi.mock('@/envs/auth', () => ({
  authEnv: {
    AUTH_MICROSOFT_ID: 'microsoft-client-id',
    AUTH_MICROSOFT_SECRET: 'microsoft-client-secret',
    AUTH_MICROSOFT_TENANT_ID: 'microsoft-tenant-id',
  },
}));

describe('Microsoft SSO provider', () => {
  it('should prompt account selection during OAuth sign in', async () => {
    const { default: provider } = await import('./microsoft');

    const env = provider.checkEnvs();

    expect(env).toEqual({
      AUTH_MICROSOFT_AUTHORITY_URL: undefined,
      AUTH_MICROSOFT_ID: 'microsoft-client-id',
      AUTH_MICROSOFT_SECRET: 'microsoft-client-secret',
      AUTH_MICROSOFT_TENANT_ID: 'microsoft-tenant-id',
    });
    expect(env && provider.build(env)).toEqual(
      expect.objectContaining({
        prompt: 'select_account',
        tenantId: 'microsoft-tenant-id',
      }),
    );
  });
});
