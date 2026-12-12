// @vitest-environment node
import type * as FeishuAdapterModule from '@lobechat/chat-adapter-feishu';
import { LarkApiError } from '@lobechat/chat-adapter-feishu';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockDeleteMessage = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockEditMessage = vi.hoisted(() => vi.fn().mockResolvedValue({ raw: {} }));
const mockSendMessage = vi.hoisted(() => vi.fn().mockResolvedValue({ messageId: 'om_s', raw: {} }));
const mockReplyMessage = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ messageId: 'om_r', raw: {} }),
);
const mockReplyMessageWithMsgType = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ messageId: 'om_mr', raw: {} }),
);
const mockSendMessageWithMsgType = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ messageId: 'om_ms', raw: {} }),
);
const mockUploadImage = vi.hoisted(() => vi.fn().mockResolvedValue({ image_key: 'img_cb' }));
const mockRecordDeliveredBotMessageIds = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('@lobechat/chat-adapter-feishu', async (importOriginal) => ({
  ...(await importOriginal<typeof FeishuAdapterModule>()),
  LarkApiClient: vi.fn().mockImplementation(function () {
    return {
      deleteMessage: mockDeleteMessage,
      editMessage: mockEditMessage,
      replyMessage: mockReplyMessage,
      replyMessageWithMsgType: mockReplyMessageWithMsgType,
      sendMessage: mockSendMessage,
      sendMessageWithMsgType: mockSendMessageWithMsgType,
      uploadImage: mockUploadImage,
    };
  }),
}));

