// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MARKET_AUTH_REQUIRED_TOOL_MESSAGE } from '@/server/services/market/authRequired';

import { skillStoreRuntime } from '../skillStore';

const mocks = vi.hoisted(() => ({
  getSkillDownloadUrl: vi.fn(),
  importFromUrl: vi.fn(),
  searchSkill: vi.fn(),
}));

vi.mock('@/database/models/user', () => ({
  UserModel: vi.fn(function () {
    return { getUserSettings: async () => ({ market: { accessToken: 'market-token' } }) };
  }),
}));

vi.mock('@/server/services/market', () => ({
  MarketService: vi.fn(function () {
    return { getSkillDownloadUrl: mocks.getSkillDownloadUrl, searchSkill: mocks.searchSkill };
  }),
}));

vi.mock('@/server/services/skill/importer', () => ({
  SkillImporter: vi.fn(function () {
    return { importFromUrl: mocks.importFromUrl };
  }),
}));

vi.mock('@/server/services/agentSignal/procedure', () => ({
  emitToolOutcomeSafely: vi.fn(),
  resolveToolOutcomeScope: vi.fn(() => ({ scope: 'user', scopeKey: 'user-1' })),
}));

vi.mock('@/server/services/agentSignal/store/adapters/redis/policyStateStore', () => ({
  redisPolicyStateStore: {},
}));

const createRuntime = () =>
  skillStoreRuntime.factory({ serverDB: {} as never, toolManifestMap: {}, userId: 'user-1' });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSkillDownloadUrl.mockReturnValue('https://market.example.com/skills/pptx.zip');
});

describe('skill store runtime — Market authorization failures', () => {
  // The model used to read `Failed to search skills: unauthorized` and tell the
  // user their LobeHub login expired; it must be told to reconnect Market instead.
  it('tells the model to reconnect Market when the search is unauthorized', async () => {
    mocks.searchSkill.mockRejectedValue(new Error('unauthorized'));
    const runtime = await createRuntime();

    const result = await runtime.searchSkill({ query: 'pptx' });

    expect(result).toEqual({ content: MARKET_AUTH_REQUIRED_TOOL_MESSAGE, success: false });
  });

  it('tells the model to reconnect Market when a market import is unauthorized', async () => {
    mocks.importFromUrl.mockRejectedValue(new Error('Download failed: 401 Unauthorized'));
    const runtime = await createRuntime();

    const result = await runtime.importFromMarket({ identifier: 'pptx' });

    expect(result).toEqual({ content: MARKET_AUTH_REQUIRED_TOOL_MESSAGE, success: false });
  });

  it('keeps reporting other Market failures as they are', async () => {
    mocks.searchSkill.mockRejectedValue(new Error('Market is down'));
    const runtime = await createRuntime();

    const result = await runtime.searchSkill({ query: 'pptx' });

    expect(result).toEqual({ content: 'Failed to search skills: Market is down', success: false });
  });
});
