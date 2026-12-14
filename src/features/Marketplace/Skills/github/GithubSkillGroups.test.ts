import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AGENT_SKILL_LIST_KEY } from '@/store/tool/slices/agentSkills/projection';

import { githubSkillMenuItems } from './GithubRows';
import { useInstalledGithubSkillActions, useInstalledGithubSkills } from './GithubSkillGroups';

const mocks = vi.hoisted(() => ({
  openAgentSkillDetailModal: vi.fn(),
  setGithubUrl: vi.fn(),
  toolState: {
    agentSkillListMap: {} as Record<string, any[]>,
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/store/tool', () => ({
  useToolStore: (selector: (s: typeof mocks.toolState) => unknown) => selector(mocks.toolState),
}));

vi.mock('../openAgentSkillDetailModal', () => ({
  openAgentSkillDetailModal: mocks.openAgentSkillDetailModal,
}));

vi.mock('../useSkillsNav', () => ({
  useSkillsNav: () => ({ setGithubUrl: mocks.setGithubUrl }),
}));

const githubSkill = {
  description: 'Manage Lark Calendar events',
  id: 'skill_lark_1',
  identifier: 'larksuite-cli-lark-calendar-9693f9b14892ea916f60',
  manifest: {
    name: 'lark-calendar',
    sourceUrl: 'https://github.com/larksuite/cli/tree/main/skills/lark-calendar',
  },
  name: 'lark-calendar',
  source: 'market' as const,
  upstream: { owner: 'larksuite', path: 'skills/lark-calendar', ref: 'main', repo: 'cli' },
};

const marketCatalogSkill = {
  description: 'Official market skill',
  id: 'skill_market_1',
  identifier: 'official-skill',
  manifest: {
    name: 'official-skill',
    sourceUrl: 'https://market.lobehub.com/api/v1/skills/official-skill/download',
  },
  name: 'official-skill',
  source: 'market' as const,
};

describe('useInstalledGithubSkills & actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.toolState.agentSkillListMap = {
      [AGENT_SKILL_LIST_KEY]: [githubSkill, marketCatalogSkill],
    };
  });

  it('includes market-stored GitHub skills and excludes official Market catalog skills', () => {
    const { result } = renderHook(() => useInstalledGithubSkills());

    expect(result.current).toEqual([
      {
        skill: githubSkill,
        url: 'https://github.com/larksuite/cli/tree/main/skills/lark-calendar',
      },
    ]);
  });

  it('opens local AgentSkillDetail modal on row click and navigates to rescan via menu action', () => {
    const { result } = renderHook(() => useInstalledGithubSkillActions());

    result.current.openDetail('skill_lark_1');
    expect(mocks.openAgentSkillDetailModal).toHaveBeenCalledWith(
      'skill_lark_1',
      'dev.title.skillDetails',
    );
    expect(mocks.setGithubUrl).not.toHaveBeenCalled();

    result.current.rescanRepo('https://github.com/larksuite/cli/tree/main/skills/lark-calendar');
    expect(mocks.setGithubUrl).toHaveBeenCalledWith(
      'https://github.com/larksuite/cli/tree/main/skills/lark-calendar',
    );
  });

  it('places rescan before open and uninstall in the overflow menu and wires its handler', () => {
    const onRescan = vi.fn();
    const onOpenOnGithub = vi.fn();
    const onUninstall = vi.fn();

    const items = githubSkillMenuItems({
      labels: {
        openOnGithub: 'Open on GitHub',
        rescanRepo: 'Rescan repository',
        uninstall: 'Uninstall',
      },
      onOpenOnGithub,
      onRescan,
      onUninstall,
    });

    expect(items.map((item) => item.key)).toEqual(['rescan', 'open', 'uninstall']);
    items[0].onClick();
    expect(onRescan).toHaveBeenCalledTimes(1);
  });
});
