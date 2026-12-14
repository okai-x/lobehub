import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AGENT_SKILL_LIST_KEY } from '@/store/tool/slices/agentSkills/projection';

import { findInstalledMarketSkill } from './github/githubInstalled';
import { toInstalledSkillSummary } from './SkillsPage';
import { useLocalInstalledSkill } from './useLocalInstalledSkill';
import { useMarketSkillInstall } from './useMarketSkillInstall';

const mocks = vi.hoisted(() => ({
  fetchState: {
    error: undefined as unknown,
    isLoading: false,
    isValidating: false,
  },
  toolState: {
    agentSkillListMap: {} as Record<string, any[]>,
    agentSkillListReplica: {
      entries: {} as Record<string, { source: 'server' | 'storage' }>,
    },
    deleteAgentSkill: vi.fn(),
    refreshAgentSkills: vi.fn(),
  },
  useFetchAgentSkills: vi.fn(),
}));

vi.mock('@/store/tool', () => ({
  useToolStore: (selector: (s: any) => unknown) =>
    selector({
      ...mocks.toolState,
      useFetchAgentSkills: (enabled: boolean) => {
        mocks.useFetchAgentSkills(enabled);
        return mocks.fetchState;
      },
    }),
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

describe('useLocalInstalledSkill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.fetchState.error = undefined;
    mocks.fetchState.isLoading = false;
    mocks.fetchState.isValidating = false;
    mocks.toolState.agentSkillListMap = {};
    mocks.toolState.agentSkillListReplica = { entries: {} };
  });

  it('stays pending on cold load while the installed library is loading, then resolves to the local GitHub skill', () => {
    mocks.fetchState.isLoading = true;
    mocks.fetchState.isValidating = true;

    const { rerender, result } = renderHook(() =>
      useLocalInstalledSkill('larksuite-cli-lark-calendar-9693f9b14892ea916f60'),
    );

    expect(mocks.useFetchAgentSkills).toHaveBeenCalledWith(true);
    expect(result.current).toEqual({ localSkill: undefined, pending: true });

    mocks.fetchState.isLoading = false;
    mocks.fetchState.isValidating = false;
    mocks.toolState.agentSkillListMap = {
      [AGENT_SKILL_LIST_KEY]: [githubSkill],
    };
    mocks.toolState.agentSkillListReplica = {
      entries: { [AGENT_SKILL_LIST_KEY]: { source: 'server' } },
    };

    rerender();
    expect(result.current).toEqual({ localSkill: githubSkill, pending: false });
  });

  it('stays pending on a stale IndexedDB cache miss while server revalidation is in flight', () => {
    // IndexedDB hydrated an empty stale array so isLoading is false, while
    // revalidation against the server is still running (isValidating: true).
    mocks.fetchState.isLoading = false;
    mocks.fetchState.isValidating = true;
    mocks.toolState.agentSkillListMap = {
      [AGENT_SKILL_LIST_KEY]: [],
    };
    mocks.toolState.agentSkillListReplica = {
      entries: { [AGENT_SKILL_LIST_KEY]: { source: 'storage' } },
    };

    const { rerender, result } = renderHook(() =>
      useLocalInstalledSkill('larksuite-cli-lark-calendar-9693f9b14892ea916f60'),
    );

    expect(result.current).toEqual({ localSkill: undefined, pending: true });

    // Server response arrives with the GitHub skill installed on another device.
    mocks.fetchState.isValidating = false;
    mocks.toolState.agentSkillListMap = {
      [AGENT_SKILL_LIST_KEY]: [githubSkill],
    };
    mocks.toolState.agentSkillListReplica = {
      entries: { [AGENT_SKILL_LIST_KEY]: { source: 'server' } },
    };

    rerender();
    expect(result.current).toEqual({ localSkill: githubSkill, pending: false });
  });

  it('exits pending and falls through to Market detail when the library resolves without a local match', () => {
    mocks.fetchState.isLoading = true;
    mocks.fetchState.isValidating = true;

    const { rerender, result } = renderHook(() => useLocalInstalledSkill('official-skill'));
    expect(result.current).toEqual({ localSkill: undefined, pending: true });

    mocks.fetchState.isLoading = false;
    mocks.fetchState.isValidating = false;
    mocks.toolState.agentSkillListReplica = {
      entries: { [AGENT_SKILL_LIST_KEY]: { source: 'server' } },
    };

    rerender();
    expect(result.current).toEqual({ localSkill: undefined, pending: false });
  });

  it('exits pending immediately if the installed library fetch errors so Market skills still load', () => {
    mocks.fetchState.isLoading = true;
    mocks.fetchState.isValidating = true;
    mocks.fetchState.error = new Error('network failed');

    const { result } = renderHook(() => useLocalInstalledSkill('official-skill'));

    expect(result.current).toEqual({ localSkill: undefined, pending: false });
  });

  it('resolves an already-hydrated GitHub skill immediately even before server sync completes', () => {
    mocks.fetchState.isLoading = false;
    mocks.fetchState.isValidating = true;
    mocks.toolState.agentSkillListMap = {
      [AGENT_SKILL_LIST_KEY]: [githubSkill],
    };
    mocks.toolState.agentSkillListReplica = {
      entries: { [AGENT_SKILL_LIST_KEY]: { source: 'storage' } },
    };

    const { result } = renderHook(() =>
      useLocalInstalledSkill('larksuite-cli-lark-calendar-9693f9b14892ea916f60'),
    );

    expect(result.current).toEqual({ localSkill: githubSkill, pending: false });
  });

  it('returns undefined (not pending) for official Market catalog skills', () => {
    const officialSkill = {
      description: 'Official skill',
      id: 'skill_official_1',
      identifier: 'official-skill',
      manifest: {
        name: 'official-skill',
        sourceUrl: 'https://market.lobehub.com/api/v1/skills/official-skill/download',
      },
      name: 'official-skill',
      source: 'market' as const,
    };
    mocks.toolState.agentSkillListMap = {
      [AGENT_SKILL_LIST_KEY]: [officialSkill],
    };

    const { result } = renderHook(() => useLocalInstalledSkill('official-skill'));

    expect(result.current).toEqual({ localSkill: undefined, pending: false });
  });

  it('resolves installed custom user skills as local skills', () => {
    const customSkill = {
      description: 'Custom skill',
      id: 'skill_custom_1',
      identifier: 'my-custom-skill',
      manifest: { name: 'my-custom-skill' },
      name: 'my-custom-skill',
      source: 'user' as const,
    };
    mocks.toolState.agentSkillListMap = {
      [AGENT_SKILL_LIST_KEY]: [customSkill],
    };

    const { result } = renderHook(() => useLocalInstalledSkill('my-custom-skill'));

    expect(result.current).toEqual({ localSkill: customSkill, pending: false });
  });
});

