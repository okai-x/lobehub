import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isLarkRosterPermissionError, LarkApiClient, LarkApiError, larkErrorCode } from './api';
import { replyLarkMedia, replyLarkText, selectLarkThreadReplyTarget } from './threadReply';

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json' },
    status,
  });

const tokenResponse = () =>
  jsonResponse({ code: 0, expire: 7200, msg: 'ok', tenant_access_token: 't-abc' });

describe('LarkApiClient cloud documents', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('getDocxRawContent hits the raw_content endpoint with the tenant token', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse({ code: 0, data: { content: '标题\n正文' }, msg: 'ok' }));

    const api = new LarkApiClient('cli_app', 'secret', 'feishu');
    await expect(api.getDocxRawContent('doxcnABC')).resolves.toBe('标题\n正文');

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://open.feishu.cn/open-apis/docx/v1/documents/doxcnABC/raw_content');
    expect(init.method).toBe('GET');
    expect(init.headers.Authorization).toBe('Bearer t-abc');
  });

  it('getDocxDocument returns title and revision', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        data: { document: { document_id: 'doxcnABC', revision_id: 12, title: '评审会纪要' } },
        msg: 'ok',
      }),
    );

    const api = new LarkApiClient('cli_app', 'secret', 'lark');
    await expect(api.getDocxDocument('doxcnABC')).resolves.toEqual({
      documentId: 'doxcnABC',
      revisionId: 12,
      title: '评审会纪要',
    });
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://open.larksuite.com/open-apis/docx/v1/documents/doxcnABC',
    );
  });

  it('getWikiNode resolves the wrapped object token', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        data: {
          node: { node_token: 'wikcnX', obj_token: 'doxcnY', obj_type: 'docx', title: 'Wiki 页' },
        },
        msg: 'ok',
      }),
    );

    const api = new LarkApiClient('cli_app', 'secret', 'feishu');
    await expect(api.getWikiNode('wikcnX')).resolves.toEqual({
      nodeToken: 'wikcnX',
      objToken: 'doxcnY',
      objType: 'docx',
      title: 'Wiki 页',
    });
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://open.feishu.cn/open-apis/wiki/v2/spaces/get_node?token=wikcnX',
    );
  });

  it('honours LARK_API_BASE_URL for every call, auth included', async () => {
    vi.stubEnv('LARK_API_BASE_URL', 'http://127.0.0.1:4190/open-apis/');
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse({ code: 0, data: { content: 'x' }, msg: 'ok' }));

    const api = new LarkApiClient('cli_app', 'secret', 'feishu');
    await api.getDocxRawContent('doxcnABC');

    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://127.0.0.1:4190/open-apis/auth/v3/tenant_access_token/internal',
    );
    expect(fetchMock.mock.calls[1][0]).toBe(
      'http://127.0.0.1:4190/open-apis/docx/v1/documents/doxcnABC/raw_content',
    );
  });

  it('surfaces the Feishu error code and permission violation on failure', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(
      jsonResponse({
        code: 1770032,
        error: {
          permission_violations: [
            { description: '查看新版文档', subject: 'docx:document:readonly', type: 'scope' },
          ],
        },
        msg: 'forbidden',
      }),
    );

    const api = new LarkApiClient('cli_app', 'secret', 'feishu');
    await expect(api.getDocxRawContent('doxcnABC')).rejects.toThrow(
      /1770032 forbidden \(missing permission — docx:document:readonly: 查看新版文档\)/,
    );
  });
});

const TOKEN_RESPONSE = { code: 0, expire: 7200, msg: 'ok', tenant_access_token: 't-acc' };

/**
 * Answer the token handshake `call()` always performs first, then hand the
 * next response to the endpoint under test.
 */
function mockFetch(appResponse: unknown, status = 200) {
  return vi.fn(async (input: any) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('/auth/v3/tenant_access_token/internal')) {
      return new Response(JSON.stringify(TOKEN_RESPONSE), { status: 200 });
    }
    return new Response(JSON.stringify(appResponse), { status });
  });
}

function appInfo(app: Record<string, unknown>) {
  return { code: 0, data: { app }, msg: 'success' };
}

