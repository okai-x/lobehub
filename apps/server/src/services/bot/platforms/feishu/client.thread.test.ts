// @vitest-environment node
import type * as FeishuAdapterModule from '@lobechat/chat-adapter-feishu';
import { LarkApiError } from '@lobechat/chat-adapter-feishu';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSendMessage = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ messageId: 'om_sent', raw: {} }),
);
const mockEditMessage = vi.hoisted(() => vi.fn().mockResolvedValue({ raw: {} }));
const mockDeleteMessage = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockReplyMessage = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ messageId: 'om_reply', raw: {} }),
);
const mockReplyMessageWithMsgType = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ messageId: 'om_media_reply', raw: {} }),
);
const mockSendMessageWithMsgType = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ messageId: 'om_media_flat', raw: {} }),
);
const mockListMessages = vi.hoisted(() => vi.fn().mockResolvedValue({ hasMore: false, items: [] }));
const mockUploadImage = vi.hoisted(() => vi.fn().mockResolvedValue({ image_key: 'img_1' }));
const mockUploadFile = vi.hoisted(() => vi.fn().mockResolvedValue({ file_key: 'file_1' }));

vi.mock('@lobechat/chat-adapter-feishu', async (importOriginal) => ({
  ...(await importOriginal<typeof FeishuAdapterModule>()),
  LarkApiClient: vi.fn().mockImplementation(function () {
    return {
      deleteMessage: mockDeleteMessage,
      editMessage: mockEditMessage,
      listMessages: mockListMessages,
      replyMessage: mockReplyMessage,
      replyMessageWithMsgType: mockReplyMessageWithMsgType,
      sendMessage: mockSendMessage,
      sendMessageWithMsgType: mockSendMessageWithMsgType,
      uploadFile: mockUploadFile,
      uploadImage: mockUploadImage,
    };
  }),
}));

vi.mock('@/server/modules/AgentRuntime/redis', () => ({
  getAgentRuntimeRedisClient: () => null,
}));

vi.mock('@/server/services/gateway/runtimeStatus', () => ({
  BOT_RUNTIME_STATUSES: {
    connected: 'connected',
    disconnected: 'disconnected',
    failed: 'failed',
    starting: 'starting',
  },
  getRuntimeStatusErrorMessage: (e: any) => String(e?.message ?? e),
  updateBotRuntimeStatus: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./gateway', () => ({
  FeishuWSConnection: vi.fn().mockImplementation(function () {
    return { close: vi.fn(), start: vi.fn().mockResolvedValue(undefined) };
  }),
}));

const { FeishuClientFactory } = await import('./client');

const createClient = (
  connectionMode: 'webhook' | 'websocket' = 'webhook',
  platform: 'feishu' | 'lark' = 'feishu',
) =>
  new FeishuClientFactory().createClient(
    {
      applicationId: 'cli_test_app',
      credentials: { appSecret: 'sec' },
      platform,
      settings: { connectionMode },
    },
    { appUrl: 'https://example.com' },
  );

const pngAttachment = {
  data: Buffer.from('png-bytes').toString('base64'),
  mimeType: 'image/png',
  name: 'chart.png',
  type: 'image' as const,
};