describe('legacy url.* official Market skill identifier split', () => {
  const legacyInstalledRow = {
    description: 'Configure agent memory',
    id: 'skill_legacy_market_1',
    identifier: 'url.market.lobehub.com.api.v1.skills.openclaw-skills-memory-setup.download',
    manifest: {
      name: 'openclaw-skills-memory-setup',
      sourceUrl: 'https://market.lobehub.com/api/v1/skills/openclaw-skills-memory-setup/download',
    },
    name: 'Memory Setup',
    source: 'market' as const,
  } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.toolState.agentSkillListMap = {
      [AGENT_SKILL_LIST_KEY]: [legacyInstalledRow],
    };
  });

  it('keeps the persisted DB url.* identifier for assistant counts/assignment while using the catalog slug for Market lookup and navigation', () => {
    const summary = toInstalledSkillSummary(legacyInstalledRow);
    expect(summary).toEqual({
      description: 'Configure agent memory',
      identifier: 'url.market.lobehub.com.api.v1.skills.openclaw-skills-memory-setup.download',
      marketIdentifier: 'openclaw-skills-memory-setup',
      name: 'Memory Setup',
    });

    const matchedRow = findInstalledMarketSkill(
      [legacyInstalledRow],
      summary.marketIdentifier ?? summary.identifier,
    );
    expect(matchedRow?.identifier).toBe(
      'url.market.lobehub.com.api.v1.skills.openclaw-skills-memory-setup.download',
    );

    const { result } = renderHook(() => useMarketSkillInstall('openclaw-skills-memory-setup'));
    expect(result.current.installed).toBe(true);
  });
});
