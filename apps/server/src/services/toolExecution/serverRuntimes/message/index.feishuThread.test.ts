// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ToolExecutionContext } from '../../types';

const mocks = vi.hoisted(() => ({
  createMessageServiceForCredentials: vi.fn(),
  findEnabledByApplicationId: vi.fn(),
  findTopicById: vi.fn(),
  readMessages: vi.fn().mockResolvedValue({
    channelId: 'oc_1',
    hasMore: false,
    messages: [],
    platform: 'feishu',
    totalFetched: 0,
  }),
  resolveMessengerKeyTarget: vi.fn(),
}));

vi.mock('@/database/models/agentBotProvider', () => ({
  AgentBotProviderModel: vi.fn().mockImplementation(function () {
    return {
      findEnabledByApplicationId: mocks.findEnabledByApplicationId,
    };
  }),
}));
vi.mock('@/database/models/topic', () => ({
  TopicModel: vi.fn().mockImplementation(function () {
    return { findById: mocks.findTopicById };
  }),
}));
vi.mock('@/business/server/bot/featureAccess', () => ({
  assertBotFeatureAccess: vi.fn().mockResolvedValue(undefined),
  BotFeatureAccessError: class extends Error {},
}));
vi.mock('@/server/modules/KeyVaultsEncrypt', () => ({
  KeyVaultsGateKeeper: { initWithEnvKey: vi.fn().mockResolvedValue({}) },
}));
vi.mock('@/server/modules/AgentRuntime/redis', () => ({ getAgentRuntimeRedisClient: () => null }));
vi.mock('@/server/services/bot/messageTarget', () => ({
  createMessageServiceForCredentials: mocks.createMessageServiceForCredentials,
  resolveBotMessageTarget: vi.fn(),
  resolveMessengerInstallTarget: vi.fn(),
  resolveMessengerKeyTarget: mocks.resolveMessengerKeyTarget,
}));
vi.mock('@/server/services/bot/agentBotProviderSettings', () => ({
  assertBotAccessSettings: vi.fn(),
  assertWatchKeywordsWritable: vi.fn(),
  invalidateBotAfterUpdate: vi.fn(),
  mergeBotSettingsForCreate: vi.fn(),
  mergeBotSettingsForPersist: vi.fn(),
  mergeBotSettingsPatch: vi.fn(),
}));
vi.mock('@/server/services/gateway', () => ({
  GatewayService: vi.fn(),
}));
vi.mock('@/server/services/messenger', () => ({
  getMessengerRouter: () => ({ invalidateBot: vi.fn() }),
  messengerPlatformRegistry: { listSerializedPlatforms: vi.fn(() => []) },
}));
vi.mock('@/server/services/messenger/push', () => ({ sendMessengerPush: vi.fn() }));

const { messageRuntime } = await import('./index');

describe('messageRuntime inbound Feishu thread binding', () => {
  const threadId = 'feishu:group:oc_1:thread:omt_1:om_root';

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createMessageServiceForCredentials.mockReturnValue({
      readMessages: mocks.readMessages,
    });
  });

  it('passes inboundBotContext.platformThreadId as boundPlatformThreadId for per-agent Feishu bots', async () => {
    mocks.findTopicById.mockResolvedValue({
      metadata: {
        bot: {
          applicationId: 'cli_feishu_1',
          platform: 'feishu',
          platformThreadId: threadId,
        },
      },
    });
    mocks.findEnabledByApplicationId.mockResolvedValue({
      agentId: 'agent-1',
      applicationId: 'cli_feishu_1',
      credentials: { appSecret: 'sec' },
      enabled: true,
      platform: 'feishu',
      workspaceId: 'ws-1',
    });

    const runtime = await messageRuntime.factory({
      agentId: 'agent-1',
      serverDB: {} as any,
      toolManifestMap: {},
      topicId: 'topic-1',
      userId: 'user-1',
      workspaceId: 'ws-1',
    } satisfies ToolExecutionContext);

    await runtime.readMessages({ channelId: 'oc_1', platform: 'feishu' });

    expect(mocks.createMessageServiceForCredentials).toHaveBeenCalledWith(
      'feishu',
      'cli_feishu_1',
      { appSecret: 'sec' },
      expect.objectContaining({
        applicationId: 'cli_feishu_1',
        boundPlatformThreadId: threadId,
      }),
    );
  });
});