describe('LarkApiClient.getAppOwnerId', () => {
  let fetchSpy: ReturnType<typeof mockFetch>;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const client = () => new LarkApiClient('cli_app_1', 'secret', 'feishu');

  it('returns the app owner open_id', async () => {
    fetchSpy = mockFetch(
      appInfo({
        app_id: 'cli_app_1',
        creator_id: 'ou_creator_1111',
        owner: { name: 'Lin', owner_id: 'ou_owner_2222', type: 2 },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    await expect(client().getAppOwnerId()).resolves.toEqual({
      openId: 'ou_owner_2222',
      source: 'owner',
    });
  });

  it('asks the app-info endpoint for open_id ids and the required lang', async () => {
    fetchSpy = mockFetch(appInfo({ owner: { owner_id: 'ou_owner_2222' } }));
    vi.stubGlobal('fetch', fetchSpy);

    await client().getAppOwnerId();

    const url = fetchSpy.mock.calls.at(-1)![0] as string;
    expect(url).toContain('/application/v6/applications/cli_app_1');
    expect(url).toContain('user_id_type=open_id');
    // `lang` is a required query parameter; omitting it fails the request.
    expect(url).toContain('lang=');
  });

  it('falls back to the creator when the owner slot is not a person', async () => {
    // A partner- or tenant-owned app puts a non-`ou_` id in `owner`, which can
    // never match an inbound `sender_id.open_id`.
    fetchSpy = mockFetch(
      appInfo({
        creator_id: 'ou_creator_1111',
        owner: { owner_id: 'tenant_abc', type: 0 },
      }),
    );
    vi.stubGlobal('fetch', fetchSpy);

    await expect(client().getAppOwnerId()).resolves.toEqual({
      openId: 'ou_creator_1111',
      source: 'creator',
    });
  });

  it('returns null when neither field carries a user open_id', async () => {
    fetchSpy = mockFetch(appInfo({ app_id: 'cli_app_1', owner: { type: 0 } }));
    vi.stubGlobal('fetch', fetchSpy);

    await expect(client().getAppOwnerId()).resolves.toBeNull();
  });

  it('surfaces a permission failure instead of returning null', async () => {
    // Missing `application:application:self_manage` comes back as a non-zero
    // business code, which `call()` turns into an error — the caller has to be
    // able to tell "no permission" from "no owner on the app".
    fetchSpy = mockFetch({ code: 99_991_672, msg: 'no permission' });
    vi.stubGlobal('fetch', fetchSpy);

    await expect(client().getAppOwnerId()).rejects.toThrow(/99991672|no permission/);
  });
});

describe('LarkApiClient.listAppScopes', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads the app scopes with their grant status and token type', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          data: {
            scopes: [
              { grant_status: 1, scope_name: 'im:message', scope_type: 'tenant' },
              { grant_status: 2, scope_name: 'docx:document:readonly', scope_type: 'tenant' },
              { grant_status: 1, scope_name: 'im:chat:readonly' },
              { grant_status: 1, scope_name: 'contact:user.base:readonly', scope_type: 'user' },
              { grant_status: 1 },
            ],
          },
          msg: 'ok',
        }),
      );
    vi.stubGlobal('fetch', fetchSpy);

    await expect(new LarkApiClient('cli_app', 'secret', 'lark').listAppScopes()).resolves.toEqual([
      { grantStatus: 1, scopeName: 'im:message', scopeType: 'tenant' },
      { grantStatus: 2, scopeName: 'docx:document:readonly', scopeType: 'tenant' },
      { grantStatus: 1, scopeName: 'im:chat:readonly', scopeType: 'tenant' },
      { grantStatus: 1, scopeName: 'contact:user.base:readonly', scopeType: 'user' },
    ]);
    expect(fetchSpy.mock.calls[1][0]).toBe(
      'https://open.larksuite.com/open-apis/application/v6/scopes',
    );
  });

  it('surfaces a Lark error as LarkApiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(jsonResponse({ code: 212_100, msg: 'app not install' })),
    );

    await expect(
      new LarkApiClient('cli_app', 'secret', 'feishu').listAppScopes(),
    ).rejects.toMatchObject({ code: 212_100, name: 'LarkApiError' });
  });
});

describe('LarkApiClient sendMessage', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const reply = () => jsonResponse({ code: 0, data: { message_id: 'om_1' }, msg: 'ok' });

  it('addresses a chat by chat_id by default', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(reply());

    await new LarkApiClient('cli_app', 'secret', 'feishu').sendMessage('oc_chat', 'hi');

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id');
    expect(JSON.parse(init.body).receive_id).toBe('oc_chat');
  });

  it("messages a user's private chat by open_id", async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(reply());

    await expect(
      new LarkApiClient('cli_app', 'secret', 'feishu').sendMessage('ou_owner', 'hi', 'open_id'),
    ).resolves.toMatchObject({ messageId: 'om_1' });

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id');
    expect(JSON.parse(init.body).receive_id).toBe('ou_owner');
  });
});

