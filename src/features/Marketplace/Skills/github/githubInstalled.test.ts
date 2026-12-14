import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  findInstalledMarketSkill,
  githubSkillRepo,
  githubSkillUrl,
  isMarketCatalogSkill,
  marketCatalogIdentifier,
} from './githubInstalled';

const manifest = { name: 'pdf' } as any;

describe('githubSkillUrl', () => {
  it('points at the tracked folder and ref for both market and user rows', () => {
    const githubMarketSkill = {
      identifier: 'larksuite-cli-lark-calendar-9693f9b14892ea916f60',
      manifest: {
        ...manifest,
        sourceUrl: 'https://github.com/larksuite/cli/tree/main/skills/lark-calendar',
      },
      source: 'market' as const,
      upstream: { owner: 'larksuite', path: 'skills/lark-calendar', ref: 'main', repo: 'cli' },
    };
    expect(githubSkillUrl(githubMarketSkill)).toBe(
      'https://github.com/larksuite/cli/tree/main/skills/lark-calendar',
    );
    expect(githubSkillRepo(githubMarketSkill)).toBe('larksuite/cli');

    const userSkill = {
      manifest,
      source: 'user' as const,
      upstream: { owner: 'o', path: 'skills/pdf', ref: 'main', repo: 'r' },
    };
    expect(githubSkillUrl(userSkill)).toBe('https://github.com/o/r/tree/main/skills/pdf');
    expect(githubSkillRepo(userSkill)).toBe('o/r');
  });

  it('points at the repository for a skill at its root', () => {
    expect(
      githubSkillUrl({
        manifest,
        source: 'market',
        upstream: { owner: 'o', path: '', ref: 'HEAD', repo: 'r' },
      }),
    ).toBe('https://github.com/o/r');
  });

  it('falls back to the address an untracked GitHub import came from', () => {
    expect(
      githubSkillUrl({
        manifest: { ...manifest, sourceUrl: 'https://github.com/o/r/tree/dev/a' },
        source: 'market',
      }),
    ).toBe('https://github.com/o/r/tree/dev/a');
    expect(
      githubSkillUrl({
        manifest: { ...manifest, sourceUrl: 'https://github.com/o/r/tree/dev/a' },
        source: 'user',
      }),
    ).toBe('https://github.com/o/r/tree/dev/a');
  });

  it('is null for official market skills, direct URL imports, custom skills, and builtins', () => {
    expect(
      githubSkillUrl({
        identifier: 'foo',
        manifest: {
          ...manifest,
          sourceUrl: 'https://market.lobehub.com/api/v1/skills/foo/download',
        },
        source: 'market',
      }),
    ).toBeNull();
    expect(githubSkillUrl({ manifest, source: 'market' })).toBeNull();
    expect(
      githubSkillUrl({ identifier: 'url.example.com.skill', manifest, source: 'market' }),
    ).toBeNull();
    expect(githubSkillUrl({ manifest, source: 'user' })).toBeNull();
    expect(
      githubSkillUrl({
        manifest: { ...manifest, sourceUrl: 'https://github.com/o/r' },
        source: 'builtin',
        upstream: { owner: 'o', path: 'skills/pdf', ref: 'main', repo: 'r' },
      }),
    ).toBeNull();
  });
});

describe('marketCatalogIdentifier & isMarketCatalogSkill', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('recognizes official Market skills and recovers slugs from legacy url.* download rows on official or configured hosts', () => {
    const standardMarket = {
      identifier: 'foo',
      manifest: {
        ...manifest,
        sourceUrl: 'https://market.lobehub.com/api/v1/skills/foo/download',
      },
      source: 'market' as const,
    };
    expect(marketCatalogIdentifier(standardMarket)).toBe('foo');
    expect(isMarketCatalogSkill(standardMarket)).toBe(true);

    const legacyMarket = {
      identifier: 'url.market.lobehub.com.api.v1.skills.openclaw-skills-memory-setup.download',
      manifest: {
        ...manifest,
        sourceUrl: 'https://market.lobehub.com/api/v1/skills/openclaw-skills-memory-setup/download',
      },
      source: 'market' as const,
    };
    expect(marketCatalogIdentifier(legacyMarket)).toBe('openclaw-skills-memory-setup');
    expect(isMarketCatalogSkill(legacyMarket)).toBe(true);
    expect(findInstalledMarketSkill([legacyMarket], 'openclaw-skills-memory-setup')).toEqual(
      legacyMarket,
    );

    vi.stubEnv('NEXT_PUBLIC_MARKET_BASE_URL', 'https://market.example');
    const legacyEncodedWithQuery = {
      identifier: 'url.market.example.api.v2.skills.acme%20tool.download',
      manifest: {
        ...manifest,
        sourceUrl: 'https://market.example/api/v2/skills/acme%20tool/download?version=1.0.0',
      },
      source: 'market' as const,
    };
    expect(marketCatalogIdentifier(legacyEncodedWithQuery)).toBe('acme tool');
    expect(isMarketCatalogSkill(legacyEncodedWithQuery)).toBe(true);

    expect(
      isMarketCatalogSkill({
        identifier: 'writing',
        manifest: undefined as any,
        source: 'market',
      }),
    ).toBe(true);
    expect(isMarketCatalogSkill({ manifest, source: 'market' })).toBe(true);
  });

  it('rejects third-party hosts even when their path mimics /api/v1/skills/<slug>/download', () => {
    const spoofedThirdParty = {
      identifier: 'url.third-party.example.com.api.v1.skills.foo.download',
      manifest: {
        ...manifest,
        sourceUrl: 'https://third-party.example.com/api/v1/skills/foo/download',
      },
      source: 'market' as const,
    };
    expect(marketCatalogIdentifier(spoofedThirdParty)).toBeNull();
    expect(isMarketCatalogSkill(spoofedThirdParty)).toBe(false);
  });

  it('excludes GitHub imports, third-party URL imports, user skills, and builtins', () => {
    const githubMarket = {
      identifier: 'larksuite-cli-lark-calendar-9693f9b14892ea916f60',
      manifest,
      source: 'market' as const,
      upstream: { owner: 'larksuite', path: 'skills/lark-calendar', ref: 'main', repo: 'cli' },
    };
    expect(marketCatalogIdentifier(githubMarket)).toBeNull();
    expect(isMarketCatalogSkill(githubMarket)).toBe(false);

    const legacyGithub = {
      identifier: 'legacy-gh',
      manifest: { ...manifest, sourceUrl: 'https://github.com/o/r/tree/main/skills/a' },
      source: 'market' as const,
    };
    expect(marketCatalogIdentifier(legacyGithub)).toBeNull();
    expect(isMarketCatalogSkill(legacyGithub)).toBe(false);

    const thirdPartyUrl = {
      identifier: 'url.example.com.my-skill',
      manifest: { ...manifest, sourceUrl: 'https://example.com/SKILL.md' },
      source: 'market' as const,
    };
    expect(marketCatalogIdentifier(thirdPartyUrl)).toBeNull();
    expect(isMarketCatalogSkill(thirdPartyUrl)).toBe(false);

    expect(marketCatalogIdentifier({ identifier: 'custom', manifest, source: 'user' })).toBeNull();
    expect(isMarketCatalogSkill({ identifier: 'custom', manifest, source: 'user' })).toBe(false);
    expect(
      marketCatalogIdentifier({ identifier: 'builtin', manifest, source: 'builtin' }),
    ).toBeNull();
    expect(isMarketCatalogSkill({ identifier: 'builtin', manifest, source: 'builtin' })).toBe(
      false,
    );
  });
});