describe('FeishuClient thread isolation & idle expiry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['webhook', 'websocket'] as const)(
    'shouldExpireIdleTopic returns true for flat chats and false for omt_xxx threads (%s)',
    (mode) => {
      const client = createClient(mode);

      expect(client.shouldExpireIdleTopic?.('feishu:group:oc_1')).toBe(true);
      expect(client.shouldExpireIdleTopic?.('feishu:p2p:oc_dm')).toBe(true);
      expect(client.shouldExpireIdleTopic?.('feishu:oc_legacy')).toBe(true);
      expect(client.shouldExpireIdleTopic?.('feishu:group:oc_1:thread:omt_1:om_root')).toBe(false);
      expect(client.shouldExpireIdleTopic?.('feishu:group:oc_1:thread:omt_1')).toBe(false);

      expect(client.extractChatId('feishu:group:oc_1:thread:omt_1:om_root')).toBe('oc_1');
    },
  );

  it('routes thread createMessage (text + attachments) via reply_in_thread preferring triggerMessageId with 230110 fallback', async () => {
    const client = createClient('webhook');
    const messenger = client.getMessenger('feishu:group:oc_1:thread:omt_1:om_root', {
      triggerMessageId: 'om_trigger',
    });

    const recalledErr = new LarkApiError('Lark API failed: 230110 recalled', {
      code: 230_110,
      httpStatus: 400,
    });
    mockReplyMessage
      .mockRejectedValueOnce(recalledErr)
      .mockResolvedValueOnce({ messageId: 'om_ok', raw: {} });
    mockReplyMessageWithMsgType
      .mockRejectedValueOnce(recalledErr)
      .mockResolvedValueOnce({ messageId: 'om_media_ok', raw: {} });

    await messenger.createMessage({
      attachments: [pngAttachment],
      content: 'thread reply',
    });

    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockSendMessageWithMsgType).not.toHaveBeenCalled();
    expect(mockReplyMessage).toHaveBeenNthCalledWith(1, 'om_trigger', 'thread reply', {
      replyInThread: true,
    });
    expect(mockReplyMessage).toHaveBeenNthCalledWith(2, 'om_root', 'thread reply', {
      replyInThread: true,
    });
    expect(mockReplyMessageWithMsgType).toHaveBeenNthCalledWith(
      1,
      'om_trigger',
      'image',
      JSON.stringify({ image_key: 'img_1' }),
      { replyInThread: true },
    );
    expect(mockReplyMessageWithMsgType).toHaveBeenNthCalledWith(
      2,
      'om_root',
      'image',
      JSON.stringify({ image_key: 'img_1' }),
      { replyInThread: true },
    );
  });

  it('delivers attachments in editMessage for single-chunk completions without leaking out of omt_xxx', async () => {
    const client = createClient('websocket');
    const messenger = client.getMessenger('feishu:group:oc_1:thread:omt_1:om_root', {
      triggerMessageId: 'om_trigger',
    });

    await messenger.editMessage('om_progress', {
      attachments: [pngAttachment],
      content: 'Final answer with chart',
    });

    expect(mockEditMessage).toHaveBeenCalledWith('om_progress', 'Final answer with chart');
    expect(mockSendMessageWithMsgType).not.toHaveBeenCalled();
    expect(mockReplyMessageWithMsgType).toHaveBeenCalledWith(
      'om_trigger',
      'image',
      JSON.stringify({ image_key: 'img_1' }),
      { replyInThread: true },
    );
  });

  it('removes placeholder and delivers attachments when single-chunk editMessage has empty text', async () => {
    const client = createClient('webhook');
    const messenger = client.getMessenger('feishu:group:oc_1:thread:omt_1:om_root');

    await messenger.editMessage('om_progress', {
      attachments: [pngAttachment],
      content: '',
    });

    expect(mockEditMessage).not.toHaveBeenCalled();
    expect(mockDeleteMessage).toHaveBeenCalledWith('om_progress');
    expect(mockReplyMessageWithMsgType).toHaveBeenCalledWith(
      'om_root',
      'image',
      JSON.stringify({ image_key: 'img_1' }),
      { replyInThread: true },
    );
  });

  it('does not upload attachments if editMessage fails so caller fallback to createMessage avoids duplicates', async () => {
    mockEditMessage.mockRejectedValueOnce(new Error('edit rejected'));
    const client = createClient('webhook');
    const messenger = client.getMessenger('feishu:group:oc_1:thread:omt_1:om_root');

    await expect(
      messenger.editMessage('om_progress', {
        attachments: [pngAttachment],
        content: 'Final answer',
      }),
    ).rejects.toThrow('edit rejected');

    expect(mockUploadImage).not.toHaveBeenCalled();
    expect(mockReplyMessageWithMsgType).not.toHaveBeenCalled();
  });

  it('resolves live message via listMessages for 5-segment rootless threads (text + attachments) and never calls sendMessage(chat_id)', async () => {
    mockListMessages.mockResolvedValueOnce({
      hasMore: false,
      items: [
        { deleted: true, message_id: 'om_deleted' },
        { deleted: false, message_id: 'om_live' },
      ],
    });
    const client = createClient('webhook');
    const messenger = client.getMessenger('feishu:group:oc_1:thread:omt_1');

    await messenger.createMessage({
      attachments: [pngAttachment],
      content: 'rootless thread reply',
    });

    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockSendMessageWithMsgType).not.toHaveBeenCalled();
    expect(mockListMessages).toHaveBeenCalledWith('omt_1', {
      containerIdType: 'thread',
      pageSize: 20,
      sortType: 'ByCreateTimeDesc',
    });
    expect(mockReplyMessage).toHaveBeenCalledWith('om_live', 'rootless thread reply', {
      replyInThread: true,
    });
    expect(mockReplyMessageWithMsgType).toHaveBeenCalledWith(
      'om_live',
      'image',
      JSON.stringify({ image_key: 'img_1' }),
      { replyInThread: true },
    );
  });

  it('throws and never calls sendMessage(chat_id) for 5-segment rootless threads when listMessages returns only deleted/empty items', async () => {
    mockListMessages.mockResolvedValue({
      hasMore: false,
      items: [{ deleted: true, message_id: 'om_deleted' }],
    });
    const client = createClient('webhook');
    const messenger = client.getMessenger('feishu:group:oc_1:thread:omt_1');

    await expect(messenger.createMessage('text into empty thread')).rejects.toThrow(
      'Cannot post to Lark thread omt_1: no active reply target message found',
    );
    await expect(
      messenger.createMessage({ attachments: [pngAttachment], content: '' }),
    ).rejects.toThrow('Cannot post to Lark thread omt_1: no active reply target message found');
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockSendMessageWithMsgType).not.toHaveBeenCalled();
    expect(mockUploadImage).not.toHaveBeenCalled();
  });

  it('strips :replay: suffix from triggerMessageId before replying in thread', async () => {
    const client = createClient('webhook');
    const messenger = client.getMessenger('feishu:group:oc_1:thread:omt_1:om_root', {
      triggerMessageId: 'om_real_9:replay:1700000000:0',
    });

    await messenger.createMessage({
      attachments: [pngAttachment],
      content: 'deferred reply',
    });

    expect(mockReplyMessage).toHaveBeenCalledWith('om_real_9', 'deferred reply', {
      replyInThread: true,
    });
    expect(mockReplyMessageWithMsgType).toHaveBeenCalledWith(
      'om_real_9',
      'image',
      JSON.stringify({ image_key: 'img_1' }),
      { replyInThread: true },
    );
  });

  it('preserves placeholder and rejects when attachment-only editMessage or createMessage delivers zero attachments', async () => {
    mockUploadImage.mockRejectedValue(new Error('upload 500'));
    const client = createClient('webhook');
    const messenger = client.getMessenger('feishu:group:oc_1:thread:omt_1:om_root');

    await expect(
      messenger.editMessage('om_progress', {
        attachments: [pngAttachment],
        content: '',
      }),
    ).rejects.toThrow('Failed to deliver 1 attachment(s)');
    expect(mockDeleteMessage).not.toHaveBeenCalled();

    await expect(
      messenger.createMessage({
        attachments: [pngAttachment],
        content: '',
      }),
    ).rejects.toThrow('Failed to deliver 1 attachment(s)');
  });

  it('deletes placeholder AFTER delivery and resolves when attachment-only editMessage partially succeeds (1 of 2)', async () => {
    const order: string[] = [];
    mockUploadImage
      .mockRejectedValueOnce(new Error('upload failed'))
      .mockResolvedValueOnce({ image_key: 'img_2' });
    mockReplyMessageWithMsgType.mockImplementationOnce(async () => {
      order.push('deliver');
      return { messageId: 'om_media_2', raw: {} };
    });
    mockDeleteMessage.mockImplementationOnce(async () => {
      order.push('delete');
    });

    const client = createClient('webhook');
    const messenger = client.getMessenger('feishu:group:oc_1:thread:omt_1:om_root');

    await expect(
      messenger.editMessage('om_progress', {
        attachments: [
          { ...pngAttachment, name: 'first.png' },
          { ...pngAttachment, name: 'second.png' },
        ],
        content: '',
      }),
    ).resolves.toEqual({ messageId: 'om_media_2', messageIds: ['om_media_2'] });

    expect(order).toEqual(['deliver', 'delete']);
    expect(mockDeleteMessage).toHaveBeenCalledWith('om_progress');
    expect(mockReplyMessageWithMsgType).toHaveBeenCalledTimes(1);
  });

  it('wires fetchConversationContext on both webhook and websocket clients (skipping P2P DMs)', async () => {
    for (const mode of ['webhook', 'websocket'] as const) {
      const client = createClient(mode);
      expect(typeof client.fetchConversationContext).toBe('function');
      const result = await client.fetchConversationContext!({
        excludedMessageIds: new Set(),
        platformThreadId: 'feishu:p2p:oc_dm_1',
        upToTimestampMs: 1_700_000_000_000,
      });
      expect(result).toEqual({ hasHistoryAccess: true });
    }
  });
});