describe('LarkApiClient.listChatMembers & LarkApiError', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('listChatMembers requests open_id member_id_type with pagination params', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        data: {
          has_more: true,
          items: [{ member_id: 'ou_kai', name: 'Kai' }],
          page_token: 'p2',
        },
        msg: 'ok',
      }),
    );

    const api = new LarkApiClient('cli_app', 'secret', 'feishu');
    await expect(
      api.listChatMembers('oc_group', { pageSize: 100, pageToken: 'p1' }),
    ).resolves.toEqual({
      hasMore: true,
      items: [{ member_id: 'ou_kai', name: 'Kai' }],
      pageToken: 'p2',
    });

    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://open.feishu.cn/open-apis/im/v1/chats/oc_group/members?member_id_type=open_id&page_size=100&page_token=p1',
    );
  });

  it('throws LarkApiError with code, httpStatus, and permissionViolations on business & HTTP errors', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(
        jsonResponse({
          code: 99_991_672,
          error: {
            permission_violations: [{ subject: 'im:chat:readonly', type: 'scope' }],
          },
          msg: 'Access denied',
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ code: 41_050, msg: 'no user authority error' }, 400));

    const api = new LarkApiClient('cli_app', 'secret', 'feishu');

    const permErr = await api.listChatMembers('oc_group').catch((e) => e);
    expect(permErr).toBeInstanceOf(LarkApiError);
    expect(permErr.code).toBe(99_991_672);
    expect(permErr.httpStatus).toBe(200);
    expect(permErr.permissionViolations).toEqual(['im:chat:readonly']);
    expect(larkErrorCode(permErr)).toBe(99_991_672);

    const scopeErr = await api.getUserInfo('ou_ext').catch((e) => e);
    expect(scopeErr).toBeInstanceOf(LarkApiError);
    expect(scopeErr.code).toBe(41_050);
    expect(scopeErr.httpStatus).toBe(400);
    expect(larkErrorCode(scopeErr)).toBe(41_050);

    // Must never misread digits inside an open_id as an error code
    expect(
      larkErrorCode(
        new Error('Lark API GET /contact/v3/users/ou_41050?user_id_type=open_id failed: 500 boom'),
      ),
    ).toBeUndefined();
  });

  it('classifies 230027, 232033, 99991672 and permission payloads via isLarkRosterPermissionError', () => {
    expect(
      isLarkRosterPermissionError(
        new LarkApiError('232033 external chat denied', { code: 232_033, httpStatus: 403 }),
      ),
    ).toBe(true);
    expect(
      isLarkRosterPermissionError(
        new LarkApiError('230027 forbidden', { code: 230_027, httpStatus: 403 }),
      ),
    ).toBe(true);
    expect(
      isLarkRosterPermissionError(
        new LarkApiError('99991672 scope missing', { code: 99_991_672, httpStatus: 403 }),
      ),
    ).toBe(true);
    expect(isLarkRosterPermissionError(new Error('Lark API failed: 232033 no auth'))).toBe(true);
    expect(
      isLarkRosterPermissionError(
        new LarkApiError('scope missing', {
          httpStatus: 403,
          permissionViolations: ['im:chat:readonly'],
        }),
      ),
    ).toBe(true);
    expect(isLarkRosterPermissionError(new LarkApiError('500 internal', { httpStatus: 500 }))).toBe(
      false,
    );
    expect(isLarkRosterPermissionError(new Error('ETIMEDOUT'))).toBe(false);
  });
});

