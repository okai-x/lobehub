// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { wakeStateKeys } from '@/server/services/conversationWake/facts';

import {
  discordMessageTime,
  hasConversationLog,
  parseDiscordMentions,
  resolveChannelKeys,
  resolveConversationLogKey,
  resolveConversationLogKeys,
} from '../platformFacts';

const BOT = '111';

describe('parseDiscordMentions', () => {
  it.each([
    {
      expected: { botMentioned: true, everyone: false, here: false, otherUserIds: [], roleIds: [] },
      name: 'bot mention',
      text: `<@${BOT}> hi`,
    },
    {
      expected: { botMentioned: true, everyone: false, here: false, otherUserIds: [], roleIds: [] },
      name: 'bot nickname mention',
      text: `<@!${BOT}> hi`,
    },
    {
      expected: { botMentioned: false, everyone: true, here: false, otherUserIds: [], roleIds: [] },
      name: '@everyone',
      text: '@everyone standup now',
    },
    {
      expected: { botMentioned: false, everyone: false, here: true, otherUserIds: [], roleIds: [] },
      name: '@here',
      text: 'ping @here please',
    },
    {
      expected: {
        botMentioned: false,
        everyone: false,
        here: false,
        otherUserIds: [],
        roleIds: ['9'],
      },
      name: 'role only',
      text: '<@&9> review please',
    },
    {
      expected: {
        botMentioned: false,
        everyone: false,
        here: false,
        otherUserIds: ['222'],
        roleIds: [],
      },
      name: 'someone else',
      text: '<@222> can you look?',
    },
    {
      expected: {
        botMentioned: true,
        everyone: true,
        here: false,
        otherUserIds: ['222'],
        roleIds: [],
      },
      name: 'bot + everyone + other',
      text: `@everyone <@${BOT}> <@222>`,
    },
    {
      expected: {
        botMentioned: false,
        everyone: false,
        here: false,
        otherUserIds: [],
        roleIds: [],
      },
      name: 'an email address is not @here',
      text: 'mail me at x@here.com',
    },
  ])('$name', ({ expected, text }) => {
    expect(parseDiscordMentions(text, BOT)).toEqual(expected);
  });
});

describe('resolveChannelKeys', () => {
  it('files a Discord channel message under the channel only', () => {
    const keys = resolveChannelKeys('discord', 'app', 'discord:g1:c1');

    expect(keys).toEqual({ channelKey: 'discord:app:g1:c1', ids: ['c1'] });
    expect(wakeStateKeys(keys)).toEqual(['discord:app:g1:c1']);
  });

  it('files a Discord thread message under both the channel and the thread', () => {
    const keys = resolveChannelKeys('discord', 'app', 'discord:g1:c1:t1');

    expect(keys).toEqual({
      channelKey: 'discord:app:g1:c1',
      ids: ['c1', 't1'],
      threadKey: 'discord:app:g1:c1:t1',
    });
    expect(wakeStateKeys(keys)).toEqual(['discord:app:g1:c1', 'discord:app:g1:c1:t1']);
  });

  it('uses the whole conversation id on other platforms, matchable by its parts too', () => {
    expect(resolveChannelKeys('telegram', 'app', 'telegram:-100')).toEqual({
      channelKey: 'telegram:app:telegram:-100',
      ids: ['telegram:-100', '-100'],
    });
    expect(resolveChannelKeys('slack', 'app', 'slack:C123:1700.1').ids).toEqual([
      'slack:C123:1700.1',
      'C123',
      '1700.1',
    ]);
  });

  it('matches a Feishu / Lark chat by its chat id, not by its chat type', () => {
    expect(resolveChannelKeys('feishu', 'app', 'feishu:group:oc_1').ids).toEqual([
      'feishu:group:oc_1',
      'oc_1',
    ]);
    expect(resolveChannelKeys('lark', 'app', 'lark:oc_1').ids).toEqual(['lark:oc_1', 'oc_1']);
  });

  it('splits Feishu / Lark topic threads into group channelKey + threadKey with clean ids', () => {
    const flat = resolveChannelKeys('lark', 'app', 'lark:group:oc_1');
    const thread = resolveChannelKeys('lark', 'app', 'lark:group:oc_1:thread:omt_1:om_root');

    expect(thread).toEqual({
      channelKey: flat.channelKey,
      ids: ['lark:group:oc_1', 'oc_1', 'omt_1'],
      threadKey: 'lark:app:lark:group:oc_1:thread:omt_1',
    });
    expect(thread.ids).not.toContain('thread');
    expect(thread.ids).not.toContain('om_root');
    expect(wakeStateKeys(thread)).toEqual([
      'lark:app:lark:group:oc_1',
      'lark:app:lark:group:oc_1:thread:omt_1',
    ]);
  });

  it('splits Feishu / Lark doc-comment threads into document channelKey + comment threadKey', () => {
    const keys = resolveChannelKeys('feishu', 'app', 'feishu:doc:docx:doxcn1:comment:c_9');

    expect(keys).toEqual({
      channelKey: 'feishu:app:feishu:doc:docx:doxcn1',
      ids: ['feishu:doc:docx:doxcn1', 'doxcn1', 'c_9'],
      threadKey: 'feishu:app:feishu:doc:docx:doxcn1:comment:c_9',
    });
    expect(wakeStateKeys(keys)).toEqual([
      'feishu:app:feishu:doc:docx:doxcn1',
      'feishu:app:feishu:doc:docx:doxcn1:comment:c_9',
    ]);
  });

  it('keeps two bots in one channel apart', () => {
    expect(resolveChannelKeys('discord', 'a', 'discord:g:c').channelKey).not.toBe(
      resolveChannelKeys('discord', 'b', 'discord:g:c').channelKey,
    );
  });
});

