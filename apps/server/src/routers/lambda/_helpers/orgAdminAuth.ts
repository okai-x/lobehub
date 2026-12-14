import { authEnv } from '@/envs/auth';

export const ORG_ADMIN_ROLE = 'org_admin';

export interface AdminIdentitySubject {
  email?: string | null;
  emailVerified?: boolean | null;
  hasFederatedAccount?: boolean | null;
}

export interface OrgAdminSubject extends AdminIdentitySubject {
  banned?: boolean | null;
  role?: string | null;
}

export const hasVerifiedAdminIdentity = (subject: {
  emailVerified?: boolean | null;
  hasFederatedAccount?: boolean | null;
}): boolean => Boolean(subject.emailVerified || subject.hasFederatedAccount);

export const isConfiguredAdminEmail = (email?: string | null): boolean => {
  if (!email) return false;

  const target = email.trim().toLowerCase();
  if (!target) return false;

  const adminEmails = (authEnv.AUTH_ADMIN_EMAILS ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);

  return adminEmails.includes(target);
};

export const isImmutableAdmin = (subject: AdminIdentitySubject): boolean =>
  isConfiguredAdminEmail(subject.email) && hasVerifiedAdminIdentity(subject);

export const hasStoredAdminRole = (role?: string | null): boolean =>
  role === ORG_ADMIN_ROLE || role === 'admin';

export const isOrgAdmin = (subject: OrgAdminSubject): boolean => {
  if (isImmutableAdmin(subject)) return true;
  if (subject.banned) return false;

  return hasStoredAdminRole(subject.role);
};
