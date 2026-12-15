import { LarkApiClient, LarkApiError } from '@lobechat/chat-adapter-feishu';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearFeishuConversationContextCaches,
  fetchFeishuConversationContext,
} from './conversationContext';
import { clearDocCommentFileUrlCache } from './docCommentFileUrl';
import { clearFeishuIdentityCaches } from './identityDirectory';

describe('fetchFeishuConversationContext — doc comments', () => {
  afterEach(() => {
    clearFeishuConversationContextCaches();
    clearDocCommentFileUrlCache();
    clearFeishuIdentityCaches();
    vi.restoreAllMocks();
  });

  it('includes comment replies, quote (for docx), and real tenant file URL without calling IM APIs', async () => {
    const api = new LarkApiClient('cli_app', 'sec', 'feishu');
    const listMessagesSpy = vi.spyOn(api, 'listMessages');
    const listChatMembersSpy = vi.spyOn(api, 'listChatMembers');
    vi.spyOn(api, 'getBotInfo').mockResolvedValue({ app_name: 'MyBot', open_id: 'ou_bot' });
    vi.spyOn(api, 'getFileMeta').mockResolvedValue({
      docToken: 'doxcn1',
      docType: 'docx',
      url: 'https://acme.feishu.cn/docx/doxcn1',
    });
    vi.spyOn(api, 'getComment').mockResolvedValue({
      commentId: 'c_1',
      isSolved: false,
      isWhole: false,
      quote: 'PranaLabs/infra',
      replies: [],
      userId: 'ou_alice',
    });
    vi.spyOn(api, 'listCommentReplies').mockResolvedValue([
      {
        content: {
          elements: [{ text_run: { text: 'Initial context in this thread' }, type: 'text_run' }],
        },
        createTime: 1_700_000_000,
        replyId: 'r_1',
        userId: 'ou_alice',
      },
      {
        content: {
          elements: [
            { person: { user_id: 'ou_bot' }, type: 'person' },
            { text_run: { text: ' current trigger reply' }, type: 'text_run' },
          ],
        },
        createTime: 1_700_000_060,
        replyId: 'r_2',
        userId: 'ou_bob',
      },
    ]);
    vi.spyOn(api, 'getUserInfo').mockImplementation(async (openId) => {
      if (openId === 'ou_alice') return { name: 'Alice' };
      return null;
    });

    const result = await fetchFeishuConversationContext(
      { api, applicationId: 'cli_app', platform: 'feishu' },
      {
        excludedMessageIds: new Set(['r_2']),
        platformThreadId: 'feishu:doc:docx:doxcn1:comment:c_1',
        upToTimestampMs: 1_700_000_060_000,
      },
    );

    expect(result.hasHistoryAccess).toBe(true);
    expect(result.promptXml).toBeDefined();
    expect(result.promptXml).toContain('<doc_comment_context ');
    expect(result.promptXml).toContain('file_type="docx"');
    expect(result.promptXml).toContain('file_url="https://acme.feishu.cn/docx/doxcn1"');
    expect(result.promptXml).toContain('PranaLabs/infra');
    expect(result.promptXml).toContain('Initial context in this thread');
    expect(result.promptXml).toContain('from="Alice"');
    expect(result.promptXml).not.toContain('current trigger reply');

    expect(listMessagesSpy).not.toHaveBeenCalled();
    expect(listChatMembersSpy).not.toHaveBeenCalled();
  });

  it('excludes whole-comment bot receipts (whole:<commentId>:<replyId>[:<mention>]) and attributes own unexcluded bot replies as self agent', async () => {
    const api = new LarkApiClient('cli_app', 'sec', 'lark');
    vi.spyOn(api, 'getBotInfo').mockResolvedValue({ app_name: 'InfraBot', open_id: 'ou_self_bot' });
    vi.spyOn(api, 'getFileMeta').mockResolvedValue({
      docToken: 'doxcnW',
      docType: 'docx',
      url: 'https://acme.jp.larksuite.com/docx/doxcnW',
    });
    vi.spyOn(api, 'getComment').mockResolvedValue({
      commentId: 'c_w',
      isWhole: true,
      replies: [],
    });
    vi.spyOn(api, 'listCommentReplies').mockResolvedValue([
      {
        content: {
          elements: [{ text_run: { text: 'Persisted whole-comment reply' }, type: 'text_run' }],
        },
        createTime: 1_700_000_010,
        replyId: 'r_persisted_bot',
        userId: 'ou_self_bot',
      },
      {
        content: {
          elements: [{ text_run: { text: 'Earlier bot reply before receipt' }, type: 'text_run' }],
        },
        createTime: 1_700_000_020,
        replyId: 'r_unexcluded_bot',
        userId: 'ou_self_bot',
      },
      {
        content: { elements: [{ text_run: { text: 'Other participant note' }, type: 'text_run' }] },
        createTime: 1_700_000_030,
        replyId: 'r_other',
        userId: 'ou_other_bot_or_user',
      },
    ]);
    vi.spyOn(api, 'getUserInfo').mockResolvedValue(null);

    const result = await fetchFeishuConversationContext(
      { api, applicationId: 'cli_app', platform: 'lark' },
      {
        currentAgentName: 'InfraBot',
        excludedMessageIds: new Set(['whole:c_new:r_persisted_bot:ou_alice']),
        platformThreadId: 'lark:doc:docx:doxcnW:comment:c_w',
        upToTimestampMs: 1_700_000_060_000,
      },
    );

    expect(result.promptXml).not.toContain('Persisted whole-comment reply');
    expect(result.promptXml).toContain('Earlier bot reply before receipt');
    expect(result.promptXml).toContain(
      'id="r_unexcluded_bot" from="InfraBot" author_id="ou_self_bot" type="agent" self="true"',
    );
    expect(result.promptXml).toContain(
      'id="r_other" from="ou_other_bot_or_user" author_id="ou_other_bot_or_user" type="user"',
    );
  });

  it('enforces afterTimestampMs (/new reset floor) and upToTimestampMs (trigger ceiling)', async () => {
    const api = new LarkApiClient('cli_app', 'sec', 'feishu');
    vi.spyOn(api, 'getBotInfo').mockResolvedValue({ open_id: 'ou_bot' });
    vi.spyOn(api, 'getFileMeta').mockResolvedValue({
      docToken: 'doxcnBounds',
      docType: 'docx',
      url: 'https://acme.feishu.cn/docx/doxcnBounds',
    });
    vi.spyOn(api, 'getComment').mockResolvedValue({
      commentId: 'c_b',
      isWhole: false,
      replies: [],
    });
    vi.spyOn(api, 'listCommentReplies').mockResolvedValue([
      {
        content: { elements: [{ text_run: { text: 'Before reset' }, type: 'text_run' }] },
        createTime: 1_700_000_050,
        replyId: 'r_before',
        userId: 'ou_alice',
      },
      {
        content: { elements: [{ text_run: { text: 'At reset floor' }, type: 'text_run' }] },
        createTime: 1_700_000_100,
        replyId: 'r_at_floor',
        userId: 'ou_alice',
      },
      {
        content: { elements: [{ text_run: { text: 'Inside window' }, type: 'text_run' }] },
        createTime: 1_700_000_150,
        replyId: 'r_in',
        userId: 'ou_alice',
      },
      {
        content: { elements: [{ text_run: { text: 'After ceiling' }, type: 'text_run' }] },
        createTime: 1_700_000_250,
        replyId: 'r_after',
        userId: 'ou_alice',
      },
    ]);
    vi.spyOn(api, 'getUserInfo').mockResolvedValue({ name: 'Alice' });

    const result = await fetchFeishuConversationContext(
      { api, applicationId: 'cli_app', platform: 'feishu' },
      {
        afterTimestampMs: 1_700_000_100_000,
        excludedMessageIds: new Set(),
        platformThreadId: 'feishu:doc:docx:doxcnBounds:comment:c_b',
        upToTimestampMs: 1_700_000_200_000,
      },
    );

    expect(result.promptXml).not.toContain('Before reset');
    expect(result.promptXml).not.toContain('At reset floor');
    expect(result.promptXml).toContain('Inside window');
    expect(result.promptXml).not.toContain('After ceiling');
  });

  it('falls back to default-domain sheet link when getFileMeta fails and omits quote for sheet', async () => {
    const api = new LarkApiClient('cli_app', 'sec', 'lark');
    vi.spyOn(api, 'getBotInfo').mockResolvedValue({ open_id: 'ou_bot' });
    vi.spyOn(api, 'getFileMeta').mockRejectedValue(new Error('99991672 missing metadata scope'));
    vi.spyOn(api, 'getComment').mockResolvedValue({
      commentId: 'c_2',
      isWhole: false,
      quote: 'should-be-ignored-for-sheet',
      replies: [],
    });
    vi.spyOn(api, 'listCommentReplies').mockResolvedValue([
      {
        content: { elements: [{ text_run: { text: 'Check cell B4' }, type: 'text_run' }] },
        createTime: 1_700_000_100,
        replyId: 'r_1',
        userId: 'ou_alice',
      },
    ]);
    vi.spyOn(api, 'getUserInfo').mockResolvedValue({ name: 'Alice' });

    const sheetResult = await fetchFeishuConversationContext(
      { api, applicationId: 'cli_app', platform: 'lark' },
      {
        excludedMessageIds: new Set(),
        platformThreadId: 'lark:doc:sheet:shtcn9:comment:c_2',
        upToTimestampMs: 1_700_000_200_000,
      },
    );

    expect(sheetResult.promptXml).toContain('file_type="sheet"');
    expect(sheetResult.promptXml).toContain('file_url="https://larksuite.com/sheets/shtcn9"');
    expect(sheetResult.promptXml).toContain('Check cell B4');
    expect(sheetResult.promptXml).not.toContain('should-be-ignored-for-sheet');
  });

  it('reports hasHistoryAccess=false when Drive comment API denies permission (1069303)', async () => {
    const api = new LarkApiClient('cli_app', 'sec', 'feishu');
    const denied = new LarkApiError('Lark API failed: 1069303 forbidden', {
      code: 1_069_303,
      httpStatus: 403,
    });
    vi.spyOn(api, 'getBotInfo').mockResolvedValue({ open_id: 'ou_bot' });
    vi.spyOn(api, 'getFileMeta').mockResolvedValue(null);
    vi.spyOn(api, 'getComment').mockRejectedValue(denied);
    vi.spyOn(api, 'listCommentReplies').mockRejectedValue(denied);

    const result = await fetchFeishuConversationContext(
      { api, applicationId: 'cli_app', platform: 'feishu' },
      {
        excludedMessageIds: new Set(),
        platformThreadId: 'feishu:doc:docx:doxcnDenied:comment:c_1',
        upToTimestampMs: Date.now(),
      },
    );

    expect(result).toEqual({ hasHistoryAccess: false });
  });
});
