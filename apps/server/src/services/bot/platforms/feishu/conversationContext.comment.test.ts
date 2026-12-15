import { LarkApiClient, LarkApiError } from '@lobechat/chat-adapter-feishu';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearFeishuConversationContextCaches,
  fetchFeishuConversationContext,
} from './conversationContext';
import { clearFeishuIdentityCaches } from './identityDirectory';

describe('fetchFeishuConversationContext — doc comments', () => {
  afterEach(() => {
    clearFeishuConversationContextCaches();
    clearFeishuIdentityCaches();
    vi.restoreAllMocks();
  });

  it('includes comment replies, quote (for docx), and file link without calling IM APIs', async () => {
    const api = new LarkApiClient('cli_app', 'sec', 'feishu');
    const listMessagesSpy = vi.spyOn(api, 'listMessages');
    const listChatMembersSpy = vi.spyOn(api, 'listChatMembers');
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
    expect(result.promptXml).toContain('file_url="https://feishu.cn/docx/doxcn1"');
    expect(result.promptXml).toContain('PranaLabs/infra');
    expect(result.promptXml).toContain('Initial context in this thread');
    expect(result.promptXml).toContain('from="Alice"');
    expect(result.promptXml).not.toContain('current trigger reply');

    expect(listMessagesSpy).not.toHaveBeenCalled();
    expect(listChatMembersSpy).not.toHaveBeenCalled();
  });

  it('builds sheet and bitable links and omits quote for non-doc/docx files', async () => {
    const api = new LarkApiClient('cli_app', 'sec', 'lark');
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
