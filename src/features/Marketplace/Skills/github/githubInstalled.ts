import type { GitHubSkillUpstream, SkillListItem } from '@lobechat/types';

import { parseGithubSource } from './githubSource';

const OFFICIAL_MARKET_HOSTNAME = 'market.lobehub.com';
const DEFAULT_MARKET_BASE_URL = 'https://market.lobehub.com';
const MARKET_SKILL_DOWNLOAD_PATH = /^\/api\/v\d+\/skills\/([^/]+)\/download\/?$/;

const configuredMarketOrigin = (): string => {
  const configured =
    (typeof window !== 'undefined'
      ? window.__SERVER_CONFIG__?.clientEnv?.marketBaseUrl
      : undefined) ||
    process.env.NEXT_PUBLIC_MARKET_BASE_URL ||
    DEFAULT_MARKET_BASE_URL;
  try {
    return new URL(configured).origin;
  } catch {
    return DEFAULT_MARKET_BASE_URL;
  }
};

export type InstalledSkill = Pick<SkillListItem, 'manifest' | 'source' | 'upstream'> & {
  identifier?: string;
};

/** The `https://github.com/…` folder a skill installed from GitHub tracks, or `null`. */
export const githubSkillUrl = (skill: InstalledSkill): string | null => {
  if (skill.source === 'builtin') return null;
  const upstream: GitHubSkillUpstream | null | undefined = skill.upstream;
  if (upstream) {
    const base = `https://github.com/${upstream.owner}/${upstream.repo}`;
    return upstream.path ? `${base}/tree/${upstream.ref || 'HEAD'}/${upstream.path}` : base;
  }
  // Imports from before tracking only kept the address they came from.
  const sourceUrl = skill.manifest?.sourceUrl;
  return sourceUrl ? (parseGithubSource(sourceUrl)?.url ?? null) : null;
};

/** `owner/repo` of a skill installed from GitHub, for its row. */
export const githubSkillRepo = (skill: InstalledSkill): string | null => {
  const url = githubSkillUrl(skill);
  const source = url && parseGithubSource(url);
  return source ? `${source.owner}/${source.repo}` : null;
};

/**
 * Canonical Market catalog slug for an installed official Market skill, or
 * `null` for GitHub, third-party URL, user, and builtin skills.
 *
 * Legacy agent-tool imports stored official Market skills under a synthetic
 * `url.<host>.api.v1.skills.<slug>.download` identifier while preserving the
 * Market download URL in `manifest.sourceUrl`; recover `<slug>` only when the
 * download URL points at the configured or official LobeHub Market host.
 */
export const marketCatalogIdentifier = (skill: InstalledSkill): string | null => {
  if (skill.source !== 'market' || githubSkillUrl(skill)) return null;
  if (skill.identifier?.startsWith('url.')) {
    const sourceUrl = skill.manifest?.sourceUrl;
    if (!sourceUrl) return null;
    let url: URL;
    try {
      url = new URL(sourceUrl);
    } catch {
      return null;
    }
    const isOfficialHost =
      (url.hostname === OFFICIAL_MARKET_HOSTNAME && /^https?:$/.test(url.protocol)) ||
      url.origin === configuredMarketOrigin();
    if (!isOfficialHost) return null;

    const match = url.pathname.match(MARKET_SKILL_DOWNLOAD_PATH);
    if (!match) return null;
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  }
  return skill.identifier ?? null;
};

/** Whether an installed skill originated from the official LobeHub Market catalog. */
export const isMarketCatalogSkill = (skill: InstalledSkill): boolean =>
  skill.source === 'market' &&
  !githubSkillUrl(skill) &&
  (!skill.identifier?.startsWith('url.') || marketCatalogIdentifier(skill) !== null);

/** Find an installed Market skill row matching a Market catalog slug or its persisted identifier. */
export const findInstalledMarketSkill = <T extends InstalledSkill & { identifier: string }>(
  skills: T[],
  catalogIdentifier: string,
): T | undefined =>
  skills.find(
    (skill) =>
      skill.identifier === catalogIdentifier ||
      marketCatalogIdentifier(skill) === catalogIdentifier,
  );
