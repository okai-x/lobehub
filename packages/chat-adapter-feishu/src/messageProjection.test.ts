import { describe, expect, it } from 'vitest';

import {
  expandLarkMentions,
  projectLarkRestMessage,
  projectLarkWebhookMessage,
} from './messageProjection';
import type { LarkMessageBody } from './types';

describe('expandLarkMentions', () => {
  it('expands @_user_1 vs @_user_10 and @_all in a single pass without prefix corruption', () => {
    const mentions = [
      { id: { open_id: 'ou_1' }, key: '@_user_1', name: 'Alice' },
      { id: { open_id: 'ou_10' }, key: '@_user_10', name: 'Kai' },
    ];

    expect(expandLarkMentions('Hi @_user_10 and @_user_1, cc @_all!', mentions)).toBe(
      'Hi @Kai and @Alice, cc @all!',
    );
  });

  it('never re-substitutes replacement names that contain @_user_k tokens', () => {
    const mentions = [
      { id: { open_id: 'ou_1' }, key: '@_user_1', name: 'Trick @_user_2' },
      { id: { open_id: 'ou_2' }, key: '@_user_2', name: 'Bob' },
    ];

    expect(expandLarkMentions('Hello @_user_1 and @_user_2', mentions)).toBe(
      'Hello @Trick @_user_2 and @Bob',
    );
  });

  it('preserves unmapped @_user_k placeholders neutrally', () => {
    const mentions = [{ id: { open_id: 'ou_1' }, key: '@_user_1', name: 'Alice' }];

    expect(expandLarkMentions('@_user_1 pinged @_user_99 and @_all', mentions)).toBe(
      '@Alice pinged @_user_99 and @all',
    );
  });

  it('strips leading self-mention token(s) and IM whitespace while expanding remaining mentions', () => {
    const mentions = [
      { id: { open_id: 'ou_bot' }, key: '@_user_1', name: 'PMBot' },
      { id: { open_id: 'ou_alice' }, key: '@_user_2', name: 'Alice' },
      { id: { open_id: 'ou_ten' }, key: '@_user_10', name: 'Ten' },
    ];

    expect(
      expandLarkMentions('@_user_1 /new', mentions, { stripLeadingSelfOpenId: 'ou_bot' }),
    ).toBe('/new');

    expect(
      expandLarkMentions('  @_user_1\u2005@_user_1\u3000/status', mentions, {
        stripLeadingSelfOpenId: 'ou_bot',
      }),
    ).toBe('/status');

    expect(
      expandLarkMentions('@_user_1 @_user_2 hi', mentions, { stripLeadingSelfOpenId: 'ou_bot' }),
    ).toBe('@Alice hi');

    // Must NOT strip @_user_10 when @_user_1 is self!
    expect(
      expandLarkMentions('@_user_10 hello @_user_1', mentions, {
        stripLeadingSelfOpenId: 'ou_bot',
      }),
    ).toBe('@Ten hello @PMBot');
  });
});

