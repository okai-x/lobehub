import { afterEach, describe, expect, it, vi } from 'vitest';

import { LarkApiClient } from './api';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
    status,
  });

const tokenResponse = () =>
  jsonResponse({ code: 0, expire: 7200, msg: 'ok', tenant_access_token: 't-doc' });

describe('LarkApiClient — Drive comment endpoints', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('listCommentReplies paginates and sends file_type + user_id_type=open_id', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            has_more: true,
            items: [
              {
                content: {
                  elements: [
                    { person: { user_id: 'ou_bot' }, type: 'person' },
                    { text_run: { text: ' first question' }, type: 'text_run' },
                  ],
                },
                create_time: 1_700_000_001,
                reply_id: 'r_1',
                user_id: 'ou_alice',
              },
            ],
            page_token: 'p_2',
          },
          msg: 'ok',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            has_more: false,
            items: [
              {
                content: { elements: [{ text_run: { text: 'second reply' }, type: 'text_run' }] },
                create_time: 1_700_000_002,
                reply_id: 'r_2',
                user_id: 'ou_bob',
              },
            ],
          },
          msg: 'ok',
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const api = new LarkApiClient('cli_app', 'secret', 'feishu');
    const replies = await api.listCommentReplies({
      commentId: 'c_1',
      fileToken: 'doxcn1',
      fileType: 'docx',
    });

    expect(replies).toHaveLength(2);
    expect(replies[0].replyId).toBe('r_1');
    expect(replies[1].replyId).toBe('r_2');

    const [url1] = fetchMock.mock.calls[1];
    expect(url1).toBe(
      'https://open.feishu.cn/open-apis/drive/v1/files/doxcn1/comments/c_1/replies?file_type=docx&page_size=100&user_id_type=open_id',
    );
    const [url2] = fetchMock.mock.calls[2];
    expect(url2).toContain('page_token=p_2');
  });

  it('getComment queries batch_query and returns quote, isWhole, isSolved, and replies', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            items: [
              {
                comment_id: 'c_9',
                is_solved: false,
                is_whole: false,
                quote: 'PranaLabs/infra',
                reply_list: {
                  replies: [
                    {
                      content: {
                        elements: [{ text_run: { text: 'who owns this?' }, type: 'text_run' }],
                      },
                      reply_id: 'r_9',
                      user_id: 'ou_alice',
                    },
                  ],
                },
                user_id: 'ou_alice',
              },
            ],
          },
          msg: 'ok',
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const api = new LarkApiClient('cli_app', 'secret', 'feishu');
    const comment = await api.getComment({
      commentId: 'c_9',
      fileToken: 'doxcn9',
      fileType: 'docx',
    });

    expect(comment).toMatchObject({
      commentId: 'c_9',
      isSolved: false,
      isWhole: false,
      quote: 'PranaLabs/infra',
    });
    expect(comment?.replies).toHaveLength(1);

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(
      'https://open.feishu.cn/open-apis/drive/v1/files/doxcn9/comments/batch_query?file_type=docx&user_id_type=open_id',
    );
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ comment_ids: ['c_9'] });
  });

  it.each(['docx', 'sheet', 'bitable'] as const)(
    'createCommentReply and updateCommentReply send file_type=%s to the reply endpoints',
    async (fileType) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(
          jsonResponse({ code: 0, data: { reply_id: 'r_created' }, msg: 'ok' }),
        )
        .mockResolvedValueOnce(jsonResponse({ code: 0, data: {}, msg: 'ok' }));
      vi.stubGlobal('fetch', fetchMock);

      const api = new LarkApiClient('cli_app', 'secret', 'feishu');
      const ref = { commentId: 'c_1', fileToken: 'tok_1', fileType };
      const elements = [{ text_run: { text: 'Working on it…' }, type: 'text_run' as const }];

      const created = await api.createCommentReply(ref, elements);
      expect(created).toEqual({ replyId: 'r_created' });

      await api.updateCommentReply(ref, 'r_created', [
        { text_run: { text: 'Final answer' }, type: 'text_run' },
      ]);

      const [postUrl, postInit] = fetchMock.mock.calls[1];
      expect(postUrl).toBe(
        `https://open.feishu.cn/open-apis/drive/v1/files/tok_1/comments/c_1/replies?file_type=${fileType}&user_id_type=open_id`,
      );
      expect(postInit.method).toBe('POST');
      expect(JSON.parse(postInit.body)).toEqual({ content: { elements } });

      const [putUrl, putInit] = fetchMock.mock.calls[2];
      expect(putUrl).toBe(
        `https://open.feishu.cn/open-apis/drive/v1/files/tok_1/comments/c_1/replies/r_created?file_type=${fileType}&user_id_type=open_id`,
      );
      expect(putInit.method).toBe('PUT');
    },
  );

  it('getFileMeta calls POST /drive/v1/metas/batch_query with with_url=true and returns tenant URL', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            metas: [
              {
                doc_token: 'doxcnJP',
                doc_type: 'docx',
                title: 'Infra Runbook',
                url: 'https://acme.jp.larksuite.com/docx/doxcnJP',
              },
            ],
          },
          msg: 'ok',
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const api = new LarkApiClient('cli_app', 'secret', 'lark');
    const meta = await api.getFileMeta({ fileToken: 'doxcnJP', fileType: 'docx' });

    expect(meta).toEqual({
      docToken: 'doxcnJP',
      docType: 'docx',
      title: 'Infra Runbook',
      url: 'https://acme.jp.larksuite.com/docx/doxcnJP',
    });
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://open.larksuite.com/open-apis/drive/v1/metas/batch_query');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      request_docs: [{ doc_token: 'doxcnJP', doc_type: 'docx' }],
      with_url: true,
    });
  });

  it('createWholeComment posts a new whole-document comment and returns commentId + replyId', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            comment_id: 'c_whole_new',
            reply_list: { replies: [{ reply_id: 'r_whole_new' }] },
          },
          msg: 'ok',
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const api = new LarkApiClient('cli_app', 'secret', 'lark');
    const created = await api.createWholeComment({ fileToken: 'doxcnW', fileType: 'docx' }, [
      { person: { user_id: 'ou_alice' }, type: 'person' },
      { text_run: { text: ' Working on it…' }, type: 'text_run' },
    ]);

    expect(created).toEqual({ commentId: 'c_whole_new', replyId: 'r_whole_new' });
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(
      'https://open.larksuite.com/open-apis/drive/v1/files/doxcnW/comments?file_type=docx&user_id_type=open_id',
    );
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      reply_list: {
        replies: [
          {
            content: {
              elements: [
                { person: { user_id: 'ou_alice' }, type: 'person' },
                { text_run: { text: ' Working on it…' }, type: 'text_run' },
              ],
            },
          },
        ],
      },
    });
  });
});
