import { afterEach, describe, expect, it, vi } from 'vitest';

import { FeishuClientFactory } from './client';
import { clearDocCommentFileUrlCache } from './docCommentFileUrl';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
    status,
  });

const tokenResponse = () =>
  jsonResponse({ code: 0, expire: 7200, msg: 'ok', tenant_access_token: 'tok-dc' });

const createClient = (platform: 'feishu' | 'lark' = 'feishu', connectionMode = 'websocket') =>
  new FeishuClientFactory().createClient(
    {
      applicationId: 'cli_doc_bot',
      credentials: { appSecret: 'sec' },
      platform,
      settings: { connectionMode },
    },
    { appUrl: 'https://example.com' },
  );

describe('FeishuClient — doc comment threads', () => {
  afterEach(() => {
    clearDocCommentFileUrlCache();
    vi.unstubAllGlobals();
  });

  it.each(['docx', 'sheet', 'bitable'] as const)(
    'creates a placeholder reply then updates it for %s, with no reactions and no IM API calls',
    async (fileType) => {
      const calls: Array<{ body?: unknown; method: string; url: string }> = [];
      const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
          method,
          url,
        });
        if (url.includes('/auth/v3/tenant_access_token/internal')) return tokenResponse();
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
        throw new Error(`Unexpected fetch: ${method} ${url}`);
      });
      vi.stubGlobal('fetch', fetchMock);

      const client = createClient('feishu');
      const threadId = `feishu:doc:${fileType}:tok_1:comment:c_1`;
      const messenger = client.getMessenger(threadId);

      // No reactions on doc-comment messenger
      expect(messenger.addReaction).toBeUndefined();
      expect(messenger.replaceReaction).toBeUndefined();
      await messenger.removeReaction('r_1', '👀');

      const placeholderText = client.progressPlaceholder?.(threadId, 'zh-CN');
      expect(placeholderText).toBe('处理中…');
      expect(client.progressPlaceholder?.(threadId, 'en-US')).toBe('Working on it…');
      expect(client.progressPlaceholder?.('feishu:group:oc_1', 'zh-CN')).toBeUndefined();

      const created = await messenger.createMessage(placeholderText!);
      expect(created).toEqual({ messageId: 'r_placeholder', messageIds: ['r_placeholder'] });

      const edited = await messenger.editMessage('r_placeholder', 'Final answer');
      expect(edited).toEqual({ messageId: 'r_placeholder', messageIds: ['r_placeholder'] });

      expect(calls.some((c) => c.url.includes('/im/v1/'))).toBe(false);
      const postCall = calls.find((c) => c.method === 'POST' && c.url.includes('/replies'));
      expect(postCall?.url).toContain(`file_type=${fileType}`);
      const putCall = calls.find((c) => c.method === 'PUT');
      expect(putCall?.url).toContain(`file_type=${fileType}`);
      expect(putCall?.body).toEqual({
        content: { elements: [{ text_run: { text: 'Final answer' }, type: 'text_run' }] },
      });
    },
  );

  it('creates a new whole-document comment for is_whole=true and updates its first reply', async () => {
    const calls: Array<{ body?: unknown; method: string; url: string }> = [];
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        method,
        url,
      });
      if (url.includes('/auth/v3/tenant_access_token/internal')) return tokenResponse();
      if (url.includes('/comments/batch_query')) {
        return jsonResponse({
          code: 0,
          data: {
            items: [
              {
                comment_id: 'c_whole',
                is_whole: true,
                reply_list: {
                  replies: [{ content: { elements: [] }, reply_id: 'r_orig', user_id: 'ou_asker' }],
                },
                user_id: 'ou_asker',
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

    const client = createClient('lark', 'webhook');
    const threadId = 'lark:doc:docx:doxcnW:comment:c_whole';
    const messenger = client.getMessenger(threadId);

    const placeholder = await messenger.createMessage('Working on it…');
    expect(placeholder).toEqual({
      messageId: 'whole:c_new:r_new:ou_asker',
      messageIds: ['whole:c_new:r_new:ou_asker'],
    });

    await messenger.editMessage(placeholder!.messageId!, 'Here is the review.');

    expect(calls.some((c) => c.url.includes('/im/v1/'))).toBe(false);
    expect(calls.some((c) => c.url.includes('/comments/c_whole/replies'))).toBe(false);
    const putCall = calls.find((c) => c.method === 'PUT');
    expect(putCall?.url).toBe(
      'https://open.larksuite.com/open-apis/drive/v1/files/doxcnW/comments/c_new/replies/r_new?file_type=docx&user_id_type=open_id',
    );
    expect(putCall?.body).toEqual({
      content: {
        elements: [
          { person: { user_id: 'ou_asker' }, type: 'person' },
          { text_run: { text: ' ' }, type: 'text_run' },
          { text_run: { text: 'Here is the review.' }, type: 'text_run' },
        ],
      },
    });
  });

  it('splits long answers across multiple comment replies', async () => {
    let replySeq = 0;
    const calls: Array<{ method: string; url: string }> = [];
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url });
      if (url.includes('/auth/v3/tenant_access_token/internal')) return tokenResponse();
      if (url.includes('/comments/batch_query')) {
        return jsonResponse({
          code: 0,
          data: { items: [{ comment_id: 'c_1', is_whole: false, reply_list: { replies: [] } }] },
          msg: 'ok',
        });
      }
      if (method === 'PUT' && url.includes('/replies/r_ph')) {
        return jsonResponse({ code: 0, data: {}, msg: 'ok' });
      }
      if (method === 'POST' && url.includes('/comments/c_1/replies')) {
        replySeq += 1;
        return jsonResponse({ code: 0, data: { reply_id: `r_extra_${replySeq}` }, msg: 'ok' });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createClient('feishu');
    const messenger = client.getMessenger('feishu:doc:docx:doxcn1:comment:c_1');
    const longAnswer = Array.from(
      { length: 10 },
      (_, i) => `Section ${i}: ${'a'.repeat(900)}`,
    ).join('\n\n');

    const receipt = await messenger.editMessage('r_ph', longAnswer);
    expect(receipt?.messageId).toBe('r_ph');
    expect(receipt?.messageIds?.length).toBeGreaterThanOrEqual(3);
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
    expect(
      calls.filter((c) => c.method === 'POST' && c.url.includes('/replies')).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('exposes fileToken for allowlist matching, skips IM checks, and resolves tenant file URLs with cache and fallback', async () => {
    let metaCalls = 0;
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/auth/v3/tenant_access_token/internal')) return tokenResponse();
      if (url.includes('/drive/v1/metas/batch_query')) {
        metaCalls += 1;
        const body = JSON.parse(String(init?.body));
        const token = body.request_docs[0].doc_token;
        if (token === 'doxcn1') {
          return jsonResponse({
            code: 0,
            data: {
              metas: [
                {
                  doc_token: 'doxcn1',
                  doc_type: 'docx',
                  url: 'https://acme.jp.larksuite.com/docx/doxcn1',
                },
              ],
            },
            msg: 'ok',
          });
        }
        return jsonResponse({ code: 99_991_672, msg: 'Access denied' }, 403);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const feishuClient = createClient('feishu');
    const larkClient = createClient('lark');

    expect(feishuClient.extractChatId('feishu:doc:docx:doxcn1:comment:c_1')).toBe('doxcn1');
    expect(
      feishuClient.extractConversationId?.('feishu:doc:docx:doxcn1:comment:c_1'),
    ).toBeUndefined();
    expect(feishuClient.extractConversationId?.('feishu:group:oc_1')).toBe('oc_1');
    expect(feishuClient.shouldExpireIdleTopic?.('feishu:doc:docx:doxcn1:comment:c_1')).toBe(false);
    expect(await feishuClient.isSoloBotConversation?.('feishu:doc:docx:doxcn1:comment:c_1')).toBe(
      false,
    );
    expect(
      await feishuClient.extractFiles?.({
        id: 'r_1',
        raw: {
          chat_id: 'doxcn1',
          content: '{"text":"hi"}',
          message_id: 'r_1',
          message_type: 'doc_comment',
        },
      } as any),
    ).toBeUndefined();
    expect(await feishuClient.documentCommentContext?.('feishu:group:oc_1')).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    // Real tenant URL from metas/batch_query, cached across calls for the same fileToken
    expect(await larkClient.documentCommentContext?.('lark:doc:docx:doxcn1:comment:c_1')).toEqual({
      fileToken: 'doxcn1',
      fileType: 'docx',
      fileUrl: 'https://acme.jp.larksuite.com/docx/doxcn1',
    });
    expect(await larkClient.documentCommentContext?.('lark:doc:docx:doxcn1:comment:c_2')).toEqual({
      fileToken: 'doxcn1',
      fileType: 'docx',
      fileUrl: 'https://acme.jp.larksuite.com/docx/doxcn1',
    });
    expect(metaCalls).toBe(1);

    // Fallback to default domain when metas/batch_query fails
    expect(
      await feishuClient.documentCommentContext?.('feishu:doc:sheet:shtcn1:comment:c_2'),
    ).toEqual({
      fileToken: 'shtcn1',
      fileType: 'sheet',
      fileUrl: 'https://feishu.cn/sheets/shtcn1',
    });
    expect(
      await larkClient.documentCommentContext?.('lark:doc:bitable:bascn1:comment:c_3'),
    ).toEqual({
      fileToken: 'bascn1',
      fileType: 'bitable',
      fileUrl: 'https://larksuite.com/base/bascn1',
    });
  });
});
