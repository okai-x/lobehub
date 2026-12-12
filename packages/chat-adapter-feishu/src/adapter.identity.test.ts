import type { StateAdapter } from 'chat';
import { Chat } from 'chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LarkAdapter } from './adapter';
import { LarkApiError } from './api';
import type { LarkMessageBody } from './types';

function createInMemoryState(): StateAdapter {
  const kv = new Map<string, unknown>();
  const subs = new Set<string>();
  return {
    acquireLock: async (threadId, ttlMs) => ({
      expiresAt: Date.now() + ttlMs,
      threadId,
      token: 'tok',
    }),
    appendToList: async () => {},
    connect: async () => {},
    delete: async (key) => {
      kv.delete(key);
    },
    dequeue: async () => null,
    disconnect: async () => {},
    enqueue: async () => 0,
    extendLock: async () => true,
    forceReleaseLock: async () => {},
    get: async <T>(key: string) => (kv.get(key) as T | undefined) ?? null,
    getList: async () => [],
    isSubscribed: async (threadId) => subs.has(threadId),
    queueDepth: async () => 0,
    releaseLock: async () => {},
    set: async (key, value) => {
      kv.set(key, value);
    },
    setIfNotExists: async (key, value) => {
      if (kv.has(key)) return false;
      kv.set(key, value);
      return true;
    },
    subscribe: async (threadId) => {
      subs.add(threadId);
    },
    unsubscribe: async (threadId) => {
      subs.delete(threadId);
    },
  };
}

function makeMessage(overrides: Partial<LarkMessageBody> = {}): LarkMessageBody {
  return {
    chat_id: 'oc_group_1',
    chat_type: 'group',
    content: JSON.stringify({ text: 'hello' }),
    create_time: '1700000000000',
    message_id: 'om_msg_1',
    message_type: 'text',
    ...overrides,
  };
}

function makeWebhookRequest(
  message: LarkMessageBody,
  sender: { sender_id?: { open_id: string }; sender_type: string } = {
    sender_id: { open_id: 'ou_kai' },
    sender_type: 'user',
  },
): Request {
  return new Request('http://localhost/webhook', {
    body: JSON.stringify({
      event: { message, sender },
      header: { event_type: 'im.message.receive_v1', token: 'tok' },
    }),
    headers: { 'Content-Type': 'application/json' },
    method: 'POST',
  });
}

describe('LarkAdapter synthetic userName & Chat SDK mention collision safety', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps synthetic userName after initialize() even when getBotInfo returns a CJK app_name', async () => {
    const adapter = new LarkAdapter({
      appId: 'cli_pm_01',
      appSecret: 'sec',
      platform: 'feishu',
      verificationToken: 'tok',
    });

    vi.spyOn((adapter as any).api, 'getTenantAccessToken').mockResolvedValue('t');
    vi.spyOn((adapter as any).api, 'getBotInfo').mockResolvedValue({
      app_name: '助手',
      open_id: 'ou_bot_pm',
    });
    vi.spyOn((adapter as any).api, 'getUserInfo').mockResolvedValue({ name: 'Kai' });

    const bot = new Chat({
      adapters: { feishu: adapter },
      state: createInMemoryState(),
      userName: '助手',
    });

    const mentionedTexts: string[] = [];
    bot.onNewMention(async (_thread, message) => {
      mentionedTexts.push(message.text);
    });

    await bot.initialize();

    expect(adapter.userName).toBe('lobehub-feishu-cli_pm_01');
    expect(adapter.botDisplayName).toBe('助手');
    expect(adapter.botUserId).toBe('ou_bot_pm');

    const dispatch = async (req: Request) => {
      const pending: Promise<unknown>[] = [];
      await bot.webhooks.feishu(req, { waitUntil: (task) => pending.push(task) });
      await Promise.all(pending);
    };

    // 1. Plain-text "@助手" without a real mention in mentions[] must NOT false-wake
    await dispatch(
      makeWebhookRequest(
        makeMessage({
          content: JSON.stringify({ text: '大家觉得 @助手 怎么样' }),
          message_id: 'om_plain_at',
        }),
      ),
    );
    expect(mentionedTexts).toEqual([]);

    // 2. Real @mention of sibling bot "助手测试" (`@_user_1` -> `@助手测试`) must NOT CJK-prefix wake "助手"!
    await dispatch(
      makeWebhookRequest(
        makeMessage({
          content: JSON.stringify({ text: '@_user_1 请帮忙看下' }),
          mentions: [{ id: { open_id: 'ou_bot_other' }, key: '@_user_1', name: '助手测试' }],
          message_id: 'om_cjk_prefix',
        }),
      ),
    );
    expect(mentionedTexts).toEqual([]);

    // 3. Real @mention of THIS bot (`ou_bot_pm`) wakes and strips leading self-mention cleanly
    await dispatch(
      makeWebhookRequest(
        makeMessage({
          content: JSON.stringify({ text: '@_user_1 @_user_2 hi' }),
          mentions: [
            { id: { open_id: 'ou_bot_pm' }, key: '@_user_1', name: '助手' },
            { id: { open_id: 'ou_alice' }, key: '@_user_2', name: 'Alice' },
          ],
          message_id: 'om_real_mention',
        }),
      ),
    );
    expect(mentionedTexts).toEqual(['@Alice hi']);
  });
});

