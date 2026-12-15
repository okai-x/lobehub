import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getAgentGroupList: vi.fn(),
  getSkillCategories: vi.fn(),
  getSkillComments: vi.fn(),
  getSkillDetail: vi.fn(),
  getSkillList: vi.fn(),
  getSkillRatingDistribution: vi.fn(),
}));

vi.mock('@/libs/trpc/client', () => ({
  lambdaClient: {
    market: {
      agentGroup: {
        getAgentGroupList: { query: mocks.getAgentGroupList },
      },
      skill: {
        getSkillCategories: { query: mocks.getSkillCategories },
        getSkillComments: { query: mocks.getSkillComments },
        getSkillDetail: { query: mocks.getSkillDetail },
        getSkillList: { query: mocks.getSkillList },
        getSkillRatingDistribution: { query: mocks.getSkillRatingDistribution },
      },
    },
  },
}));

vi.mock('@/store/global/helpers', () => ({
  globalHelpers: {
    getCurrentLanguage: () => 'en-US',
  },
}));

vi.mock('@/store/user', () => ({
  useUserStore: { getState: () => ({}) },
}));

vi.mock('@/store/user/selectors', () => ({
  userGeneralSettingsSelectors: { telemetry: () => false },
}));

const { discoverService } = await import('./discover');

describe('DiscoverService skill methods inject Market M2M token', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('calls safeInjectMPToken before each lambdaClient.market.skill query', async () => {
    const callOrder: string[] = [];
    const injectSpy = vi
      .spyOn(discoverService, 'safeInjectMPToken')
      .mockImplementation(async () => {
        callOrder.push('inject');
      });

    mocks.getSkillCategories.mockImplementation(async () => {
      callOrder.push('getSkillCategories');
      return [];
    });
    mocks.getSkillComments.mockImplementation(async () => {
      callOrder.push('getSkillComments');
      return { currentPage: 1, items: [], pageSize: 10, totalCount: 0, totalPages: 0 };
    });
    mocks.getSkillDetail.mockImplementation(async () => {
      callOrder.push('getSkillDetail');
      return { identifier: 'foo', name: 'Foo' };
    });
    mocks.getSkillList.mockImplementation(async () => {
      callOrder.push('getSkillList');
      return { currentPage: 1, items: [], pageSize: 20, totalCount: 0, totalPages: 0 };
    });
    mocks.getSkillRatingDistribution.mockImplementation(async () => {
      callOrder.push('getSkillRatingDistribution');
      return { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, totalCount: 0 };
    });

    await discoverService.getSkillCategories();
    await discoverService.getSkillComments({ identifier: 'foo' });
    await discoverService.getSkillDetail({ identifier: 'foo' });
    await discoverService.getSkillList({ page: 1 });
    await discoverService.getSkillRatingDistribution('foo');

    expect(injectSpy).toHaveBeenCalledTimes(5);
    expect(callOrder).toEqual([
      'inject',
      'getSkillCategories',
      'inject',
      'getSkillComments',
      'inject',
      'getSkillDetail',
      'inject',
      'getSkillList',
      'inject',
      'getSkillRatingDistribution',
    ]);
  });
});

describe('DiscoverService group agent list injects Market M2M token', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('calls safeInjectMPToken before lambdaClient.market.agentGroup.getAgentGroupList', async () => {
    const callOrder: string[] = [];
    vi.spyOn(discoverService, 'safeInjectMPToken').mockImplementation(async () => {
      callOrder.push('inject');
    });
    mocks.getAgentGroupList.mockImplementation(async () => {
      callOrder.push('getAgentGroupList');
      return { currentPage: 1, items: [], pageSize: 20, totalCount: 0, totalPages: 0 };
    });

    await discoverService.getGroupAgentList({ page: 1 });

    expect(callOrder).toEqual(['inject', 'getAgentGroupList']);
  });
});
