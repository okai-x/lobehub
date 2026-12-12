import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { decodeLarkThreadId, encodeLarkThreadId, LarkAdapter } from './adapter';

function createMockLogger() {
  return {
    child: vi.fn().mockReturnThis(),
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
}

function createMockChat() {
  return {
    getLogger: vi.fn().mockReturnValue(createMockLogger()),
    getState: vi.fn(),
    getUserName: vi.fn().mockReturnValue('lobehub-feishu-cli_app'),
    handleIncomingMessage: vi.fn().mockResolvedValue(undefined),
    processMessage: vi.fn(),
  };
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
    status,
  });

const tokenResponse = () =>
  jsonResponse({ code: 0, expire: 7200, msg: 'ok', tenant_access_token: 'tok-thread' });

describe('encodeLarkThreadId / decodeLarkThreadId (thread isolation)', () => {
  it('encodes 6-segment group thread IDs when threadId and rootMessageId are present', () => {
    expect(
      encodeLarkThreadId({
        chatId: 'oc_group_1',
        chatType: 'group',
        platform: 'feishu',
        rootMessageId: 'om_root_1',
        threadId: 'omt_topic_1',
      }),
    ).toBe('feishu:group:oc_group_1:thread:omt_topic_1:om_root_1');
  });

  it('encodes 5-segment group thread IDs when rootMessageId is omitted', () => {
    expect(
      encodeLarkThreadId({
        chatId: 'oc_group_1',
        chatType: 'group',
        platform: 'lark',
        threadId: 'omt_topic_1',
      }),
    ).toBe('lark:group:oc_group_1:thread:omt_topic_1');
  });

  it('keeps flat group and p2p thread IDs when threadId is empty or chatType is p2p', () => {
    expect(
      encodeLarkThreadId({
        chatId: 'oc_group_1',
        chatType: 'group',
        platform: 'feishu',
        rootMessageId: 'om_quote_root',
        threadId: '',
      }),
    ).toBe('feishu:group:oc_group_1');

    expect(
      encodeLarkThreadId({
        chatId: 'oc_dm_1',
        chatType: 'p2p',
        platform: 'lark',
        rootMessageId: 'om_1',
        threadId: 'omt_ignored',
      }),
    ).toBe('lark:p2p:oc_dm_1');
  });

  it('decodes 6-segment, 5-segment, 3-segment, and legacy 2-segment thread IDs', () => {
    expect(decodeLarkThreadId('feishu:group:oc_1:thread:omt_1:om_root')).toEqual({
      chatId: 'oc_1',
      chatType: 'group',
      platform: 'feishu',
      rootMessageId: 'om_root',
      threadId: 'omt_1',
    });

    expect(decodeLarkThreadId('lark:group:oc_1:thread:omt_1')).toEqual({
      chatId: 'oc_1',
      chatType: 'group',
      platform: 'lark',
      threadId: 'omt_1',
    });

    expect(decodeLarkThreadId('feishu:group:oc_1')).toEqual({
      chatId: 'oc_1',
      chatType: 'group',
      platform: 'feishu',
    });

    expect(decodeLarkThreadId('lark:p2p:oc_dm')).toEqual({
      chatId: 'oc_dm',
      chatType: 'p2p',
      platform: 'lark',
    });

    expect(decodeLarkThreadId('lark:oc_legacy')).toEqual({
      chatId: 'oc_legacy',
      platform: 'lark',
    });
  });

  it('round-trips 6-segment thread IDs and reports isDM=false', () => {
    const adapter = new LarkAdapter({
      appId: 'cli_app',
      appSecret: 'sec',
      platform: 'feishu',
    });
    const original = {
      chatId: 'oc_group_1',
      chatType: 'group' as const,
      platform: 'feishu' as const,
      rootMessageId: 'om_root_1',
      threadId: 'omt_topic_1',
    };
    const encoded = adapter.encodeThreadId(original);
    expect(encoded).toBe('feishu:group:oc_group_1:thread:omt_topic_1:om_root_1');
    expect(adapter.decodeThreadId(encoded)).toEqual(original);
    expect(adapter.isDM(encoded)).toBe(false);
  });
});

