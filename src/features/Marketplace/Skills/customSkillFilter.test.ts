import { describe, expect, it } from 'vitest';

import { customSkillsOf } from './customSkillFilter';

const manifest = { name: 'skill' } as any;

const cli = {
  description: 'Made with lh skill create',
  identifier: 'my-notes',
  manifest,
  name: 'My Notes',
  source: 'user' as const,
};
const githubMarket = {
  ...cli,
  identifier: 'larksuite-cli-lark-calendar-9693f9b14892ea916f60',
  name: 'Lark Calendar',
  source: 'market' as const,
  upstream: { owner: 'larksuite', path: 'skills/lark-calendar', ref: 'main', repo: 'cli' },
};
const githubUser = {
  ...cli,
  identifier: 'user-github',
  name: 'From GitHub',
  upstream: { owner: 'o', path: 'skills/pdf', ref: 'main', repo: 'r' },
};
const legacyGithub = {
  ...cli,
  identifier: 'legacy-github',
  manifest: { ...manifest, sourceUrl: 'https://github.com/o/r' },
  name: 'Legacy GitHub',
  source: 'market' as const,
};
const directUrl = {
  ...cli,
  identifier: 'url.example.com.my-skill',
  manifest: { ...manifest, sourceUrl: 'https://example.com/skill.zip' },
  name: 'Direct URL',
  source: 'market' as const,
};
const legacyOfficialMarket = {
  ...cli,
  identifier: 'url.market.lobehub.com.api.v1.skills.openclaw-skills-memory-setup.download',
  manifest: {
    ...manifest,
    sourceUrl: 'https://market.lobehub.com/api/v1/skills/openclaw-skills-memory-setup/download',
  },
  name: 'Legacy Official Market',
  source: 'market' as const,
};
const market = {
  ...cli,
  identifier: 'official-market-skill',
  manifest: {
    ...manifest,
    sourceUrl: 'https://market.lobehub.com/api/v1/skills/official-market-skill/download',
  },
  name: 'Market',
  source: 'market' as const,
};
const builtin = { ...cli, identifier: 'builtin', name: 'Builtin', source: 'builtin' as const };

describe('customSkillsOf', () => {
  it('keeps user and third-party URL skills while excluding market catalog (including legacy url.*), GitHub, and builtin skills', () => {
    expect(
      customSkillsOf([
        cli,
        directUrl,
        githubMarket,
        githubUser,
        legacyGithub,
        legacyOfficialMarket,
        market,
        builtin,
      ]),
    ).toEqual([cli, directUrl]);
  });

  it('keeps a user skill imported from a non-GitHub address', () => {
    const fromUrl = {
      ...cli,
      manifest: { ...manifest, sourceUrl: 'https://example.com/skill.zip' },
    };
    expect(customSkillsOf([fromUrl])).toEqual([fromUrl]);
  });

  it('matches the query against name and description', () => {
    expect(customSkillsOf([cli], 'notes')).toEqual([cli]);
    expect(customSkillsOf([cli], 'LH SKILL')).toEqual([cli]);
    expect(customSkillsOf([cli], 'pdf')).toEqual([]);
  });
});