describe('projectLarkWebhookMessage', () => {
  const baseMessage = (overrides: Partial<LarkMessageBody> = {}): LarkMessageBody => ({
    chat_id: 'oc_group_1',
    chat_type: 'group',
    content: JSON.stringify({ text: 'hello' }),
    create_time: '1700000000000',
    message_id: 'om_1',
    message_type: 'text',
    ...overrides,
  });

  it('normalizes "@Bot /new" identically across text and rich-text post', () => {
    const textProj = projectLarkWebhookMessage(
      baseMessage({
        content: JSON.stringify({ text: '@_user_1 /new' }),
        mentions: [{ id: { open_id: 'ou_bot' }, key: '@_user_1', name: 'PMBot' }],
        message_type: 'text',
      }),
      { sender_id: { open_id: 'ou_human' }, sender_type: 'user' },
      { botUserId: 'ou_bot', stripLeadingSelfOpenId: 'ou_bot' },
    );

    const postProj = projectLarkWebhookMessage(
      baseMessage({
        content: JSON.stringify({
          content: [
            [
              { tag: 'at', user_id: 'ou_bot', user_name: 'PMBot' },
              { tag: 'text', text: ' /new' },
            ],
          ],
          title: '',
        }),
        mentions: [{ id: { open_id: 'ou_bot' }, key: '@_user_1', name: 'PMBot' }],
        message_type: 'post',
      }),
      { sender_id: { open_id: 'ou_human' }, sender_type: 'user' },
      { botUserId: 'ou_bot', stripLeadingSelfOpenId: 'ou_bot' },
    );

    expect(textProj.text).toBe('/new');
    expect(postProj.text).toBe('/new');
    expect(textProj.isBotMentioned).toBe(true);
    expect(postProj.isBotMentioned).toBe(true);
  });

  it('normalizes "@Bot @Alice hi" to "@Alice hi" across text and rich-text post', () => {
    const textProj = projectLarkWebhookMessage(
      baseMessage({
        content: JSON.stringify({ text: '@_user_1 @_user_2 hi' }),
        mentions: [
          { id: { open_id: 'ou_bot' }, key: '@_user_1', name: 'PMBot' },
          { id: { open_id: 'ou_alice' }, key: '@_user_2', name: 'Alice' },
        ],
        message_type: 'text',
      }),
      { sender_id: { open_id: 'ou_human' }, sender_type: 'user' },
      { botUserId: 'ou_bot', stripLeadingSelfOpenId: 'ou_bot' },
    );

    const postProj = projectLarkWebhookMessage(
      baseMessage({
        content: JSON.stringify({
          content: [
            [
              { tag: 'at', user_id: 'ou_bot', user_name: 'PMBot' },
              { tag: 'text', text: ' ' },
              { tag: 'at', user_id: 'ou_alice', user_name: 'Alice' },
              { tag: 'text', text: ' hi' },
            ],
          ],
          title: '',
        }),
        mentions: [
          { id: { open_id: 'ou_bot' }, key: '@_user_1', name: 'PMBot' },
          { id: { open_id: 'ou_alice' }, key: '@_user_2', name: 'Alice' },
        ],
        message_type: 'post',
      }),
      { sender_id: { open_id: 'ou_human' }, sender_type: 'user' },
      { botUserId: 'ou_bot', stripLeadingSelfOpenId: 'ou_bot' },
    );

    expect(textProj.text).toBe('@Alice hi');
    expect(postProj.text).toBe('@Alice hi');
  });

  it('resolves Feishu webhook post keyed at nodes with empty user_name without losing mentions', () => {
    const postProj = projectLarkWebhookMessage(
      baseMessage({
        content: JSON.stringify({
          content: [
            [
              { tag: 'at', user_id: '@_user_1', user_name: '' },
              { tag: 'at', user_id: '@_user_2', user_name: '' },
              { tag: 'text', text: ' hi' },
            ],
          ],
          title: '',
        }),
        mentions: [
          { id: { open_id: 'ou_bot' }, key: '@_user_1', name: 'PMBot' },
          { id: { open_id: 'ou_alice' }, key: '@_user_2', name: 'Alice' },
        ],
        message_type: 'post',
      }),
      { sender_id: { open_id: 'ou_human' }, sender_type: 'user' },
      { botUserId: 'ou_bot', stripLeadingSelfOpenId: 'ou_bot' },
    );

    expect(postProj.text).toBe('@Alice hi');
    expect(postProj.isBotMentioned).toBe(true);
  });

  it('strips leading markdown <at> self-mentions in post content_v2 so slash commands survive', () => {
    const byKey = projectLarkWebhookMessage(
      baseMessage({
        content: JSON.stringify({
          content_v2: [[{ tag: 'md', text: '<at user_id="@_user_1">Bot</at> /new' }]],
        }),
        mentions: [{ id: { open_id: 'ou_bot' }, key: '@_user_1', name: 'Bot' }],
        message_type: 'post',
      }),
      { sender_id: { open_id: 'ou_human' }, sender_type: 'user' },
      { botUserId: 'ou_bot', stripLeadingSelfOpenId: 'ou_bot' },
    );

    const byOpenId = projectLarkWebhookMessage(
      baseMessage({
        content: JSON.stringify({
          content_v2: [[{ tag: 'md', text: '<at user_id="ou_bot">Bot</at> /new' }]],
        }),
        mentions: [{ id: { open_id: 'ou_bot' }, key: '@_user_1', name: 'Bot' }],
        message_type: 'post',
      }),
      { sender_id: { open_id: 'ou_human' }, sender_type: 'user' },
      { botUserId: 'ou_bot', stripLeadingSelfOpenId: 'ou_bot' },
    );

    expect(byKey.text).toBe('/new');
    expect(byOpenId.text).toBe('/new');
  });

  it('never double-expands post display names that literally contain @_user_2 in webhook or REST', () => {
    const webhookProj = projectLarkWebhookMessage(
      baseMessage({
        content: JSON.stringify({
          content: [[{ tag: 'at', user_id: '@_user_1', user_name: 'Alice @_user_2' }]],
        }),
        mentions: [
          { id: { open_id: 'ou_alice' }, key: '@_user_1', name: 'Alice @_user_2' },
          { id: { open_id: 'ou_bob' }, key: '@_user_2', name: 'Bob' },
        ],
        message_type: 'post',
      }),
      { sender_id: { open_id: 'ou_human' }, sender_type: 'user' },
    );

    const restProj = projectLarkRestMessage({
      body: {
        content: JSON.stringify({
          content: [[{ tag: 'at', user_id: '@_user_1', user_name: '' }]],
        }),
      },
      chat_id: 'oc_group',
      create_time: '1700000001000',
      mentions: [
        { id: 'ou_alice', id_type: 'open_id', key: '@_user_1', name: 'Alice @_user_2' },
        { id: 'ou_bob', id_type: 'open_id', key: '@_user_2', name: 'Bob' },
      ],
      message_id: 'om_post_trick',
      msg_type: 'post',
      sender: { id: 'ou_human', id_type: 'open_id', sender_type: 'user' },
    });

    expect(webhookProj.text).toBe('@Alice @_user_2');
    expect(restProj.text).toBe('@Alice @_user_2');
  });
});