describe('LarkAdapter inbound thread encoding (Topic Group root vs reply vs flat quote)', () => {
  let adapter: LarkAdapter;
  let mockChat: ReturnType<typeof createMockChat>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    fetchMock = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/auth/v3/tenant_access_token/internal')) return tokenResponse();
      if (url.includes('/bot/v3/info')) {
        return jsonResponse({
          bot: { app_name: 'PM Bot', open_id: 'ou_bot_self' },
          code: 0,
          msg: 'ok',
        });
      }
      return jsonResponse({ code: 0, data: {}, msg: 'ok' });
    });
    vi.stubGlobal('fetch', fetchMock);

    adapter = new LarkAdapter({
      appId: 'cli_app',
      appSecret: 'sec',
      platform: 'feishu',
    });
    mockChat = createMockChat();
    await adapter.initialize(mockChat as any);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const makeWebhookRequest = (message: Record<string, unknown>) =>
    new Request('https://example.com/webhook', {
      body: JSON.stringify({
        event: {
          message: {
            chat_id: 'oc_topic_group',
            chat_type: 'group',
            content: JSON.stringify({ text: 'hello' }),
            create_time: '1700000001000',
            message_type: 'text',
            ...message,
          },
          sender: {
            sender_id: { open_id: 'ou_alice' },
            sender_type: 'user',
          },
        },
        header: {
          app_id: 'cli_app',
          create_time: '1700000001000',
          event_id: 'evt_1',
          event_type: 'im.message.receive_v1',
          tenant_key: 't_1',
          token: 'tok',
        },
      }),
      method: 'POST',
    });

  it('produces identical 6-segment threadId for Topic Group root post (empty root_id) and subsequent reply', async () => {
    // Turn 1: Opening post in a Topic Group has thread_id='omt_1' and empty root_id=''
    await adapter.handleWebhook(
      makeWebhookRequest({
        message_id: 'om_root_1',
        root_id: '',
        thread_id: 'omt_1',
      }),
    );
    const rootThreadId = mockChat.processMessage.mock.calls[0][1];
    expect(rootThreadId).toBe('feishu:group:oc_topic_group:thread:omt_1:om_root_1');

    // Turn 2: Subsequent reply in the same topic has thread_id='omt_1' and root_id='om_root_1'
    await adapter.handleWebhook(
      makeWebhookRequest({
        message_id: 'om_reply_2',
        parent_id: 'om_root_1',
        root_id: 'om_root_1',
        thread_id: 'omt_1',
      }),
    );
    const replyThreadId = mockChat.processMessage.mock.calls[1][1];
    expect(replyThreadId).toBe('feishu:group:oc_topic_group:thread:omt_1:om_root_1');
    expect(replyThreadId).toBe(rootThreadId);
  });

  it('keeps flat quote-replies (empty thread_id, non-empty parent_id/root_id) on flat group threadId', async () => {
    await adapter.handleWebhook(
      makeWebhookRequest({
        message_id: 'om_quote_2',
        parent_id: 'om_quoted_0',
        root_id: 'om_quoted_0',
        thread_id: '',
      }),
    );
    expect(mockChat.processMessage.mock.calls[0][1]).toBe('feishu:group:oc_topic_group');
  });

  it('derives 6-segment threadId in parseMessage when raw carries thread_id', () => {
    const rootMsg = adapter.parseMessage({
      body: { content: JSON.stringify({ text: 'opening post' }) },
      chat_id: 'oc_topic_group',
      chat_type: 'group',
      create_time: '1700000001000',
      message_id: 'om_1',
      msg_type: 'text',
      root_id: '',
      thread_id: 'omt_1',
    });
    expect(rootMsg.threadId).toBe('feishu:group:oc_topic_group:thread:omt_1:om_1');

    const flatQuote = adapter.parseMessage({
      body: { content: JSON.stringify({ text: 'quoted reply' }) },
      chat_id: 'oc_topic_group',
      chat_type: 'group',
      create_time: '1700000002000',
      message_id: 'om_2',
      msg_type: 'text',
      parent_id: 'om_0',
      root_id: 'om_0',
      thread_id: '',
    });
    expect(flatQuote.threadId).toBe('feishu:group:oc_topic_group');
  });
});