describe('LarkAdapter lazy getBotInfo() single-flight recovery & cooldown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('throttles failed getBotInfo retries for 30s and recovers single-flight once cooldown elapses', async () => {
    const adapter = new LarkAdapter({
      appId: 'cli_app',
      appSecret: 'sec',
      platform: 'feishu',
    });

    vi.spyOn((adapter as any).api, 'getTenantAccessToken').mockResolvedValue('t');
    vi.spyOn((adapter as any).api, 'getUserInfo').mockResolvedValue({ name: 'Kai' });

    let notifySecondAttemptStarted!: () => void;
    const secondAttemptStarted = new Promise<void>((resolve) => {
      notifySecondAttemptStarted = resolve;
    });
    let releaseSecondAttempt!: (value: any) => void;
    const getBotInfo = vi
      .spyOn((adapter as any).api, 'getBotInfo')
      .mockRejectedValueOnce(new Error('502 Bad Gateway'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            notifySecondAttemptStarted();
            releaseSecondAttempt = resolve;
          }),
      );

    const processMessage = vi.fn();
    await adapter.initialize({
      getLogger: () => ({ debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
      getUserName: () => 'ignored',
      processMessage,
    } as any);

    expect(adapter.botUserId).toBeUndefined();
    expect(getBotInfo).toHaveBeenCalledTimes(1);

    // Within 30s cooldown: webhook does NOT re-call getBotInfo
    vi.advanceTimersByTime(15_000);
    await adapter.handleWebhook(
      makeWebhookRequest(
        makeMessage({
          content: JSON.stringify({ text: '@_user_1 /new' }),
          mentions: [{ id: { open_id: 'ou_bot' }, key: '@_user_1', name: 'Bot' }],
          message_id: 'om_during_cooldown',
        }),
      ),
    );
    expect(getBotInfo).toHaveBeenCalledTimes(1);

    // After 30s cooldown: two concurrent webhooks share ONE single-flight getBotInfo request
    vi.advanceTimersByTime(16_000);
    const req1 = adapter.handleWebhook(
      makeWebhookRequest(
        makeMessage({
          content: JSON.stringify({ text: '@_user_1 /new' }),
          mentions: [{ id: { open_id: 'ou_bot' }, key: '@_user_1', name: 'Bot' }],
          message_id: 'om_recover_1',
        }),
      ),
    );
    const req2 = adapter.handleWebhook(
      makeWebhookRequest(
        makeMessage({
          content: JSON.stringify({ text: '@_user_1 @Alice hi' }),
          mentions: [
            { id: { open_id: 'ou_bot' }, key: '@_user_1', name: 'Bot' },
            { id: { open_id: 'ou_alice' }, key: '@_user_2', name: 'Alice' },
          ],
          message_id: 'om_recover_2',
        }),
      ),
    );

    await secondAttemptStarted;
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(getBotInfo).toHaveBeenCalledTimes(2);
    releaseSecondAttempt({ app_name: 'Bot', open_id: 'ou_bot' });
    await Promise.all([req1, req2]);

    expect(adapter.botUserId).toBe('ou_bot');
    const recoveredMsg1 = await processMessage.mock.calls[1][2]();
    expect(recoveredMsg1.isMention).toBe(true);
    expect(recoveredMsg1.text).toBe('/new');
  });
});

