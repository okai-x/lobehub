import { describe, expect, it } from 'vitest';

import {
  commentElementsFromMarkdown,
  decodeDocCommentReplyId,
  decodeDocCommentThreadId,
  defaultLarkTenantDomain,
  encodeDocCommentReplyId,
  encodeDocCommentThreadId,
  fileUrlFor,
  parseDocCommentEvent,
  renderCommentReplyText,
  replyMentionsUser,
} from './docComment';
import { decodeLarkThreadId, encodeLarkThreadId } from './threadId';

describe('doc-comment thread IDs', () => {
  it.each([
    ['feishu', 'docx', 'doxcn123', 'c_1'],
    ['lark', 'doc', 'doccn456', 'c_2'],
    ['feishu', 'sheet', 'shtcn789', 'c_3'],
    ['feishu', 'bitable', 'bascn000', 'c_4'],
    ['lark', 'slides', 'sldcn111', 'c_5'],
    ['feishu', 'file', 'boxcn222', 'c_6'],
  ] as const)('round-trips encode/decode for %s %s', (platform, fileType, fileToken, commentId) => {
    const ref = { commentId, fileToken, fileType };
    const encoded = encodeDocCommentThreadId(platform, ref);
    expect(encoded).toBe(`${platform}:doc:${fileType}:${fileToken}:comment:${commentId}`);
    expect(decodeDocCommentThreadId(encoded)).toEqual({ platform, ref });

    const threadObj = { chatId: fileToken, kind: 'doc-comment' as const, platform, ref };
    expect(encodeLarkThreadId(threadObj)).toBe(encoded);
    expect(decodeLarkThreadId(encoded)).toEqual(threadObj);
  });

  it('rejects unknown or malformed thread IDs instead of decoding as legacy chat IDs', () => {
    expect(decodeDocCommentThreadId('feishu:doc:wiki:wik1:comment:c1')).toBeNull();
    expect(decodeDocCommentThreadId('feishu:doc:docx:dox1:other:c1')).toBeNull();
    expect(decodeDocCommentThreadId('feishu:doc:docx::comment:c1')).toBeNull();
    expect(decodeDocCommentThreadId('feishu:doc:docx:dox1:comment:')).toBeNull();

    expect(() => decodeLarkThreadId('feishu:doc:wiki:wik1:comment:c1')).toThrow();
    expect(() => decodeLarkThreadId('feishu:doc:docx:dox1')).toThrow();
    expect(() => decodeLarkThreadId('feishu:unknown:foo:bar')).toThrow();
    expect(() => decodeLarkThreadId('lark:p2p:oc_1:extra')).toThrow();
    expect(() => decodeLarkThreadId('feishu:group:oc_1:bogus:x')).toThrow();
  });

  it('round-trips anchored and whole-document reply IDs', () => {
    const anchored = encodeDocCommentReplyId({ commentId: 'c_1', replyId: 'r_1', whole: false });
    expect(anchored).toBe('r_1');
    expect(decodeDocCommentReplyId(anchored, 'c_1')).toEqual({
      commentId: 'c_1',
      replyId: 'r_1',
      whole: false,
    });

    const whole = encodeDocCommentReplyId({
      commentId: 'c_new',
      mentionOpenId: 'ou_alice',
      replyId: 'r_new',
      whole: true,
    });
    expect(whole).toBe('whole:c_new:r_new:ou_alice');
    expect(decodeDocCommentReplyId(whole, 'c_orig')).toEqual({
      commentId: 'c_new',
      mentionOpenId: 'ou_alice',
      replyId: 'r_new',
      whole: true,
    });
  });
});