describe('projectLarkRestMessage', () => {
  it('expands REST mentions without self-stripping and extracts sender metadata', () => {
    const item = {
      body: { content: JSON.stringify({ text: '@_user_1 please sync with @_user_10 and @_all' }) },
      chat_id: 'oc_group',
      create_time: '1700000001000',
      mentions: [
        { id: 'ou_bot', id_type: 'open_id', key: '@_user_1', name: 'Kai PM 测试' },
        { id: 'ou_hr', id_type: 'open_id', key: '@_user_10', name: 'Kai HR 测试' },
      ],
      message_id: 'om_rest_1',
      msg_type: 'text',
      parent_id: 'om_parent',
      root_id: 'om_root',
      sender: { id: 'cli_hr_app', id_type: 'app_id', sender_type: 'app' },
      thread_id: 'omt_thread',
      upper_message_id: 'om_upper',
    };

    const projected = projectLarkRestMessage(item, { botUserId: 'ou_bot' });

    expect(projected.text).toBe('@Kai PM 测试 please sync with @Kai HR 测试 and @all');
    expect(projected.isBot).toBe(true);
    expect(projected.isBotMentioned).toBe(true);
    expect(projected.senderId).toBe('cli_hr_app');
    expect(projected.senderIdType).toBe('app_id');
    expect(projected.senderType).toBe('app');
    expect(projected.parentId).toBe('om_parent');
    expect(projected.rootId).toBe('om_root');
    expect(projected.threadId).toBe('omt_thread');
    expect(projected.upperMessageId).toBe('om_upper');
  });

  it.each([
    ['image', { image_key: 'img_1' }, '[image]'],
    ['audio', { file_key: 'aud_1' }, '[audio]'],
    ['media', { file_key: 'vid_1', image_key: 'thumb_1' }, '[video]'],
    ['sticker', { file_key: 'stk_1' }, '[sticker]'],
    ['file', { file_key: 'f_1', file_name: 'Q4预算.xlsx' }, '[file] Q4预算.xlsx'],
    ['file', { file_key: 'f_2' }, '[file]'],
  ])('renders explicit media placeholder for REST %s messages', (msg_type, bodyObj, expected) => {
    const projected = projectLarkRestMessage({
      body: { content: JSON.stringify(bodyObj) },
      create_time: '1700000000000',
      message_id: `om_${msg_type}`,
      msg_type,
      sender: { id: 'ou_1', id_type: 'open_id', sender_type: 'user' },
    });

    expect(projected.text).toBe(expected);
    expect(projected.hasMedia).toBe(true);
  });

  it('renders [recalled] when deleted === true', () => {
    const projected = projectLarkRestMessage({
      body: { content: JSON.stringify({ text: 'secret' }) },
      create_time: '1700000000000',
      deleted: true,
      message_id: 'om_del',
      msg_type: 'text',
      sender: { id: 'ou_1', id_type: 'open_id', sender_type: 'user' },
    });

    expect(projected.deleted).toBe(true);
    expect(projected.text).toBe('[recalled]');
    expect(projected.hasMedia).toBe(false);
  });
});