vi.mock('@/database/models/agentBotProvider', () => ({
  AgentBotProviderModel: {
    findByPlatformAndAppId: vi.fn().mockResolvedValue({
      credentials: JSON.stringify({ appSecret: 'sec' }),
      id: 'conn-1',
      settings: { reactionMode: 'none' },
      userId: 'user-1',
    }),
    touchActivity: vi.fn().mockResolvedValue(true),
  },
}));
vi.mock('@/database/models/message', () => ({
  MessageModel: vi.fn().mockImplementation(function () {
    return { recordDeliveredBotMessageIds: mockRecordDeliveredBotMessageIds };
  }),
}));
vi.mock('@/database/models/topic', () => ({
  TopicModel: vi.fn().mockImplementation(function () {
    return { findById: vi.fn().mockResolvedValue({ title: 'Existing' }), update: vi.fn() };
  }),
}));
vi.mock('@/server/modules/KeyVaultsEncrypt', () => ({
  KeyVaultsGateKeeper: {
    initWithEnvKey: vi.fn().mockResolvedValue({
      decrypt: vi.fn().mockResolvedValue({ plaintext: JSON.stringify({ appSecret: 'sec' }) }),
    }),
  },
}));
vi.mock('@/server/modules/AgentRuntime/redis', () => ({
  getAgentRuntimeRedisClient: vi.fn().mockReturnValue(null),
}));
vi.mock('../AgentBridgeService', () => ({
  AgentBridgeService: {
    clearActiveThread: vi.fn(),
    getActiveOperationId: vi.fn().mockReturnValue('op-1'),
  },
}));
vi.mock('../BotMessageRouter', () => ({
  getBotMessageRouter: () => ({ replayDeferredMessages: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('@/server/services/messenger/MessengerRouter', () => ({
  getMessengerRouter: () => ({ replayDeferredMessages: vi.fn().mockResolvedValue(undefined) }),
}));
vi.mock('@/server/services/gateway/MessageGatewayClient', () => ({
  getMessageGatewayClient: vi.fn().mockReturnValue({ isEnabled: false }),
}));
vi.mock('@/server/services/systemAgent', () => ({
  SystemAgentService: vi.fn().mockImplementation(function () {
    return { generateTopicTitle: vi.fn() };
  }),
}));
vi.mock('@/server/services/messenger/installations', () => ({
  getInstallationStore: vi.fn(),
  messengerConnectionIdForUser: vi.fn(),
}));
vi.mock('@/server/services/messenger/platforms', () => ({
  messengerPlatformRegistry: { createBinder: vi.fn(), getPlatform: vi.fn() },
}));
vi.mock('../noReplyLabel', () => ({ recordNoReplyLabel: vi.fn() }));
vi.mock('../wake/scheduler', async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  recordWakeRunOutcome: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../platforms/feishu/gateway', () => ({
  FeishuWSConnection: vi.fn().mockImplementation(function () {
    return { close: vi.fn(), start: vi.fn().mockResolvedValue(undefined) };
  }),
}));

const { FeishuClientFactory } = await import('../platforms/feishu/client');
const { platformRegistry } = await import('../platforms');
const { BotCallbackService } = await import('../BotCallbackService');

describe('BotCallbackService Feishu thread & single-chunk attachment delivery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(platformRegistry, 'getPlatform').mockReturnValue({
      clientFactory: new FeishuClientFactory(),
      connectionMode: 'webhook',
      id: 'feishu',
      name: 'Feishu',
      schema: [],
      supportsMessageEdit: true,
    } as any);
  });

  it('edits progress message AND delivers single-chunk attachments into omt_xxx thread with 230110 fallback', async () => {
    mockReplyMessageWithMsgType
      .mockRejectedValueOnce(
        new LarkApiError('230110 recalled', { code: 230_110, httpStatus: 400 }),
      )
      .mockResolvedValueOnce({ messageId: 'om_img_sent', raw: {} });

    const service = new BotCallbackService({} as any);
    await service.handleCallback({
      applicationId: 'cli_app_1',
      attachments: [
        {
          data: Buffer.from('png').toString('base64'),
          mimeType: 'image/png',
          name: 'result.png',
          type: 'image',
        },
      ],
      lastAssistantContent: 'Done! See attached chart.',
      operationId: 'op-1',
      platformThreadId: 'feishu:group:oc_1:thread:omt_1:om_root',
      progressMessageId: 'om_thinking',
      reason: 'done',
      topicId: 'topic-1',
      type: 'completion',
      userId: 'user-1',
      userMessageId: 'om_trigger',
      userPrompt: 'render chart',
    });

    expect(mockEditMessage).toHaveBeenCalledWith('om_thinking', 'Done! See attached chart.');
    expect(mockSendMessageWithMsgType).not.toHaveBeenCalled();
    expect(mockReplyMessageWithMsgType).toHaveBeenNthCalledWith(
      1,
      'om_trigger',
      'image',
      JSON.stringify({ image_key: 'img_cb' }),
      { replyInThread: true },
    );
    expect(mockReplyMessageWithMsgType).toHaveBeenNthCalledWith(
      2,
      'om_root',
      'image',
      JSON.stringify({ image_key: 'img_cb' }),
      { replyInThread: true },
    );
  });

  it('strips :replay: suffix from deferred userMessageId before targeting Lark reply_in_thread', async () => {
    const service = new BotCallbackService({} as any);
    await service.handleCallback({
      applicationId: 'cli_app_1',
      attachments: [
        {
          data: Buffer.from('png').toString('base64'),
          mimeType: 'image/png',
          name: 'deferred.png',
          type: 'image',
        },
      ],
      lastAssistantContent: 'Deferred completion',
      operationId: 'op-replay',
      platformThreadId: 'feishu:group:oc_1:thread:omt_1:om_root',
      progressMessageId: '',
      reason: 'done',
      topicId: 'topic-1',
      type: 'completion',
      userId: 'user-1',
      userMessageId: 'om_real_9:replay:1700000000:0',
      userPrompt: 'follow up',
    });

    expect(mockReplyMessage).toHaveBeenCalledWith('om_real_9', 'Deferred completion', {
      replyInThread: true,
    });
    expect(mockReplyMessageWithMsgType).toHaveBeenCalledWith(
      'om_real_9',
      'image',
      JSON.stringify({ image_key: 'img_cb' }),
      { replyInThread: true },
    );
  });

  it('preserves placeholder when attachment-only completion delivers zero attachments across edit and create fallback', async () => {
    mockUploadImage.mockRejectedValue(new Error('feishu upload down'));

    const service = new BotCallbackService({} as any);
    await service.handleCallback({
      applicationId: 'cli_app_1',
      attachments: [
        {
          data: Buffer.from('png').toString('base64'),
          mimeType: 'image/png',
          name: 'only.png',
          type: 'image',
        },
      ],
      lastAssistantContent: '',
      operationId: 'op-fail',
      platformThreadId: 'feishu:group:oc_1:thread:omt_1:om_root',
      progressMessageId: 'om_thinking',
      reason: 'done',
      topicId: 'topic-1',
      type: 'completion',
      userId: 'user-1',
      userMessageId: 'om_trigger',
      userPrompt: 'render image',
    });

    expect(mockDeleteMessage).not.toHaveBeenCalled();
    expect(mockReplyMessageWithMsgType).not.toHaveBeenCalled();
  });

  it('deletes placeholder and avoids createMessage duplicate retries on partial attachment-only success (1 of 2)', async () => {
    mockUploadImage
      .mockRejectedValueOnce(new Error('first failed'))
      .mockResolvedValueOnce({ image_key: 'img_ok_2' });

    const service = new BotCallbackService({} as any);
    await service.handleCallback({
      applicationId: 'cli_app_1',
      attachments: [
        {
          data: Buffer.from('png1').toString('base64'),
          mimeType: 'image/png',
          name: 'first.png',
          type: 'image',
        },
        {
          data: Buffer.from('png2').toString('base64'),
          mimeType: 'image/png',
          name: 'second.png',
          type: 'image',
        },
      ],
      lastAssistantContent: '',
      operationId: 'op-partial',
      platformThreadId: 'feishu:group:oc_1:thread:omt_1:om_root',
      progressMessageId: 'om_thinking',
      reason: 'done',
      topicId: 'topic-1',
      type: 'completion',
      userId: 'user-1',
      userMessageId: 'om_trigger',
      userPrompt: 'render images',
    });

    expect(mockDeleteMessage).toHaveBeenCalledWith('om_thinking');
    // Partial success resolves editMessage cleanly so createMessage fallback never re-uploads.
    expect(mockUploadImage).toHaveBeenCalledTimes(2);
    expect(mockReplyMessageWithMsgType).toHaveBeenCalledTimes(1);
  });

  it('cleans up obsolete placeholder when attachment-only editMessage fails and createMessage fallback succeeds', async () => {
    mockUploadImage
      .mockRejectedValueOnce(new Error('transient upload failure'))
      .mockResolvedValueOnce({ image_key: 'img_retry_ok' });

    const service = new BotCallbackService({} as any);
    await service.handleCallback({
      applicationId: 'cli_app_1',
      attachments: [
        {
          data: Buffer.from('png').toString('base64'),
          mimeType: 'image/png',
          name: 'retry.png',
          type: 'image',
        },
      ],
      lastAssistantContent: '',
      operationId: 'op-retry-cleanup',
      platformThreadId: 'feishu:group:oc_1:thread:omt_1:om_root',
      progressMessageId: 'om_thinking',
      reason: 'done',
      topicId: 'topic-1',
      type: 'completion',
      userId: 'user-1',
      userMessageId: 'om_trigger',
      userPrompt: 'render image',
    });

    expect(mockUploadImage).toHaveBeenCalledTimes(2);
    expect(mockReplyMessageWithMsgType).toHaveBeenCalledTimes(1);
    expect(mockReplyMessageWithMsgType).toHaveBeenCalledWith(
      'om_trigger',
      'image',
      JSON.stringify({ image_key: 'img_retry_ok' }),
      { replyInThread: true },
    );
    expect(mockDeleteMessage).toHaveBeenCalledTimes(1);
    expect(mockDeleteMessage).toHaveBeenCalledWith('om_thinking');
  });

  it('stamps delivered createMessage platform message IDs onto the assistant row for exact self-reply deduplication', async () => {
    mockReplyMessage.mockResolvedValueOnce({ messageId: 'om_delivered_fresh_1', raw: {} });
    mockRecordDeliveredBotMessageIds.mockClear();

    const service = new BotCallbackService({} as any);
    await service.handleCallback({
      applicationId: 'cli_app_1',
      lastAssistantContent: 'Here is the answer',
      operationId: 'op-delivered-1',
      platformThreadId: 'feishu:group:oc_1:thread:omt_1:om_root',
      reason: 'done',
      topicId: 'topic-delivered',
      type: 'completion',
      userId: 'user-1',
      userMessageId: 'om_trigger',
      userPrompt: 'question',
    });

    expect(mockRecordDeliveredBotMessageIds).toHaveBeenCalledWith({
      messageIds: ['om_delivered_fresh_1'],
      operationId: 'op-delivered-1',
      topicId: 'topic-delivered',
    });
  });

  it('stamps progressMessageId when completion edits an existing placeholder in place', async () => {
    mockRecordDeliveredBotMessageIds.mockClear();

    const service = new BotCallbackService({} as any);
    await service.handleCallback({
      applicationId: 'cli_app_1',
      lastAssistantContent: 'Edited answer',
      operationId: 'op-edited-1',
      platformThreadId: 'feishu:group:oc_1',
      progressMessageId: 'om_placeholder_1',
      reason: 'done',
      topicId: 'topic-edited',
      type: 'completion',
      userId: 'user-1',
      userMessageId: 'om_trigger',
      userPrompt: 'question',
    });

    expect(mockRecordDeliveredBotMessageIds).toHaveBeenCalledWith({
      messageIds: ['om_placeholder_1'],
      operationId: 'op-edited-1',
      topicId: 'topic-edited',
    });
  });

  it('persists chunk-1 delivered message ID in finally even when chunk 2 throws under strictDelivery', async () => {
    mockReplyMessage
      .mockResolvedValueOnce({ messageId: 'om_chunk_1', raw: {} })
      .mockRejectedValueOnce(new Error('rate limited on chunk 2'));
    mockRecordDeliveredBotMessageIds.mockClear();

    const longReply = `${'A'.repeat(2500)}\n\n${'B'.repeat(2500)}`;
    const service = new BotCallbackService({} as any);

    await expect(
      service.handleCallback(
        {
          applicationId: 'cli_app_1',
          lastAssistantContent: longReply,
          operationId: 'op-strict-partial',
          platformThreadId: 'feishu:group:oc_1:thread:omt_1:om_root',
          reason: 'done',
          topicId: 'topic-strict-partial',
          type: 'completion',
          userId: 'user-1',
          userMessageId: 'om_trigger',
          userPrompt: 'long answer',
        },
        { strictDelivery: true },
      ),
    ).rejects.toThrow('rate limited on chunk 2');

    expect(mockReplyMessage).toHaveBeenCalledTimes(2);
    expect(mockRecordDeliveredBotMessageIds).toHaveBeenCalledTimes(1);
    expect(mockRecordDeliveredBotMessageIds).toHaveBeenCalledWith({
      messageIds: ['om_chunk_1'],
      operationId: 'op-strict-partial',
      topicId: 'topic-strict-partial',
    });
  });

  it('skips recordDeliveredBotMessageIds for platforms without fetchConversationContext', async () => {
    mockRecordDeliveredBotMessageIds.mockClear();
    const createMessage = vi.fn().mockResolvedValue({ messageId: 'discord_msg_9' });
    vi.spyOn(platformRegistry, 'getPlatform').mockReturnValue({
      clientFactory: {
        createClient: () => ({
          applicationId: 'discord_app',
          getMessenger: () => ({
            createMessage,
            editMessage: vi.fn(),
          }),
          id: 'discord',
          platform: 'discord',
        }),
      },
      connectionMode: 'webhook',
      id: 'discord',
      name: 'Discord',
      schema: [],
      supportsMessageEdit: true,
    } as any);

    const service = new BotCallbackService({} as any);
    await service.handleCallback({
      applicationId: 'discord_app',
      lastAssistantContent: 'Hello from Discord',
      operationId: 'op-discord-cb',
      platformThreadId: 'discord:g1:c1',
      reason: 'done',
      topicId: 'topic-discord-cb',
      type: 'completion',
      userId: 'user-1',
      userMessageId: 'discord_user_msg',
      userPrompt: 'hi',
    });

    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(mockRecordDeliveredBotMessageIds).not.toHaveBeenCalled();
  });
});