describe('parseDocCommentEvent', () => {
  it('parses the standard SDK payload with nested notice_meta', () => {
    const parsed = parseDocCommentEvent({
      comment_id: '7398001',
      is_mentioned: true,
      notice_meta: {
        file_token: 'doxcnABC',
        file_type: 'docx',
        from_user_id: { open_id: 'ou_alice', union_id: 'on_1', user_id: 'u_1' },
        from_user_type: 'user',
        notice_type: 'add_comment',
        to_user_id: { open_id: 'ou_bot' },
      },
      reply_id: '7398002',
    });

    expect(parsed).toEqual({
      fromOpenId: 'ou_alice',
      fromUserType: 'user',
      isMentioned: true,
      noticeType: 'add_comment',
      ref: { commentId: '7398001', fileToken: 'doxcnABC', fileType: 'docx' },
      replyId: '7398002',
    });
  });

  it('parses the live payload layout with top-level file fields and nested is_mentioned / bot user type', () => {
    const parsed = parseDocCommentEvent({
      comment_id: '7398010',
      file_token: 'bascnXYZ',
      file_type: 'bitable',
      from_user_id: { open_id: 'ou_bot' },
      notice_meta: {
        from_user_type: 'bot',
        is_mentioned: false,
        notice_type: 'add_reply',
      },
      reply_id: '7398011',
    });

    expect(parsed).toEqual({
      fromOpenId: 'ou_bot',
      fromUserType: 'bot',
      isMentioned: false,
      noticeType: 'add_reply',
      ref: { commentId: '7398010', fileToken: 'bascnXYZ', fileType: 'bitable' },
      replyId: '7398011',
    });
  });

  it('returns null for missing required fields or unsupported file types', () => {
    expect(parseDocCommentEvent(null)).toBeNull();
    expect(parseDocCommentEvent('not-an-object')).toBeNull();
    // Missing comment_id
    expect(
      parseDocCommentEvent({
        notice_meta: {
          file_token: 'doxcn1',
          file_type: 'docx',
          from_user_id: { open_id: 'ou_1' },
          notice_type: 'add_comment',
        },
      }),
    ).toBeNull();
    // Missing file_token
    expect(
      parseDocCommentEvent({
        comment_id: 'c_1',
        notice_meta: {
          file_type: 'docx',
          from_user_id: { open_id: 'ou_1' },
          notice_type: 'add_comment',
        },
      }),
    ).toBeNull();
    // Missing from_user_id.open_id
    expect(
      parseDocCommentEvent({
        comment_id: 'c_1',
        notice_meta: {
          file_token: 'doxcn1',
          file_type: 'docx',
          from_user_id: {},
          notice_type: 'add_comment',
        },
      }),
    ).toBeNull();
    // Unsupported file_type
    expect(
      parseDocCommentEvent({
        comment_id: 'c_1',
        notice_meta: {
          file_token: 'mincn1',
          file_type: 'minutes',
          from_user_id: { open_id: 'ou_1' },
          notice_type: 'add_comment',
        },
      }),
    ).toBeNull();
    // Invalid notice_type
    expect(
      parseDocCommentEvent({
        comment_id: 'c_1',
        notice_meta: {
          file_token: 'doxcn1',
          file_type: 'docx',
          from_user_id: { open_id: 'ou_1' },
          notice_type: 'delete_comment',
        },
      }),
    ).toBeNull();
  });
});

describe('fileUrlFor', () => {
  it('maps each file type to its Feishu/Lark URL path', () => {
    expect(fileUrlFor({ fileToken: 'dox1', fileType: 'docx' }, 'acme.feishu.cn')).toBe(
      'https://acme.feishu.cn/docx/dox1',
    );
    expect(fileUrlFor({ fileToken: 'doc1', fileType: 'doc' }, 'https://acme.feishu.cn/')).toBe(
      'https://acme.feishu.cn/doc/doc1',
    );
    expect(
      fileUrlFor({ fileToken: 'sht1', fileType: 'sheet' }, defaultLarkTenantDomain('feishu')),
    ).toBe('https://feishu.cn/sheets/sht1');
    expect(
      fileUrlFor({ fileToken: 'bas1', fileType: 'bitable' }, defaultLarkTenantDomain('lark')),
    ).toBe('https://larksuite.com/base/bas1');
    expect(fileUrlFor({ fileToken: 'sld1', fileType: 'slides' }, 'feishu.cn')).toBe(
      'https://feishu.cn/slides/sld1',
    );
    expect(fileUrlFor({ fileToken: 'fil1', fileType: 'file' }, 'feishu.cn')).toBe(
      'https://feishu.cn/file/fil1',
    );
  });
});

