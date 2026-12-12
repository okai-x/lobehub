// @vitest-environment node
import { LarkApiError } from '@lobechat/chat-adapter-feishu';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { clearFeishuIdentityCaches } from './identityDirectory';
import { FeishuMessageService } from './service';

const pngAttachment = {
  data: Buffer.from('png-bytes').toString('base64'),
  mimeType: 'image/png',
  name: 'diagram.png',
  type: 'image' as const,
};

describe('FeishuMessageService thread isolation', () => {
  const boundThread = 'feishu:group:oc_group_1:thread:omt_topic_1:om_root_1';

  beforeEach(() => {
    clearFeishuIdentityCaches();
  });

  it('readMessages scopes bound oc_xxx, omt_xxx, and 6-segment IDs to container_id_type=thread without time bounds while resolving roster via chatId', async () => {
    const listMessages = vi.fn().mockResolvedValue({
      hasMore: false,
      items: [
        {
          body: { content: JSON.stringify({ text: 'thread update' }) },
          create_time: '1700000001000',
          message_id: 'om_2',
          msg_type: 'text',
          root_id: 'om_root_1',
          sender: { id: 'ou_alice', id_type: 'open_id', sender_type: 'user' },
          thread_id: 'omt_topic_1',
        },
      ],
    });
    const listChatMembers = vi.fn().mockResolvedValue({
      hasMore: false,
      items: [{ member_id: 'ou_alice', name: 'Alice' }],
    });

    const service = new FeishuMessageService({ listChatMembers, listMessages } as any, 'feishu', {
      applicationId: 'cli_app',
      boundPlatformThreadId: boundThread,
    });

    for (const channelId of ['oc_group_1', 'omt_topic_1', boundThread]) {
      const result = await service.readMessages({
        channelId,
        endTime: '1700009999',
        limit: 10,
        platform: 'feishu',
        startTime: '1700000000',
      });

      expect(listMessages).toHaveBeenLastCalledWith('omt_topic_1', {
        containerIdType: 'thread',
        pageSize: 50,
        pageToken: undefined,
        sortType: 'ByCreateTimeDesc',
      });
      expect(result.messages?.[0].author.name).toBe('Alice');
    }

    expect(listChatMembers).toHaveBeenCalledWith('oc_group_1', expect.anything());
  });

  it('readMessages honors startTime and endTime client-side on bound omt_xxx threads across pages and stops early', async () => {
    const msg = (id: string, createMs: number) => ({
      body: { content: JSON.stringify({ text: id }) },
      create_time: String(createMs),
      message_id: id,
      msg_type: 'text',
      root_id: 'om_root_1',
      sender: { id: 'ou_alice', id_type: 'open_id', sender_type: 'user' },
      thread_id: 'omt_topic_1',
    });

    const listMessages = vi
      .fn()
      .mockResolvedValueOnce({
        hasMore: true,
        items: [msg('om_too_new_1', 1_700_005_000_000), msg('om_in_window_2', 1_700_002_500_000)],
        pageToken: 'page_2',
      })
      .mockResolvedValueOnce({
        hasMore: true,
        items: [msg('om_in_window_1', 1_700_001_500_000), msg('om_too_old_1', 1_700_000_500_000)],
        pageToken: 'page_3',
      });

    const service = new FeishuMessageService({ listMessages } as any, 'feishu', {
      applicationId: 'cli_app',
      boundPlatformThreadId: boundThread,
    });

    const result = await service.readMessages({
      channelId: 'oc_group_1',
      endTime: '1700003000',
      limit: 10,
      platform: 'feishu',
      startTime: '1700001000',
    });

    // Wire calls must never carry startTime/endTime for containerIdType=thread.
    expect(listMessages).toHaveBeenCalledTimes(2);
    expect(listMessages).toHaveBeenNthCalledWith(1, 'omt_topic_1', {
      containerIdType: 'thread',
      pageSize: 50,
      pageToken: undefined,
      sortType: 'ByCreateTimeDesc',
    });
    expect(listMessages).toHaveBeenNthCalledWith(2, 'omt_topic_1', {
      containerIdType: 'thread',
      pageSize: 50,
      pageToken: 'page_2',
      sortType: 'ByCreateTimeDesc',
    });
    // Chronological oldest-first, filtered strictly to [startTime, endTime], stopped before page_3.
    expect(result.messages?.map((m) => m.id)).toEqual(['om_in_window_1', 'om_in_window_2']);
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeUndefined();
  });

  it('readMessages preserves mid-page continuation across 100 fixture messages without skipping any matches', async () => {
    // 100 messages: m_1 (1_700_000_001s) .. m_100 (1_700_000_100s), newest-first pages of 50.
    const allDesc = Array.from({ length: 100 }, (_, idx) => {
      const n = 100 - idx;
      return {
        body: { content: JSON.stringify({ text: `msg ${n}` }) },
        create_time: String((1_700_000_000 + n) * 1000),
        message_id: `om_${n}`,
        msg_type: 'text',
        root_id: 'om_root_1',
        sender: { id: 'ou_alice', id_type: 'open_id', sender_type: 'user' },
        thread_id: 'omt_topic_1',
      };
    });

    const listMessages = vi.fn().mockImplementation(async (_containerId, opts) => {
      if (!opts?.pageToken) {
        return { hasMore: true, items: allDesc.slice(0, 50), pageToken: 'tok_page_2' };
      }
      if (opts.pageToken === 'tok_page_2') {
        return { hasMore: false, items: allDesc.slice(50, 100), pageToken: undefined };
      }
      return { hasMore: false, items: [] };
    });

    const service = new FeishuMessageService({ listMessages } as any, 'feishu', {
      applicationId: 'cli_app',
      boundPlatformThreadId: boundThread,
    });

    // endTime excludes newest 10 (91..100), limit=50 spans page 1 (51..90) + first 10 of page 2 (41..50).
    const page1 = await service.readMessages({
      channelId: 'oc_group_1',
      endTime: '1700000090',
      limit: 50,
      platform: 'feishu',
    });

    expect(page1.messages?.map((m) => m.id)).toEqual(
      Array.from({ length: 50 }, (_, i) => `om_${41 + i}`),
    );
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe('feishu_page_offset:10:tok_page_2');

    // Continuation via `before` OR `cursor` must return remaining 1..40 with zero loss.
    const page2ViaBefore = await service.readMessages({
      before: page1.nextCursor,
      channelId: 'oc_group_1',
      endTime: '1700000090',
      limit: 50,
      platform: 'feishu',
    });
    expect(page2ViaBefore.messages?.map((m) => m.id)).toEqual(
      Array.from({ length: 40 }, (_, i) => `om_${1 + i}`),
    );
    expect(page2ViaBefore.hasMore).toBe(false);
    expect(page2ViaBefore.nextCursor).toBeUndefined();

    const page2ViaCursor = await service.readMessages({
      channelId: 'oc_group_1',
      cursor: page1.nextCursor,
      endTime: '1700000090',
      limit: 50,
      platform: 'feishu',
    });
    expect(page2ViaCursor.messages?.map((m) => m.id)).toEqual(
      Array.from({ length: 40 }, (_, i) => `om_${1 + i}`),
    );
    expect(page2ViaCursor.hasMore).toBe(false);
  });

  it('readMessages rejects invalid startTime or endTime on thread reads instead of widening to unrestricted history', async () => {
    const listMessages = vi.fn();
    const service = new FeishuMessageService({ listMessages } as any, 'feishu', {
      applicationId: 'cli_app',
      boundPlatformThreadId: boundThread,
    });

    await expect(
      service.readMessages({
        channelId: 'oc_group_1',
        platform: 'feishu',
        startTime: 'not-a-timestamp',
      }),
    ).rejects.toThrow('Invalid startTime');

    await expect(
      service.readMessages({
        channelId: 'oc_group_1',
        endTime: 'yesterday-ish',
        platform: 'feishu',
      }),
    ).rejects.toThrow('Invalid endTime');

    expect(listMessages).not.toHaveBeenCalled();
  });

  it('readMessages does not hijack a different flat chat ID when bound to a thread', async () => {
    const listMessages = vi.fn().mockResolvedValue({ hasMore: false, items: [] });
    const service = new FeishuMessageService({ listMessages } as any, 'feishu', {
      applicationId: 'cli_app',
      boundPlatformThreadId: boundThread,
    });

    await service.readMessages({
      channelId: 'oc_other_group',
      endTime: '1700009999',
      platform: 'feishu',
      startTime: '1700000000',
    });

    expect(listMessages).toHaveBeenCalledWith('oc_other_group', {
      endTime: '1700009999',
      pageSize: 50,
      pageToken: undefined,
      sortType: 'ByCreateTimeDesc',
      startTime: '1700000000',
    });
  });

  it('sendMessage routes text and attachments inside bound omt_xxx thread via reply_in_thread', async () => {
    const api = {
      replyMessage: vi.fn().mockResolvedValue({ messageId: 'om_sent_text', raw: {} }),
      replyMessageWithMsgType: vi.fn().mockResolvedValue({ messageId: 'om_sent_img', raw: {} }),
      sendMessage: vi.fn(),
      sendMessageWithMsgType: vi.fn(),
      uploadImage: vi.fn().mockResolvedValue({ image_key: 'img_k' }),
    };

    const service = new FeishuMessageService(api as any, 'feishu', {
      applicationId: 'cli_app',
      boundPlatformThreadId: boundThread,
    });

    const result = await service.sendMessage({
      attachments: [pngAttachment],
      channelId: 'oc_group_1',
      content: 'Here is the diagram',
      platform: 'feishu',
    });

    expect(result.messageId).toBe('om_sent_text');
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(api.sendMessageWithMsgType).not.toHaveBeenCalled();
    expect(api.replyMessage).toHaveBeenCalledWith('om_root_1', 'Here is the diagram', {
      replyInThread: true,
    });
    expect(api.replyMessageWithMsgType).toHaveBeenCalledWith(
      'om_root_1',
      'image',
      JSON.stringify({ image_key: 'img_k' }),
      { replyInThread: true },
    );
  });

  it('sendMessage respects explicit replyTo inside bound thread with 230110 fallback to rootMessageId', async () => {
    const recalledErr = new LarkApiError('230110 recalled', { code: 230_110, httpStatus: 400 });
    const api = {
      getMessage: vi.fn().mockResolvedValue({
        items: [
          {
            chat_id: 'oc_group_1',
            deleted: true,
            message_id: 'om_recalled_msg',
            thread_id: 'omt_topic_1',
          },
        ],
      }),
      replyMessage: vi
        .fn()
        .mockRejectedValueOnce(recalledErr)
        .mockResolvedValueOnce({ messageId: 'om_fallback', raw: {} }),
    };

    const service = new FeishuMessageService(api as any, 'feishu', {
      applicationId: 'cli_app',
      boundPlatformThreadId: boundThread,
    });

    const res = await service.sendMessage({
      channelId: 'oc_group_1',
      content: 'follow up',
      platform: 'feishu',
      replyTo: 'om_recalled_msg',
    });

    expect(res.messageId).toBe('om_fallback');
    expect(api.replyMessage).toHaveBeenNthCalledWith(1, 'om_recalled_msg', 'follow up', {
      replyInThread: true,
    });
    expect(api.replyMessage).toHaveBeenNthCalledWith(2, 'om_root_1', 'follow up', {
      replyInThread: true,
    });
  });

  it('sendMessage rejects explicit replyTo belonging to a different topic or chat without sending text or attachments', async () => {
    const api = {
      getMessage: vi
        .fn()
        .mockResolvedValueOnce({
          items: [{ chat_id: 'oc_group_1', message_id: 'om_in_B', thread_id: 'omt_topic_B' }],
        })
        .mockResolvedValueOnce({
          items: [{ chat_id: 'oc_other_chat', message_id: 'om_in_other', thread_id: '' }],
        }),
      replyMessage: vi.fn(),
      replyMessageWithMsgType: vi.fn(),
      sendMessage: vi.fn(),
      sendMessageWithMsgType: vi.fn(),
      uploadImage: vi.fn(),
    };

    const service = new FeishuMessageService(api as any, 'feishu', {
      applicationId: 'cli_app',
      boundPlatformThreadId: boundThread,
    });

    await expect(
      service.sendMessage({
        attachments: [pngAttachment],
        channelId: 'oc_group_1',
        content: 'should not leak to B',
        platform: 'feishu',
        replyTo: 'om_in_B',
      }),
    ).rejects.toThrow('Explicit replyTo message om_in_B does not belong to thread omt_topic_1');

    await expect(
      service.sendMessage({
        attachments: [pngAttachment],
        channelId: 'oc_group_1',
        content: 'should not leak to other chat',
        platform: 'feishu',
        replyTo: 'om_in_other',
      }),
    ).rejects.toThrow('Explicit replyTo message om_in_other belongs to a different chat');

    expect(api.replyMessage).not.toHaveBeenCalled();
    expect(api.replyMessageWithMsgType).not.toHaveBeenCalled();
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(api.sendMessageWithMsgType).not.toHaveBeenCalled();
    expect(api.uploadImage).not.toHaveBeenCalled();
  });

  it('sendMessage resolves live target via listMessages for 5-segment rootless threads and never falls back to chat_id', async () => {
    const api = {
      listMessages: vi
        .fn()
        .mockResolvedValueOnce({
          hasMore: false,
          items: [{ deleted: false, message_id: 'om_live_1' }],
        })
        .mockResolvedValueOnce({
          hasMore: false,
          items: [{ deleted: true, message_id: 'om_gone' }],
        }),
      replyMessage: vi.fn().mockResolvedValue({ messageId: 'om_sent', raw: {} }),
      sendMessage: vi.fn(),
    };

    const service = new FeishuMessageService(api as any, 'feishu');

    const ok = await service.sendMessage({
      channelId: 'feishu:group:oc_group_1:thread:omt_rootless',
      content: 'hi rootless',
      platform: 'feishu',
    });
    expect(ok.messageId).toBe('om_sent');
    expect(api.replyMessage).toHaveBeenCalledWith('om_live_1', 'hi rootless', {
      replyInThread: true,
    });

    await expect(
      service.sendMessage({
        channelId: 'feishu:group:oc_group_1:thread:omt_empty',
        content: 'must fail',
        platform: 'feishu',
      }),
    ).rejects.toThrow('Cannot post to Lark thread omt_empty: no active reply target message found');
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it('getChannelInfo always queries getChatInfo with oc_xxx even when given omt_xxx or 6-segment thread ID', async () => {
    const getChatInfo = vi.fn().mockResolvedValue({
      chat_mode: 'topic',
      description: 'Product topic group',
      name: 'Product',
      user_count: 12,
    });

    const service = new FeishuMessageService({ getChatInfo } as any, 'feishu', {
      applicationId: 'cli_app',
      boundPlatformThreadId: boundThread,
    });

    for (const channelId of ['oc_group_1', 'omt_topic_1', boundThread]) {
      const info = await service.getChannelInfo({ channelId, platform: 'feishu' });
      expect(getChatInfo).toHaveBeenLastCalledWith('oc_group_1');
      expect(info.id).toBe('oc_group_1');
      expect(info.type).toBe('topic');
    }
  });

  it('replyToThread handles 6-segment IDs, bound omt_xxx IDs, and om_xxx IDs inside/outside threads', async () => {
    const getMessage = vi.fn().mockImplementation(async (id: string) => {
      if (id === 'om_root_2') {
        return { items: [{ chat_id: 'oc_2', message_id: 'om_root_2', thread_id: 'omt_2' }] };
      }
      return { items: [{ chat_id: 'oc_group_1', message_id: id, thread_id: 'omt_topic_1' }] };
    });
    const replyMessage = vi.fn().mockResolvedValue({ messageId: 'om_rep', raw: {} });
    const boundService = new FeishuMessageService({ getMessage, replyMessage } as any, 'feishu', {
      applicationId: 'cli_app',
      boundPlatformThreadId: boundThread,
    });

    // 1. 6-segment encoded LarkThreadId
    await boundService.replyToThread({
      content: 'via encoded',
      platform: 'feishu',
      threadId: 'feishu:group:oc_2:thread:omt_2:om_root_2',
    });
    expect(replyMessage).toHaveBeenLastCalledWith('om_root_2', 'via encoded', {
      replyInThread: true,
    });

    // 2. omt_xxx matching bound thread
    await boundService.replyToThread({
      content: 'via omt',
      platform: 'feishu',
      threadId: 'omt_topic_1',
    });
    expect(replyMessage).toHaveBeenLastCalledWith('om_root_1', 'via omt', {
      replyInThread: true,
    });

    // 3. om_xxx inside bound thread
    await boundService.replyToThread({
      content: 'via om in thread',
      platform: 'feishu',
      threadId: 'om_child_5',
    });
    expect(replyMessage).toHaveBeenLastCalledWith('om_child_5', 'via om in thread', {
      replyInThread: true,
    });

    // 4. om_xxx outside any bound thread -> flat reply (replyInThread: false)
    const flatService = new FeishuMessageService({ replyMessage } as any, 'feishu');
    await flatService.replyToThread({
      content: 'flat quote',
      platform: 'feishu',
      threadId: 'om_flat_5',
    });
    expect(replyMessage).toHaveBeenLastCalledWith('om_flat_5', 'flat quote', {
      replyInThread: false,
    });
  });

  it('requires positive destination proof before writing when getMessage fails or 6-segment root mismatches', async () => {
    const timeoutErr = new Error('Lark API GET /im/v1/messages timeout');
    const api = {
      getMessage: vi
        .fn()
        // 1. sendMessage({ replyTo }): lookup times out even though replyMessage would succeed
        .mockRejectedValueOnce(timeoutErr)
        // 2. replyToThread(explicit om_xxx): lookup fails with permission error
        .mockRejectedValueOnce(new Error('230027 Permission denied'))
        // 3. replyToThread(explicit om_xxx): lookup returns empty row without chat_id
        .mockResolvedValueOnce({ items: [] })
        // 4. replyToThread(6-segment with mismatched root in B)
        .mockResolvedValueOnce({
          items: [
            { chat_id: 'oc_group_B', message_id: 'om_actually_in_B', thread_id: 'omt_topic_B' },
          ],
        })
        // 5. sendMessage(6-segment with mismatched root in B)
        .mockResolvedValueOnce({
          items: [
            { chat_id: 'oc_group_1', message_id: 'om_actually_in_B', thread_id: 'omt_topic_B' },
          ],
        })
        // 6. replyToThread(explicit om_in_B belonging to topic B)
        .mockResolvedValueOnce({
          items: [{ chat_id: 'oc_group_1', message_id: 'om_in_B', thread_id: 'omt_topic_B' }],
        }),
      replyMessage: vi.fn().mockResolvedValue({ messageId: 'om_would_succeed', raw: {} }),
      replyMessageWithMsgType: vi.fn().mockResolvedValue({ messageId: 'om_media', raw: {} }),
      uploadImage: vi.fn().mockResolvedValue({ image_key: 'img_leak' }),
    };

    const boundService = new FeishuMessageService(api as any, 'feishu', {
      applicationId: 'cli_app',
      boundPlatformThreadId: boundThread,
    });

    // 1. sendMessage({ replyTo }) with failed getMessage rejects without writing
    const sendErr = await boundService
      .sendMessage({
        attachments: [pngAttachment],
        channelId: 'oc_group_1',
        content: 'must not send when unverified',
        platform: 'feishu',
        replyTo: 'om_unverified_1',
      })
      .then(() => undefined)
      .catch((e) => e);
    expect(sendErr?.message).toBe('Cannot verify destination for Lark message om_unverified_1');
    expect(sendErr?.cause).toBe(timeoutErr);

    // 2. replyToThread(explicit om_xxx) with failed getMessage rejects without writing
    await expect(
      boundService.replyToThread({
        attachments: [pngAttachment],
        content: 'must not reply when unverified',
        platform: 'feishu',
        threadId: 'om_unverified_2',
      }),
    ).rejects.toThrow('Cannot verify destination for Lark message om_unverified_2');

    // 3. replyToThread(explicit om_xxx) with empty row / missing chat_id rejects without writing
    await expect(
      boundService.replyToThread({
        content: 'must not reply on empty row',
        platform: 'feishu',
        threadId: 'om_missing_chat_id',
      }),
    ).rejects.toThrow('Cannot verify destination for Lark message om_missing_chat_id');

    // 4. Mismatched 6-segment feishu:group:oc_A:thread:omt_A:om_actually_in_B in replyToThread
    await expect(
      boundService.replyToThread({
        attachments: [pngAttachment],
        content: 'spoofed 6-segment',
        platform: 'feishu',
        threadId: 'feishu:group:oc_A:thread:omt_A:om_actually_in_B',
      }),
    ).rejects.toThrow('Thread root message om_actually_in_B belongs to a different chat');

    // 5. Mismatched 6-segment in sendMessage
    await expect(
      boundService.sendMessage({
        content: 'spoofed 6-segment send',
        channelId: 'feishu:group:oc_group_1:thread:omt_A:om_actually_in_B',
        platform: 'feishu',
      }),
    ).rejects.toThrow('Thread root message om_actually_in_B does not belong to thread omt_A');

    // 6. Live explicit om_in_B belonging to topic B in replyToThread
    await expect(
      boundService.replyToThread({
        attachments: [pngAttachment],
        content: 'must not cross into topic B',
        platform: 'feishu',
        threadId: 'om_in_B',
      }),
    ).rejects.toThrow(
      'Explicit thread target message om_in_B does not belong to thread omt_topic_1',
    );

    expect(api.replyMessage).not.toHaveBeenCalled();
    expect(api.replyMessageWithMsgType).not.toHaveBeenCalled();
    expect(api.uploadImage).not.toHaveBeenCalled();
  });

  it('replyToThread rejects empty content with no attachments before any target lookup', async () => {
    const api = {
      getMessage: vi.fn(),
      listMessages: vi.fn(),
      replyMessage: vi.fn(),
    };
    const boundService = new FeishuMessageService(api as any, 'feishu', {
      applicationId: 'cli_app',
      boundPlatformThreadId: boundThread,
    });

    await expect(
      boundService.replyToThread({
        content: '   ',
        platform: 'feishu',
        threadId: 'omt_topic_1',
      }),
    ).rejects.toThrow('Cannot reply to Lark thread: content or attachments is required.');

    expect(api.getMessage).not.toHaveBeenCalled();
    expect(api.listMessages).not.toHaveBeenCalled();
    expect(api.replyMessage).not.toHaveBeenCalled();
  });

  it('replyToThread delivers content + attachments and attachment-only payloads into omt_xxx', async () => {
    const api = {
      getMessage: vi.fn().mockResolvedValue({
        items: [{ chat_id: 'oc_2', message_id: 'om_root_2', thread_id: 'omt_2' }],
      }),
      replyMessage: vi.fn().mockResolvedValue({ messageId: 'om_txt', raw: {} }),
      replyMessageWithMsgType: vi.fn().mockResolvedValue({ messageId: 'om_img', raw: {} }),
      sendMessage: vi.fn(),
      sendMessageWithMsgType: vi.fn(),
      uploadImage: vi.fn().mockResolvedValue({ image_key: 'img_thread' }),
    };

    const boundService = new FeishuMessageService(api as any, 'feishu', {
      applicationId: 'cli_app',
      boundPlatformThreadId: boundThread,
    });

    const withText = await boundService.replyToThread({
      attachments: [pngAttachment],
      content: 'Caption in thread',
      platform: 'feishu',
      threadId: 'omt_topic_1',
    });

    expect(withText).toEqual({
      attachmentsDelivered: 1,
      messageId: 'om_txt',
      threadId: 'omt_topic_1',
    });
    expect(api.replyMessage).toHaveBeenCalledWith('om_root_1', 'Caption in thread', {
      replyInThread: true,
    });
    expect(api.replyMessageWithMsgType).toHaveBeenCalledWith(
      'om_root_1',
      'image',
      JSON.stringify({ image_key: 'img_thread' }),
      { replyInThread: true },
    );

    const mediaOnly = await boundService.replyToThread({
      attachments: [pngAttachment],
      content: '',
      platform: 'feishu',
      threadId: 'feishu:group:oc_2:thread:omt_2:om_root_2',
    });

    expect(mediaOnly).toEqual({
      attachmentsDelivered: 1,
      messageId: undefined,
      threadId: 'feishu:group:oc_2:thread:omt_2:om_root_2',
    });
    expect(api.replyMessage).toHaveBeenCalledTimes(1);
    expect(api.replyMessageWithMsgType).toHaveBeenLastCalledWith(
      'om_root_2',
      'image',
      JSON.stringify({ image_key: 'img_thread' }),
      { replyInThread: true },
    );
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(api.sendMessageWithMsgType).not.toHaveBeenCalled();
  });
});