describe('hasConversationLog', () => {
  it.each([
    ['discord', 'discord:g1:c1', true],
    ['discord', 'discord:g1:c1:t1', true],
    ['discord', 'discord:@me:dm1', false],
    ['feishu', 'feishu:group:oc_1', true],
    ['lark', 'lark:group:oc_1', true],
    ['feishu', 'feishu:group:oc_1:thread:omt_1:om_root', true],
    ['lark', 'lark:group:oc_1:thread:omt_1:om_root', true],
    ['feishu', 'feishu:p2p:oc_1', false],
    ['feishu', 'feishu:doc:docx:doxcn1:comment:c_1', false],
    ['lark', 'lark:doc:sheet:shtcn1:comment:c_2', false],
    // A legacy id cannot tell a group from a direct message.
    ['feishu', 'feishu:oc_1', false],
    ['telegram', 'telegram:-100', false],
  ])('%s %s -> %s', (platform, threadId, expected) => {
    expect(hasConversationLog(platform, threadId)).toBe(expected);
  });

  it('files a Feishu group message under the group and topic threads under group + thread', () => {
    expect(resolveConversationLogKeys('feishu', 'feishu:group:oc_1')).toEqual([
      'feishu:group:oc_1',
    ]);
    expect(resolveConversationLogKeys('lark', 'lark:group:oc_1:thread:omt_1:om_root')).toEqual([
      'lark:group:oc_1',
      'lark:group:oc_1:thread:omt_1',
    ]);
    expect(resolveConversationLogKey('lark', 'lark:group:oc_1:thread:omt_1:om_root')).toBe(
      'lark:group:oc_1:thread:omt_1',
    );
    expect(resolveConversationLogKeys('feishu', 'feishu:doc:docx:doxcn1:comment:c_9')).toEqual([
      'feishu:doc:docx:doxcn1',
      'feishu:doc:docx:doxcn1:comment:c_9',
    ]);
  });
});

describe('resolveConversationLogKey', () => {
  it('is shared by every bot in a channel and keeps a thread apart from its channel', () => {
    expect(resolveConversationLogKey('discord', 'discord:g1:c1')).toBe('discord:g1:c1');
    expect(resolveConversationLogKey('discord', 'discord:g1:c1:t1')).toBe('discord:g1:c1:t1');
    expect(resolveConversationLogKey('telegram', 'telegram:-100123')).toBe('telegram:-100123');
  });
});

describe('discordMessageTime', () => {
  it('dates a Discord message from its id', () => {
    // 1564248423568380028 was posted on 2026-10-26 (taken from a real decision row).
    const at = discordMessageTime('1564248423568380028')!;

    expect(new Date(at).toISOString().slice(0, 10)).toBe('2026-10-26');
    expect(discordMessageTime('not-a-snowflake')).toBeUndefined();
  });
});