describe('replyMentionsUser and renderCommentReplyText', () => {
  const reply = {
    content: {
      elements: [
        { person: { user_id: 'ou_bot' }, type: 'person' as const },
        { text_run: { text: ' please ask ' }, type: 'text_run' as const },
        { person: { user_id: 'ou_bob' }, type: 'person' as const },
        { text_run: { text: ' about ' }, type: 'text_run' as const },
        { docs_link: { url: 'https://acme.feishu.cn/docx/dox9' }, type: 'docs_link' as const },
      ],
    },
    replyId: 'r_1',
    userId: 'ou_alice',
  };

  it('detects mentions by person element open_id', () => {
    expect(replyMentionsUser(reply, 'ou_bot')).toBe(true);
    expect(replyMentionsUser(reply, 'ou_bob')).toBe(true);
    expect(replyMentionsUser(reply, 'ou_nobody')).toBe(false);
  });

  it('strips the bot mention while preserving other mentions as names, doc links, and newlines', () => {
    const rendered = renderCommentReplyText(reply, {
      resolveUserName: (id) => (id === 'ou_bob' ? 'Bob' : undefined),
      stripUserId: 'ou_bot',
    });
    expect(rendered).toBe('please ask @Bob about https://acme.feishu.cn/docx/dox9');

    const multiline = renderCommentReplyText(
      {
        content: {
          elements: [
            { person: { user_id: 'ou_bot' }, type: 'person' },
            { text_run: { text: ' line 1\n\n  indented line 2\nline 3' }, type: 'text_run' },
          ],
        },
        replyId: 'r_ml',
      },
      { stripUserId: 'ou_bot' },
    );
    expect(multiline).toBe('line 1\n\n  indented line 2\nline 3');
  });
});

describe('commentElementsFromMarkdown', () => {
  it('flattens Markdown formatting and emits docs_link elements for Feishu/Lark URLs', () => {
    const chunks = commentElementsFromMarkdown(
      '### Summary\n**Owner**: Alice\nSee https://acme.feishu.cn/docx/dox123 for details.',
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toEqual([
      { text_run: { text: 'Summary\nOwner: Alice\nSee ' }, type: 'text_run' },
      { docs_link: { url: 'https://acme.feishu.cn/docx/dox123' }, type: 'docs_link' },
      { text_run: { text: ' for details.' }, type: 'text_run' },
    ]);
  });

  it('preserves snake_case identifiers, __init__, paths, branch names, code fences, and lists without corruption', () => {
    const input = [
      '### Checklist',
      '- Check `foo_bar_baz`, `__init__`, and `src/__tests__/my_file.ts`',
      '- Also inspect bare foo_bar_baz, __init__, foo__bar__baz, and feat/lark_doc_comment',
      '',
      '```python',
      '# keep python comment and dashes',
      'def __init__(self, foo_bar):',
      '    return foo_bar * 2',
      '---',
      '```',
      '',
      '1. **First item** with *emphasis*',
      '2. __two words__ bold',
    ].join('\n');

    const chunks = commentElementsFromMarkdown(input);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toEqual([
      {
        text_run: {
          text: [
            'Checklist',
            '- Check foo_bar_baz, __init__, and src/__tests__/my_file.ts',
            '- Also inspect bare foo_bar_baz, __init__, foo__bar__baz, and feat/lark_doc_comment',
            '',
            '# keep python comment and dashes',
            'def __init__(self, foo_bar):',
            '    return foo_bar * 2',
            '---',
            '',
            '1. First item with emphasis',
            '2. two words bold',
          ].join('\n'),
        },
        type: 'text_run',
      },
    ]);
  });

  it('prepends a person mention when mentionOpenId is provided', () => {
    const chunks = commentElementsFromMarkdown('Done!', { mentionOpenId: 'ou_alice' });
    expect(chunks).toEqual([
      [
        { person: { user_id: 'ou_alice' }, type: 'person' },
        { text_run: { text: ' ' }, type: 'text_run' },
        { text_run: { text: 'Done!' }, type: 'text_run' },
      ],
    ]);
  });

  it('splits long answers into chunks respecting ≤4000 chars and ≤100 elements per reply', () => {
    const longAnswer = Array.from(
      { length: 12 },
      (_, i) => `Paragraph ${i}: ${'x'.repeat(800)}`,
    ).join('\n\n');
    const chunks = commentElementsFromMarkdown(longAnswer);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(100);
      const totalChars = chunk.reduce(
        (sum, el) => sum + (el.type === 'text_run' ? el.text_run.text.length : 0),
        0,
      );
      expect(totalChars).toBeLessThanOrEqual(4000);
    }
  });

  it('splits replies exceeding 100 elements into multiple chunks', () => {
    const manyLinks = Array.from(
      { length: 65 },
      (_, i) => `item ${i} https://acme.feishu.cn/docx/dox${i}`,
    ).join('\n');
    const chunks = commentElementsFromMarkdown(manyLinks);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(100);
    }
  });
});