describe('LarkAdapter bounded sender identity & REST fetchMessages projection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const makeReadyAdapter = async (configOverrides: Record<string, any> = {}) => {
    const processMessage = vi.fn();
    const adapter = new LarkAdapter({
      appId: 'cli_self_app',
      appSecret: 'sec',
      platform: 'feishu',
      ...configOverrides,
    });
    vi.spyOn((adapter as any).api, 'getTenantAccessToken').mockResolvedValue('t');
    vi.spyOn((adapter as any).api, 'getBotInfo').mockResolvedValue({
      app_name: 'Kai PM 测试',
      open_id: 'ou_bot_self',
    });
    await adapter.initialize({
      getLogger: () => ({ debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() }),
      getUserName: () => 'ignored',
      processMessage,
    } as any);
    return { adapter, processMessage };
  };

  it('checks group chat roster before Contact API, and cools down Contact 99991672 for 10m', async () => {
    const { adapter, processMessage } = await makeReadyAdapter();

    const getUserInfo = vi
      .spyOn((adapter as any).api, 'getUserInfo')
      .mockRejectedValueOnce(
        new LarkApiError('99991672 Access denied', { code: 99_991_672, httpStatus: 403 }),
      )
      .mockResolvedValueOnce({ name: 'ContactRecovered' });

    const listChatMembers = vi.spyOn((adapter as any).api, 'listChatMembers').mockResolvedValue({
      hasMore: false,
      items: [
        { member_id: 'ou_kai', name: 'Kai' },
        { member_id: 'ou_alice', name: 'Alice' },
      ],
    });

    // 1. Group message resolves from roster FIRST without calling getUserInfo
    await adapter.handleWebhook(
      makeWebhookRequest(makeMessage({ chat_id: 'oc_team' }), {
        sender_id: { open_id: 'ou_kai' },
        sender_type: 'user',
      }),
    );
    const msg1 = await processMessage.mock.calls[0][2]();
    expect(msg1.author.fullName).toBe('Kai');
    expect(listChatMembers).toHaveBeenCalledTimes(1);
    expect(getUserInfo).not.toHaveBeenCalled();

    // 2. Second user in same group hits cached roster (0 additional API calls!)
    await adapter.handleWebhook(
      makeWebhookRequest(makeMessage({ chat_id: 'oc_team', message_id: 'om_2' }), {
        sender_id: { open_id: 'ou_alice' },
        sender_type: 'user',
      }),
    );
    const msg2 = await processMessage.mock.calls[1][2]();
    expect(msg2.author.fullName).toBe('Alice');
    expect(listChatMembers).toHaveBeenCalledTimes(1);
    expect(getUserInfo).not.toHaveBeenCalled();

    // 3. P2P DM calls getUserInfo -> trips 99991672 cooldown
    await adapter.handleWebhook(
      makeWebhookRequest(makeMessage({ chat_id: 'oc_dm', chat_type: 'p2p', message_id: 'om_3' }), {
        sender_id: { open_id: 'ou_dm_user' },
        sender_type: 'user',
      }),
    );
    await processMessage.mock.calls[2][2]();
    expect(getUserInfo).toHaveBeenCalledTimes(1);

    // Second P2P DM during 10m cooldown skips getUserInfo
    await adapter.handleWebhook(
      makeWebhookRequest(
        makeMessage({ chat_id: 'oc_dm_2', chat_type: 'p2p', message_id: 'om_3b' }),
        {
          sender_id: { open_id: 'ou_dm_user_2' },
          sender_type: 'user',
        },
      ),
    );
    await processMessage.mock.calls[3][2]();
    expect(getUserInfo).toHaveBeenCalledTimes(1);

    // After 10m TTL, retries getUserInfo and recovers
    vi.advanceTimersByTime(10 * 60_000 + 1000);
    await adapter.handleWebhook(
      makeWebhookRequest(makeMessage({ chat_id: 'oc_dm', chat_type: 'p2p', message_id: 'om_4' }), {
        sender_id: { open_id: 'ou_dm_user' },
        sender_type: 'user',
      }),
    );
    const msg4 = await processMessage.mock.calls[4][2]();
    expect(getUserInfo).toHaveBeenCalledTimes(2);
    expect(msg4.author.fullName).toBe('ContactRecovered');
  });

  it('caches 41050 out-of-scope per openId without disabling Contact lookups for other users', async () => {
    const { adapter, processMessage } = await makeReadyAdapter();

    const getUserInfo = vi
      .spyOn((adapter as any).api, 'getUserInfo')
      .mockImplementation(async (openId: unknown) => {
        if (openId === 'ou_external') {
          throw new LarkApiError('41050 no user authority', { code: 41_050, httpStatus: 400 });
        }
        return { name: 'InScopeUser' };
      });
    vi.spyOn((adapter as any).api, 'listChatMembers').mockResolvedValue({
      hasMore: false,
      items: [],
    });

    // External user misses roster, hits 41050 on Contact API -> caches out_of_scope for ou_external only
    await adapter.handleWebhook(
      makeWebhookRequest(makeMessage({ chat_id: 'oc_team', message_id: 'om_ext' }), {
        sender_id: { open_id: 'ou_external' },
        sender_type: 'user',
      }),
    );
    const extMsg = await processMessage.mock.calls[0][2]();
    expect(extMsg.author.fullName).toBe('ou_external');

    // Repeat message from ou_external skips Contact API (cached out_of_scope)
    await adapter.handleWebhook(
      makeWebhookRequest(makeMessage({ chat_id: 'oc_team', message_id: 'om_ext_2' }), {
        sender_id: { open_id: 'ou_external' },
        sender_type: 'user',
      }),
    );
    await processMessage.mock.calls[1][2]();
    expect(getUserInfo).toHaveBeenCalledTimes(1);

    // Subsequent P2P user in Contact scope STILL calls getUserInfo and resolves!
    await adapter.handleWebhook(
      makeWebhookRequest(makeMessage({ chat_id: 'oc_dm', chat_type: 'p2p', message_id: 'om_in' }), {
        sender_id: { open_id: 'ou_internal' },
        sender_type: 'user',
      }),
    );
    const inMsg = await processMessage.mock.calls[2][2]();
    expect(inMsg.author.fullName).toBe('InScopeUser');
    expect(getUserInfo).toHaveBeenCalledTimes(2);
  });

  it('probes only the first uncached author on a 20-author cold page when roster is denied (232033) and Contact returns 99991672', async () => {
    const { adapter } = await makeReadyAdapter();

    const listChatMembers = vi.spyOn((adapter as any).api, 'listChatMembers').mockRejectedValue(
      new LarkApiError('232033 external chat members denied', {
        code: 232_033,
        httpStatus: 403,
      }),
    );
    const getUserInfo = vi
      .spyOn((adapter as any).api, 'getUserInfo')
      .mockRejectedValue(
        new LarkApiError('99991672 Access denied', { code: 99_991_672, httpStatus: 403 }),
      );
    vi.spyOn((adapter as any).api, 'listMessages').mockResolvedValue({
      hasMore: false,
      items: Array.from({ length: 20 }, (_, i) => ({
        body: { content: JSON.stringify({ text: `msg ${i + 1}` }) },
        chat_id: 'oc_ext_team',
        create_time: String(1_700_000_000_000 + i * 1000),
        message_id: `om_cold_${i + 1}`,
        msg_type: 'text',
        sender: { id: `ou_cold_${i + 1}`, id_type: 'open_id', sender_type: 'user' },
      })),
    });

    const page1 = await adapter.fetchMessages('feishu:group:oc_ext_team', { limit: 20 });

    expect(page1.messages).toHaveLength(20);
    expect(listChatMembers).toHaveBeenCalledTimes(1);
    expect(getUserInfo).toHaveBeenCalledTimes(1);

    // Second fetch within 10m hits cached 232033 roster denial AND cached Contact denial (0 new API calls!)
    await adapter.fetchMessages('feishu:group:oc_ext_team', { limit: 20 });
    expect(listChatMembers).toHaveBeenCalledTimes(1);
    expect(getUserInfo).toHaveBeenCalledTimes(1);

    // After 10m TTL, roster denial expires and retries
    vi.advanceTimersByTime(10 * 60_000 + 1000);
    listChatMembers.mockResolvedValueOnce({
      hasMore: false,
      items: [{ member_id: 'ou_cold_1', name: 'RecoveredColdOne' }],
    });
    const page3 = await adapter.fetchMessages('feishu:group:oc_ext_team', { limit: 20 });
    expect(listChatMembers).toHaveBeenCalledTimes(2);
    expect(page3.messages.find((m) => m.id === 'om_cold_1')?.author.fullName).toBe(
      'RecoveredColdOne',
    );
  });

  it('projects REST history items in fetchMessages with preserved threadId, authors, mentions, and media markers', async () => {
    const { adapter } = await makeReadyAdapter();

    vi.spyOn((adapter as any).api, 'getUserInfo').mockRejectedValue(
      new LarkApiError('99991672 Access denied', { code: 99_991_672, httpStatus: 403 }),
    );
    vi.spyOn((adapter as any).api, 'listChatMembers').mockResolvedValue({
      hasMore: false,
      items: [{ member_id: 'ou_kai', name: 'Kai' }],
    });
    vi.spyOn((adapter as any).api, 'listMessages').mockResolvedValue({
      hasMore: false,
      items: [
        {
          body: { content: JSON.stringify({ image_key: 'img_1' }) },
          chat_id: 'oc_team',
          create_time: '1700000003000',
          message_id: 'om_3',
          msg_type: 'image',
          sender: { id: 'cli_other_bot', id_type: 'app_id', sender_type: 'app' },
        },
        {
          body: { content: JSON.stringify({ text: 'Done!' }) },
          chat_id: 'oc_team',
          create_time: '1700000002000',
          message_id: 'om_2',
          msg_type: 'text',
          sender: { id: 'cli_self_app', id_type: 'app_id', sender_type: 'app' },
        },
        {
          body: { content: JSON.stringify({ text: 'Hi @_user_1 and @_user_10' }) },
          chat_id: 'oc_team',
          create_time: '1700000001000',
          mentions: [
            { id: 'ou_bot_self', id_type: 'open_id', key: '@_user_1', name: 'Kai PM 测试' },
            { id: 'ou_alice', id_type: 'open_id', key: '@_user_10', name: 'Alice' },
          ],
          message_id: 'om_1',
          msg_type: 'text',
          sender: { id: 'ou_kai', id_type: 'open_id', sender_type: 'user' },
        },
      ],
    });

    const res = await adapter.fetchMessages('feishu:group:oc_team', { limit: 3 });

    expect(res.messages).toHaveLength(3);
    expect(res.messages.map((m) => m.threadId)).toEqual([
      'feishu:group:oc_team',
      'feishu:group:oc_team',
      'feishu:group:oc_team',
    ]);

    expect(res.messages[0]).toMatchObject({
      author: { fullName: 'Kai', isBot: false, isMe: false, userId: 'ou_kai', userName: 'Kai' },
      id: 'om_1',
      isMention: true,
      text: 'Hi @Kai PM 测试 and @Alice',
    });
    expect(res.messages[1]).toMatchObject({
      author: {
        fullName: 'Kai PM 测试',
        isBot: true,
        isMe: true,
        userId: 'cli_self_app',
        userName: 'Kai PM 测试',
      },
      id: 'om_2',
      text: 'Done!',
    });
    expect(res.messages[2]).toMatchObject({
      author: {
        fullName: 'Bot',
        isBot: true,
        isMe: false,
        userId: 'cli_other_bot',
        userName: 'Bot',
      },
      id: 'om_3',
      text: '[image]',
    });
  });
});
