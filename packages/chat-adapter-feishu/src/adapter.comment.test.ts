import type { ChatInstance, Message } from 'chat';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LarkAdapter } from './adapter';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
    status,
  });

const tokenResponse = () =>
  jsonResponse({ code: 0, expire: 7200, msg: 'ok', tenant_access_token: 'tok-doc' });

const botInfoResponse = (openId = 'ou_bot', appName = 'PranaInfra') =>
  jsonResponse({ bot: { app_name: appName, open_id: openId }, code: 0, msg: 'ok' });

const createMockChat = () => {
  const processMessage = vi.fn();
  const chat = {
    getLogger: () => ({
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    }),
    processMessage,
  } as unknown as ChatInstance;
  return { chat, processMessage };
};

const commentWebhookRequest = (event: Record<string, unknown>, token = 'vtok') =>
  new Request('http://localhost/webhook', {
    body: JSON.stringify({
      event,
      header: {
        app_id: 'cli_app',
        create_time: '1700000000000',
        event_id: 'ev_1',
        event_type: 'drive.notice.comment_add_v1',
        tenant_key: 't_1',
        token,
      },
      schema: '2.0',
    }),
    headers: { 'Content-Type': 'application/json' },
    method: 'POST',
  });

describe('LarkAdapter — doc comment events and operations', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ingests a mentioned add_comment even when is_mentioned is false, strips bot mention, and resolves other mentions', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/auth/v3/tenant_access_token/internal')) return tokenResponse();
      if (url.includes('/bot/v3/info')) return botInfoResponse('ou_bot', 'prana-infra');
      if (url.includes('/drive/v1/files/doxcn1/comments/c_1/replies')) {
        return jsonResponse({
          code: 0,
          data: {
            has_more: false,
            items: [
              {
                content: {
                  elements: [
                    { person: { user_id: 'ou_bot' }, type: 'person' },
                    { text_run: { text: ' please sync with ' }, type: 'text_run' },
                    { person: { user_id: 'ou_bob' }, type: 'person' },
                  ],
                },
                create_time: 1_700_000_100,
                reply_id: 'r_1',
                user_id: 'ou_alice',
              },
            ],
          },
          msg: 'ok',
        });
      }
      if (url.includes('/contact/v3/users/ou_alice')) {
        return jsonResponse({ code: 0, data: { user: { name: 'Alice' } }, msg: 'ok' });
      }
      if (url.includes('/contact/v3/users/ou_bob')) {
        return jsonResponse({ code: 0, data: { user: { name: 'Bob' } }, msg: 'ok' });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new LarkAdapter({
      appId: 'cli_app',
      appSecret: 'sec',
      platform: 'feishu',
      verificationToken: 'vtok',
    });
    const { chat, processMessage } = createMockChat();
    await adapter.initialize(chat);

    const res = await adapter.handleWebhook(
      commentWebhookRequest({
        comment_id: 'c_1',
        is_mentioned: false, // Drive comment notice flag can be unreliable
        notice_meta: {
          file_token: 'doxcn1',
          file_type: 'docx',
          from_user_id: { open_id: 'ou_alice' },
          from_user_type: 'user',
          notice_type: 'add_comment',
        },
        reply_id: 'r_1',
      }),
    );

    expect(res.status).toBe(200);
    expect(processMessage).toHaveBeenCalledTimes(1);
    const [, threadId, messageFactory] = processMessage.mock.calls[0];
    expect(threadId).toBe('feishu:doc:docx:doxcn1:comment:c_1');
    expect(adapter.isDM(threadId)).toBe(false);

    const msg: Message = await messageFactory();
    expect(msg.id).toBe('r_1');
    expect(msg.isMention).toBe(true);
    expect(msg.author.userId).toBe('ou_alice');
    expect(msg.author.userName).toBe('Alice');
    expect(msg.text).toBe('please sync with @Bob');

    // Never touched any IM API
    const urls = fetchMock.mock.calls.map(([u]) => String(u));
    expect(urls.some((u) => u.includes('/im/v1/'))).toBe(false);
  });

  it('ingests a mentioned add_reply targeting the specific reply_id', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/auth/v3/tenant_access_token/internal')) return tokenResponse();
      if (url.includes('/bot/v3/info')) return botInfoResponse('ou_bot');
      if (url.includes('/drive/v1/files/bascn1/comments/c_2/replies')) {
        return jsonResponse({
          code: 0,
          data: {
            has_more: false,
            items: [
              {
                content: { elements: [{ text_run: { text: 'first message' }, type: 'text_run' }] },
                create_time: 1_700_000_010,
                reply_id: 'r_1',
                user_id: 'ou_alice',
              },
              {
                content: {
                  elements: [
                    { person: { user_id: 'ou_bot' }, type: 'person' },
                    { text_run: { text: ' follow-up question' }, type: 'text_run' },
                  ],
                },
                create_time: 1_700_000_020,
                reply_id: 'r_2',
                user_id: 'ou_bob',
              },
            ],
          },
          msg: 'ok',
        });
      }
      if (url.includes('/contact/v3/users/ou_bob')) {
        return jsonResponse({ code: 0, data: { user: { name: 'Bob' } }, msg: 'ok' });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new LarkAdapter({
      appId: 'cli_app',
      appSecret: 'sec',
      platform: 'lark',
      verificationToken: 'vtok',
    });
    const { chat, processMessage } = createMockChat();
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      commentWebhookRequest({
        comment_id: 'c_2',
        file_token: 'bascn1',
        file_type: 'bitable',
        from_user_id: { open_id: 'ou_bob' },
        notice_meta: { notice_type: 'add_reply' },
        reply_id: 'r_2',
      }),
    );

    expect(processMessage).toHaveBeenCalledTimes(1);
    const [, threadId, factory] = processMessage.mock.calls[0];
    expect(threadId).toBe('lark:doc:bitable:bascn1:comment:c_2');
    const msg: Message = await factory();
    expect(msg.id).toBe('r_2');
    expect(msg.text).toBe('follow-up question');
  });

  it('drops self-events (from_user_type=bot or from_user_id === bot open_id) without calling processMessage', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/auth/v3/tenant_access_token/internal')) return tokenResponse();
      if (url.includes('/bot/v3/info')) return botInfoResponse('ou_bot');
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new LarkAdapter({
      appId: 'cli_app',
      appSecret: 'sec',
      platform: 'feishu',
      verificationToken: 'vtok',
    });
    const { chat, processMessage } = createMockChat();
    await adapter.initialize(chat);

    // 1. Undocumented from_user_type: 'bot'
    await adapter.handleWebhook(
      commentWebhookRequest({
        comment_id: 'c_1',
        notice_meta: {
          file_token: 'doxcn1',
          file_type: 'docx',
          from_user_id: { open_id: 'ou_other_bot' },
          from_user_type: 'bot',
          notice_type: 'add_reply',
        },
        reply_id: 'r_self_1',
      }),
    );

    // 2. from_user_id.open_id equals bot open_id
    await adapter.handleWebhook(
      commentWebhookRequest({
        comment_id: 'c_1',
        notice_meta: {
          file_token: 'doxcn1',
          file_type: 'docx',
          from_user_id: { open_id: 'ou_bot' },
          notice_type: 'add_reply',
        },
        reply_id: 'r_self_2',
      }),
    );

    expect(processMessage).not.toHaveBeenCalled();
  });

  it('drops unmentioned replies (no bot person element in fetched reply)', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/auth/v3/tenant_access_token/internal')) return tokenResponse();
      if (url.includes('/bot/v3/info')) return botInfoResponse('ou_bot');
      if (url.includes('/drive/v1/files/shtcn1/comments/c_3/replies')) {
        return jsonResponse({
          code: 0,
          data: {
            has_more: false,
            items: [
              {
                content: {
                  elements: [
                    { person: { user_id: 'ou_someone_else' }, type: 'person' },
                    { text_run: { text: ' looks good' }, type: 'text_run' },
                  ],
                },
                reply_id: 'r_3',
                user_id: 'ou_alice',
              },
            ],
          },
          msg: 'ok',
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new LarkAdapter({
      appId: 'cli_app',
      appSecret: 'sec',
      platform: 'feishu',
      verificationToken: 'vtok',
    });
    const { chat, processMessage } = createMockChat();
    await adapter.initialize(chat);

    await adapter.handleWebhook(
      commentWebhookRequest({
        comment_id: 'c_3',
        is_mentioned: true, // even if notice flag says true, reply has no bot person element
        notice_meta: {
          file_token: 'shtcn1',
          file_type: 'sheet',
          from_user_id: { open_id: 'ou_alice' },
          notice_type: 'add_reply',
        },
        reply_id: 'r_3',
      }),
    );

    expect(processMessage).not.toHaveBeenCalled();
  });

  it('postMessage -> editMessage creates placeholder then updates reply, and never calls IM APIs', async () => {
    const calls: Array<{ body?: unknown; method: string; url: string }> = [];
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        method,
        url,
      });
      if (url.includes('/auth/v3/tenant_access_token/internal')) return tokenResponse();
      if (url.includes('/bot/v3/info')) return botInfoResponse('ou_bot');
      if (url.includes('/comments/batch_query')) {
        return jsonResponse({
          code: 0,
          data: { items: [{ comment_id: 'c_1', is_whole: false, reply_list: { replies: [] } }] },
          msg: 'ok',
        });
      }
      if (method === 'POST' && url.includes('/comments/c_1/replies')) {
        return jsonResponse({ code: 0, data: { reply_id: 'r_placeholder' }, msg: 'ok' });
      }
      if (method === 'PUT' && url.includes('/comments/c_1/replies/r_placeholder')) {
        return jsonResponse({ code: 0, data: {}, msg: 'ok' });
      }
      if (method === 'GET' && url.includes('/comments/c_1/replies')) {
        return jsonResponse({ code: 0, data: { has_more: false, items: [] }, msg: 'ok' });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new LarkAdapter({ appId: 'cli_app', appSecret: 'sec', platform: 'feishu' });
    const { chat } = createMockChat();
    await adapter.initialize(chat);

    const threadId = 'feishu:doc:docx:doxcn1:comment:c_1';
    const placeholder = await adapter.postMessage(threadId, '处理中…');
    expect(placeholder.id).toBe('r_placeholder');

    await adapter.editMessage(threadId, placeholder.id, 'Final answer');
    await adapter.addReaction(threadId, placeholder.id, '👀');
    const info = await adapter.fetchThread(threadId);
    expect(info.isDM).toBe(false);
    await adapter.fetchMessages(threadId);

    expect(calls.some((c) => c.url.includes('/im/v1/'))).toBe(false);
    expect(calls.find((c) => c.method === 'POST' && c.url.includes('/replies'))?.body).toEqual({
      content: { elements: [{ text_run: { text: '处理中…' }, type: 'text_run' }] },
    });
    expect(calls.find((c) => c.method === 'PUT' && c.url.includes('/r_placeholder'))?.body).toEqual(
      {
        content: { elements: [{ text_run: { text: 'Final answer' }, type: 'text_run' }] },
      },
    );
  });

  it('whole-document comment creates a new whole comment mentioning asker and edits its first reply', async () => {
    const calls: Array<{ body?: unknown; method: string; url: string }> = [];
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        method,
        url,
      });
      if (url.includes('/auth/v3/tenant_access_token/internal')) return tokenResponse();
      if (url.includes('/bot/v3/info')) return botInfoResponse('ou_bot');
      if (url.includes('/comments/batch_query')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                comment_id: 'c_whole',
                is_whole: true,
                reply_list: {
                  replies: [{ content: { elements: [] }, reply_id: 'r_0', user_id: 'ou_alice' }],
                },
                user_id: 'ou_alice',
              },
            ],
          },
          msg: 'ok',
        });
      }
      if (method === 'POST' && url.includes('/files/doxcnW/comments?')) {
        return jsonResponse({
          code: 0,
          data: { comment_id: 'c_new', reply_list: { replies: [{ reply_id: 'r_new' }] } },
          msg: 'ok',
        });
      }
      if (method === 'PUT' && url.includes('/comments/c_new/replies/r_new')) {
        return jsonResponse({ code: 0, data: {}, msg: 'ok' });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const adapter = new LarkAdapter({ appId: 'cli_app', appSecret: 'sec', platform: 'feishu' });
    const { chat } = createMockChat();
    await adapter.initialize(chat);

    const threadId = 'feishu:doc:docx:doxcnW:comment:c_whole';
    const placeholder = await adapter.postMessage(threadId, '处理中…');
    expect(placeholder.id).toBe('whole:c_new:r_new:ou_alice');

    await adapter.editMessage(threadId, placeholder.id, 'Final whole-doc answer');

    // Never posted to /comments/c_whole/replies (would fail with 1069302)
    expect(calls.some((c) => c.url.includes('/comments/c_whole/replies'))).toBe(false);
    // Updated the new whole comment's first reply, preserving @ou_alice
    const putCall = calls.find((c) => c.method === 'PUT');
    expect(putCall?.url).toContain('/comments/c_new/replies/r_new?file_type=docx');
    expect(putCall?.body).toEqual({
      content: {
        elements: [
          { person: { user_id: 'ou_alice' }, type: 'person' },
          { text_run: { text: ' ' }, type: 'text_run' },
          { text_run: { text: 'Final whole-doc answer' }, type: 'text_run' },
        ],
      },
    });
  });
});