describe('LarkAdapter.postMessage & fetchMessages (thread routing)', () => {
  let adapter: LarkAdapter;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    adapter = new LarkAdapter({
      appId: 'cli_app',
      appSecret: 'sec',
      platform: 'feishu',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('routes postMessage via /reply with reply_in_thread=true for 6-segment thread IDs', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        data: { message_id: 'om_reply_sent' },
        msg: 'ok',
      }),
    );

    const res = await adapter.postMessage(
      'feishu:group:oc_1:thread:omt_1:om_root_1',
      'hello thread',
    );

    expect(res.id).toBe('om_reply_sent');
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://open.feishu.cn/open-apis/im/v1/messages/om_root_1/reply');
    expect(JSON.parse(init.body)).toEqual({
      content: JSON.stringify({ text: 'hello thread' }),
      msg_type: 'text',
      reply_in_thread: true,
    });
  });

  it('routes postMessage via sendMessage for flat group thread IDs', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        data: { message_id: 'om_flat_sent' },
        msg: 'ok',
      }),
    );

    const res = await adapter.postMessage('feishu:group:oc_1', 'hello group');

    expect(res.id).toBe('om_flat_sent');
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id');
    expect(JSON.parse(init.body)).toMatchObject({
      msg_type: 'text',
      receive_id: 'oc_1',
    });
  });

  it('fetches thread messages with container_id_type=thread and resolves member names via chatId', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            has_more: false,
            items: [
              {
                body: { content: JSON.stringify({ text: 'in-thread reply' }) },
                create_time: '1700000002000',
                message_id: 'om_2',
                msg_type: 'text',
                root_id: 'om_1',
                sender: { id: 'ou_alice', id_type: 'open_id', sender_type: 'user' },
                thread_id: 'omt_1',
              },
            ],
          },
          msg: 'ok',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            has_more: false,
            items: [{ member_id: 'ou_alice', name: 'Alice' }],
          },
          msg: 'ok',
        }),
      );

    const threadId = 'feishu:group:oc_1:thread:omt_1:om_1';
    const result = await adapter.fetchMessages(threadId, { limit: 20 });

    const listUrl = new URL(fetchMock.mock.calls[1][0]);
    expect(listUrl.pathname).toBe('/open-apis/im/v1/messages');
    expect(listUrl.searchParams.get('container_id_type')).toBe('thread');
    expect(listUrl.searchParams.get('container_id')).toBe('omt_1');
    expect(listUrl.searchParams.get('start_time')).toBeNull();
    expect(listUrl.searchParams.get('end_time')).toBeNull();

    // Chat member roster MUST use chatId (`oc_1`), not `omt_1`
    const rosterUrl = new URL(fetchMock.mock.calls[2][0]);
    expect(rosterUrl.pathname).toBe('/open-apis/im/v1/chats/oc_1/members');

    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].threadId).toBe(threadId);
    expect(result.messages[0].author.fullName).toBe('Alice');
  });

  it('resolves a live thread message via listMessages for 5-segment rootless thread IDs without falling back to chat_id', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            has_more: false,
            items: [
              { deleted: true, message_id: 'om_recalled' },
              { deleted: false, message_id: 'om_live' },
            ],
          },
          msg: 'ok',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: { message_id: 'om_reply_live' },
          msg: 'ok',
        }),
      );

    const res = await adapter.postMessage('feishu:group:oc_1:thread:omt_1', 'hello rootless');

    expect(res.id).toBe('om_reply_live');
    const listUrl = new URL(fetchMock.mock.calls[1][0]);
    expect(listUrl.pathname).toBe('/open-apis/im/v1/messages');
    expect(listUrl.searchParams.get('container_id_type')).toBe('thread');
    expect(listUrl.searchParams.get('container_id')).toBe('omt_1');

    const [replyUrl, replyInit] = fetchMock.mock.calls[2];
    expect(replyUrl).toBe('https://open.feishu.cn/open-apis/im/v1/messages/om_live/reply');
    expect(JSON.parse(replyInit.body)).toEqual({
      content: JSON.stringify({ text: 'hello rootless' }),
      msg_type: 'text',
      reply_in_thread: true,
    });
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('receive_id_type=chat_id')),
    ).toBe(false);
  });

  it('throws and never calls sendMessage(chat_id) for 5-segment rootless thread IDs when listMessages has only deleted/empty items', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        data: {
          has_more: false,
          items: [{ deleted: true, message_id: 'om_recalled' }],
        },
        msg: 'ok',
      }),
    );

    await expect(
      adapter.postMessage('feishu:group:oc_1:thread:omt_1', 'should fail'),
    ).rejects.toThrow('Cannot post to Lark thread omt_1: no active reply target message found');
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('receive_id_type=chat_id')),
    ).toBe(false);
  });

  it('prefers cached latest live inbound child message over recalled om_root on postMessage', async () => {
    fetchMock.mockImplementation(async (input: any) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/auth/v3/tenant_access_token/internal')) return tokenResponse();
      if (url.includes('/bot/v3/info')) {
        return jsonResponse({
          bot: { app_name: 'PM Bot', open_id: 'ou_bot_self' },
          code: 0,
          msg: 'ok',
        });
      }
      if (url.includes('/im/v1/messages/om_root/reply')) {
        return jsonResponse({ code: 230_110, msg: 'message recalled' }, 400);
      }
      if (url.includes('/im/v1/messages/om_child/reply')) {
        return jsonResponse({
          code: 0,
          data: { message_id: 'om_reply_via_child' },
          msg: 'ok',
        });
      }
      return jsonResponse({ code: 0, data: {}, msg: 'ok' });
    });

    const mockChat = createMockChat();
    await adapter.initialize(mockChat as any);

    await adapter.handleWebhook(
      new Request('https://example.com/webhook', {
        body: JSON.stringify({
          event: {
            message: {
              chat_id: 'oc_1',
              chat_type: 'group',
              content: JSON.stringify({ text: 'child follow-up' }),
              create_time: '1700000002000',
              message_id: 'om_child',
              message_type: 'text',
              parent_id: 'om_root',
              root_id: 'om_root',
              thread_id: 'omt_1',
            },
            sender: {
              sender_id: { open_id: 'ou_alice' },
              sender_type: 'user',
            },
          },
          header: {
            app_id: 'cli_app',
            create_time: '1700000002000',
            event_id: 'evt_child',
            event_type: 'im.message.receive_v1',
            tenant_key: 't_1',
            token: 'tok',
          },
        }),
        method: 'POST',
      }),
    );

    const res = await adapter.postMessage('feishu:group:oc_1:thread:omt_1:om_root', 'hello');
    expect(res.id).toBe('om_reply_via_child');

    const replyCall = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('/im/v1/messages/om_child/reply'),
    );
    expect(replyCall).toBeDefined();
    expect(JSON.parse(replyCall![1].body)).toEqual({
      content: JSON.stringify({ text: 'hello' }),
      msg_type: 'text',
      reply_in_thread: true,
    });
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('/im/v1/messages/om_root/reply')),
    ).toBe(false);
  });
});