describe('LarkApiClient thread container & reply_in_thread', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('listMessages omits start_time and end_time when containerIdType is thread', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        data: { has_more: false, items: [{ message_id: 'om_1' }] },
        msg: 'ok',
      }),
    );

    const api = new LarkApiClient('cli_app', 'secret', 'feishu');
    const result = await api.listMessages('omt_thread_1', {
      containerIdType: 'thread',
      endTime: '1700009999',
      pageSize: 20,
      sortType: 'ByCreateTimeDesc',
      startTime: '1700000000',
    });

    expect(result.items).toHaveLength(1);
    const url = new URL(fetchMock.mock.calls[1][0]);
    expect(url.pathname).toBe('/open-apis/im/v1/messages');
    expect(url.searchParams.get('container_id_type')).toBe('thread');
    expect(url.searchParams.get('container_id')).toBe('omt_thread_1');
    expect(url.searchParams.get('page_size')).toBe('20');
    expect(url.searchParams.get('sort_type')).toBe('ByCreateTimeDesc');
    expect(url.searchParams.get('start_time')).toBeNull();
    expect(url.searchParams.get('end_time')).toBeNull();
  });

  it('listMessages keeps start_time and end_time for default chat container', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        data: { has_more: false, items: [] },
        msg: 'ok',
      }),
    );

    const api = new LarkApiClient('cli_app', 'secret', 'lark');
    await api.listMessages('oc_chat_1', {
      endTime: '1700009999',
      startTime: '1700000000',
    });

    const url = new URL(fetchMock.mock.calls[1][0]);
    expect(url.searchParams.get('container_id_type')).toBe('chat');
    expect(url.searchParams.get('container_id')).toBe('oc_chat_1');
    expect(url.searchParams.get('start_time')).toBe('1700000000');
    expect(url.searchParams.get('end_time')).toBe('1700009999');
  });

  it('replyMessage includes reply_in_thread: true only when requested', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(jsonResponse({ code: 0, data: { message_id: 'om_r1' }, msg: 'ok' }))
      .mockResolvedValueOnce(jsonResponse({ code: 0, data: { message_id: 'om_r2' }, msg: 'ok' }));

    const api = new LarkApiClient('cli_app', 'secret', 'feishu');
    await api.replyMessage('om_target_1', 'in thread', { replyInThread: true });
    await api.replyMessage('om_target_2', 'flat quote');

    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://open.feishu.cn/open-apis/im/v1/messages/om_target_1/reply',
    );
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      content: JSON.stringify({ text: 'in thread' }),
      msg_type: 'text',
      reply_in_thread: true,
    });

    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({
      content: JSON.stringify({ text: 'flat quote' }),
      msg_type: 'text',
    });
  });

  it('replyMessageWithMsgType posts media replies with optional reply_in_thread', async () => {
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        data: { message_id: 'om_img_reply' },
        msg: 'ok',
      }),
    );

    const api = new LarkApiClient('cli_app', 'secret', 'feishu');
    const res = await api.replyMessageWithMsgType(
      'om_root_1',
      'image',
      JSON.stringify({ image_key: 'img_123' }),
      { replyInThread: true },
    );

    expect(res.messageId).toBe('om_img_reply');
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://open.feishu.cn/open-apis/im/v1/messages/om_root_1/reply',
    );
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      content: JSON.stringify({ image_key: 'img_123' }),
      msg_type: 'image',
      reply_in_thread: true,
    });
  });

  it('retries against fallback rootMessageId when primary target returns 230110', async () => {
    const recalledErr = new LarkApiError('Lark API POST /reply failed: 230110 recalled', {
      code: 230_110,
      httpStatus: 400,
    });
    expect(larkErrorCode(recalledErr)).toBe(230_110);
    expect(larkErrorCode(new Error('message recalled 230110'))).toBe(230_110);

    const target = selectLarkThreadReplyTarget({
      rootMessageId: 'om_root',
      threadId: 'omt_1',
      triggerMessageId: 'om_trigger',
    })!;
    expect(target).toEqual({
      fallbackMessageId: 'om_root',
      messageId: 'om_trigger',
      replyInThread: true,
      threadId: 'omt_1',
    });

    const replyMessage = vi
      .fn()
      .mockRejectedValueOnce(recalledErr)
      .mockResolvedValueOnce({ messageId: 'om_ok', raw: {} });
    const textResult = await replyLarkText({ replyMessage }, target, 'hello');
    expect(textResult.messageId).toBe('om_ok');
    expect(replyMessage).toHaveBeenNthCalledWith(1, 'om_trigger', 'hello', { replyInThread: true });
    expect(replyMessage).toHaveBeenNthCalledWith(2, 'om_root', 'hello', { replyInThread: true });

    const replyMessageWithMsgType = vi
      .fn()
      .mockRejectedValueOnce(recalledErr)
      .mockResolvedValueOnce({ messageId: 'om_media_ok', raw: {} });
    const mediaResult = await replyLarkMedia(
      { replyMessageWithMsgType },
      target,
      'file',
      JSON.stringify({ file_key: 'f_1' }),
    );
    expect(mediaResult.messageId).toBe('om_media_ok');
    expect(replyMessageWithMsgType).toHaveBeenNthCalledWith(
      1,
      'om_trigger',
      'file',
      JSON.stringify({ file_key: 'f_1' }),
      { replyInThread: true },
    );
    expect(replyMessageWithMsgType).toHaveBeenNthCalledWith(
      2,
      'om_root',
      'file',
      JSON.stringify({ file_key: 'f_1' }),
      { replyInThread: true },
    );
  });

  it('resolves a live message via listMessages for rootless omt_xxx targets or when all known targets are recalled', async () => {
    const rootless = selectLarkThreadReplyTarget({ threadId: 'omt_1' })!;
    expect(rootless).toEqual({
      fallbackMessageId: undefined,
      messageId: undefined,
      replyInThread: true,
      threadId: 'omt_1',
    });

    const listMessages = vi.fn().mockResolvedValue({
      hasMore: false,
      items: [
        { deleted: true, message_id: 'om_deleted' },
        { deleted: false, message_id: 'om_live' },
      ],
    });
    const replyMessage = vi.fn().mockResolvedValue({ messageId: 'om_sent', raw: {} });

    const res = await replyLarkText({ listMessages, replyMessage }, rootless, 'hello');
    expect(res.messageId).toBe('om_sent');
    expect(listMessages).toHaveBeenCalledWith('omt_1', {
      containerIdType: 'thread',
      pageSize: 20,
      sortType: 'ByCreateTimeDesc',
    });
    expect(replyMessage).toHaveBeenCalledWith('om_live', 'hello', { replyInThread: true });
  });

  it('paginates listMessages up to 3 pages of 20 to find a non-deleted anchor and chains upstream errors', async () => {
    const rootless = selectLarkThreadReplyTarget({ threadId: 'omt_paged' })!;
    const listMessages = vi
      .fn()
      .mockResolvedValueOnce({
        hasMore: true,
        items: [{ deleted: true, message_id: 'om_del_1' }],
        pageToken: 'tok_2',
      })
      .mockResolvedValueOnce({
        hasMore: false,
        items: [{ deleted: false, message_id: 'om_live_p2' }],
      });
    const replyMessage = vi.fn().mockResolvedValue({ messageId: 'om_sent_p2', raw: {} });

    const res = await replyLarkText({ listMessages, replyMessage }, rootless, 'hello');
    expect(res.messageId).toBe('om_sent_p2');
    expect(listMessages).toHaveBeenNthCalledWith(1, 'omt_paged', {
      containerIdType: 'thread',
      pageSize: 20,
      sortType: 'ByCreateTimeDesc',
    });
    expect(listMessages).toHaveBeenNthCalledWith(2, 'omt_paged', {
      containerIdType: 'thread',
      pageSize: 20,
      pageToken: 'tok_2',
      sortType: 'ByCreateTimeDesc',
    });
    expect(replyMessage).toHaveBeenCalledWith('om_live_p2', 'hello', { replyInThread: true });

    const upstreamErr = new LarkApiError('Lark API GET /im/v1/messages failed: 230027 denied', {
      code: 230_027,
      httpStatus: 403,
    });
    const failingList = vi.fn().mockRejectedValueOnce(upstreamErr);
    const err = await replyLarkText({ listMessages: failingList, replyMessage }, rootless, 'hi')
      .then(() => undefined)
      .catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain('Failed to resolve active reply target in Lark thread omt_paged');
    expect(err.message).toContain('230027');
    expect(err.cause).toBe(upstreamErr);
  });

  it('throws an explicit error when a rootless omt_xxx thread has no non-deleted messages', async () => {
    const rootless = selectLarkThreadReplyTarget({ threadId: 'omt_empty' })!;
    const listMessages = vi.fn().mockResolvedValue({
      hasMore: false,
      items: [{ deleted: true, message_id: 'om_deleted' }],
    });
    const replyMessage = vi.fn();

    await expect(replyLarkText({ listMessages, replyMessage }, rootless, 'hello')).rejects.toThrow(
      'Cannot post to Lark thread omt_empty: no active reply target message found',
    );
    expect(replyMessage).not.toHaveBeenCalled();
  });

  it('does not retry non-230110 errors on replyLarkText', async () => {
    const replyMessage = vi
      .fn()
      .mockRejectedValueOnce(new LarkApiError('rate limit', { code: 99_991_400, httpStatus: 429 }));
    const target = selectLarkThreadReplyTarget({
      rootMessageId: 'om_root',
      threadId: 'omt_1',
      triggerMessageId: 'om_trigger',
    })!;

    await expect(replyLarkText({ replyMessage }, target, 'hello')).rejects.toThrow('rate limit');
    expect(replyMessage).toHaveBeenCalledTimes(1);
  });
});
