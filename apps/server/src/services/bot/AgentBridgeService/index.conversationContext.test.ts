import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SOURCE_MESSAGES_FIELD } from '../mergeMessages';
import { createClient, createMessage, createThread, FAKE_DB, USER_ID } from './testUtils';

const mockGetUserSettings = vi.hoisted(() => vi.fn());
const mockExecAgent = vi.hoisted(() => vi.fn());
const mockGetPlatform = vi.hoisted(() => vi.fn());
const mockIsQueueAgentRuntimeEnabled = vi.hoisted(() => vi.fn());
const mockTopicFindById = vi.hoisted(() => vi.fn());
const mockIsRunningOperationAlive = vi.hoisted(() => vi.fn());
const mockFindBotTopicContextBounds = vi.hoisted(() => vi.fn());
const mockRecordDeliveredBotMessageIds = vi.hoisted(() => vi.fn());
const mockBuildRecentChannelHistory = vi.hoisted(() => vi.fn());

vi.mock('../BotMessageRouter', () => ({
  getBotMessageRouter: () => ({ replayDeferredMessages: vi.fn() }),
}));
vi.mock('@/server/services/messenger/MessengerRouter', () => ({
  getMessengerRouter: () => ({ replayDeferredMessages: vi.fn() }),
}));
vi.mock('@/database/models/topic', () => ({
  TopicModel: vi.fn().mockImplementation(function () {
    return {
      findById: mockTopicFindById,
      isRunningOperationAlive: mockIsRunningOperationAlive,
    };
  }),
}));
vi.mock('@/database/models/message', () => ({
  MessageModel: vi.fn().mockImplementation(function () {
    return {
      findBotTopicContextBounds: mockFindBotTopicContextBounds,
      recordDeliveredBotMessageIds: mockRecordDeliveredBotMessageIds,
    };
  }),
}));
vi.mock('@/database/models/user', () => ({
  UserModel: vi.fn().mockImplementation(function () {
    return { getUserSettings: mockGetUserSettings };
  }),
}));
vi.mock('@/envs/app', () => ({
  appEnv: { APP_URL: '', INTERNAL_APP_URL: '' },
}));
vi.mock('@/server/services/aiAgent', () => ({
  AiAgentService: vi.fn().mockImplementation(function () {
    return { execAgent: mockExecAgent };
  }),
}));
vi.mock('@/server/services/gateway/MessageGatewayClient', () => ({
  getMessageGatewayClient: vi.fn().mockReturnValue({ isConfigured: false, isEnabled: false }),
}));
vi.mock('@/server/services/queue/impls', () => ({
  isQueueAgentRuntimeEnabled: mockIsQueueAgentRuntimeEnabled,
}));
vi.mock('@/server/services/systemAgent', () => ({
  SystemAgentService: vi.fn(),
}));
vi.mock('../recentChannelHistory', () => ({
  buildRecentChannelHistory: mockBuildRecentChannelHistory,
}));
vi.mock('@/server/services/bot/platforms', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    platformRegistry: {
      getPlatform: mockGetPlatform,
    },
  };
});

const { AgentBridgeService } = await import('./index');
const { loadInboundConversationContext } = await import('./inbound');

const GROUP_THREAD_ID = 'feishu:group:oc_group_ctx';
const BOT_CONTEXT = {
  applicationId: 'cli_app_1',
  platform: 'feishu',
  platformThreadId: GROUP_THREAD_ID,
};

const makeClient = (overrides: Record<string, unknown> = {}) => ({
  ...createClient(),
  id: 'feishu',
  ...overrides,
});

const makeThread = (
  stateValue?: Record<string, unknown> | null,
  overrides: Record<string, unknown> = {},
) => ({
  ...createThread(stateValue ?? undefined),
  ...overrides,
});

const makeMessage = (text: string, overrides: Record<string, unknown> = {}) => ({
  ...createMessage(),
  author: { fullName: 'Kai', userId: 'ou_kai', userName: 'Kai' },
  text,
  ...overrides,
});

describe('AgentBridgeService stateless group conversation context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetUserSettings.mockResolvedValue({ general: {} });
    mockGetPlatform.mockReturnValue({
      id: 'feishu',
      name: 'Feishu',
      supportsMarkdown: true,
      supportsMessageEdit: true,
    });
    mockIsQueueAgentRuntimeEnabled.mockReturnValue(true);
    mockIsRunningOperationAlive.mockResolvedValue(false);
    mockFindBotTopicContextBounds.mockResolvedValue({
      persistedPlatformMessageIds: [],
    });
    mockRecordDeliveredBotMessageIds.mockResolvedValue(undefined);
    mockExecAgent.mockResolvedValue({
      createdAt: new Date().toISOString(),
      operationId: 'op_1',
      success: true,
      topicId: 'topic_new',
    });
  });

  it('keeps persisted prompt clean while passing ephemeralUserMessage, botSender.platformMessageIds, and groupContextInjected in queue mode', async () => {
    const contextXml =
      '<group_conversation_context boundary="a1b2c3d4e5f6">\n<channel_message id="om_bg" from="Bob" type="user" time="2026-12-12T04:10:00.000Z" boundary="a1b2c3d4e5f6">\nLet us ship Friday\n</channel_message boundary="a1b2c3d4e5f6">\n</group_conversation_context boundary="a1b2c3d4e5f6">';
    const fetchConversationContext = vi.fn().mockResolvedValue({
      hasHistoryAccess: true,
      promptXml: contextXml,
    });
    const client = makeClient({ fetchConversationContext });
    const thread = makeThread(
      { historyResetAtMs: 1_700_000_000_000 },
      { id: GROUP_THREAD_ID, isDM: false },
    );
    const message = makeMessage('what do you think?', {
      id: 'om_trigger_1:replay:1700000015000:0',
      raw: { create_time: '1700000010000' },
    });

    const bridge = new AgentBridgeService(FAKE_DB, USER_ID, 'ws_1');
    await bridge.handleMention(thread, message, {
      agentId: 'agt_1',
      botContext: BOT_CONTEXT,
      client,
    });

    expect(fetchConversationContext).toHaveBeenCalledWith(
      expect.objectContaining({
        afterTimestampMs: 1_700_000_000_000,
        callerAgentId: 'agt_1',
        platformThreadId: GROUP_THREAD_ID,
        signal: expect.any(AbortSignal),
        upToTimestampMs: 1_700_000_010_000,
        userId: USER_ID,
        workspaceId: 'ws_1',
      }),
    );
    const excluded = fetchConversationContext.mock.calls[0][0].excludedMessageIds as Set<string>;
    expect(excluded.has('om_trigger_1')).toBe(true);

    const execCall = mockExecAgent.mock.calls[0][0];
    expect(execCall.prompt).toContain('what do you think?');
    expect(execCall.prompt).not.toContain('<group_conversation_context');
    expect(execCall.ephemeralUserMessage).toBe(`${contextXml}\n\n${execCall.prompt}`);
    expect(execCall.botSender).toEqual(
      expect.objectContaining({
        platform: 'feishu',
        platformMessageIds: ['om_trigger_1'],
      }),
    );
    expect(execCall.botPlatformContext).toEqual(
      expect.objectContaining({
        canReadHistory: true,
        groupContextInjected: true,
      }),
    );
    // Completion webhook's userPrompt stays clean (never leaks third-party chatter)
    const completionHook = execCall.hooks.find((h: any) => h.id === 'bot-completion');
    expect(completionHook.webhook.body.userPrompt).toBe(execCall.prompt);
  });

  it('forwards ephemeralUserMessage in local mode too while keeping prompt clean', async () => {
    mockIsQueueAgentRuntimeEnabled.mockReturnValue(false);
    const contextXml =
      '<group_conversation_context boundary="112233445566">\n<channel_message id="om_1" from="Bob" type="user" time="2026-12-12T04:10:00.000Z" boundary="112233445566">\nctx\n</channel_message boundary="112233445566">\n</group_conversation_context boundary="112233445566">';
    const fetchConversationContext = vi.fn().mockResolvedValue({
      hasHistoryAccess: true,
      promptXml: contextXml,
    });
    const client = makeClient({ fetchConversationContext });
    const thread = makeThread(null, { id: GROUP_THREAD_ID, isDM: false });
    const message = makeMessage('summarize', {
      id: 'om_local_1',
      raw: { create_time: '1700000010000' },
    });

    mockExecAgent.mockImplementation(async (params: any) => {
      const onComplete = params.hooks.find((h: any) => h.id === 'bot-completion');
      setTimeout(() => {
        void onComplete.handler({ lastAssistantContent: 'done', reason: 'done' });
      }, 0);
      return {
        createdAt: new Date().toISOString(),
        operationId: 'op_local',
        success: true,
        topicId: 'topic_local',
      };
    });

    const bridge = new AgentBridgeService(FAKE_DB, USER_ID);
    await bridge.handleMention(thread, message, {
      agentId: 'agt_1',
      botContext: BOT_CONTEXT,
      client,
    });

    const execCall = mockExecAgent.mock.calls[0][0];
    expect(execCall.prompt).not.toContain('<group_conversation_context');
    expect(execCall.ephemeralUserMessage).toBe(`${contextXml}\n\n${execCall.prompt}`);
  });

  it('deduplicates reused-topic persisted trigger IDs, hydrated quotes (skipping failed quotes), and prior assistant Replies', async () => {
    mockTopicFindById.mockResolvedValue({
      agentId: 'agt_1',
      id: 'topic_reused',
      updatedAt: new Date(),
    });
    mockFindBotTopicContextBounds.mockResolvedValue({
      persistedPlatformMessageIds: ['om_turn1_a', 'om_turn1_b', 'om_reply_turn1'],
    });
    const fetchConversationContext = vi.fn().mockResolvedValue({ hasHistoryAccess: true });
    const client = makeClient({
      extractFiles: vi.fn().mockImplementation(async (source: any) => {
        // Hydrate quote for source 1; fail quote hydration for source 2
        if (source.raw?.parent_id === 'om_quoted_ok') {
          source.raw.referenced_message = {
            author: { username: 'Alice' },
            content: 'hydrated quote text',
          };
        }
        return undefined;
      }),
      fetchConversationContext,
    });

    const src1 = makeMessage('first part', {
      id: 'om_turn2_a',
      raw: { create_time: '1700000010000', parent_id: 'om_quoted_ok' },
    });
    const src2 = makeMessage('second part', {
      id: 'om_turn2_b:replay:1700000012000:1',
      raw: { create_time: '1700000011000', parent_id: 'om_quoted_failed' },
    });
    const merged = Object.assign(
      makeMessage('first part\nsecond part', { id: src2.id, raw: src2.raw }),
      {
        [SOURCE_MESSAGES_FIELD]: [src1, src2],
      },
    );

    const thread = makeThread({ topicId: 'topic_reused' }, { id: GROUP_THREAD_ID, isDM: false });
    const bridge = new AgentBridgeService(FAKE_DB, USER_ID, 'ws_1');
    await bridge.handleSubscribedMessage(thread, merged, {
      agentId: 'agt_1',
      botContext: BOT_CONTEXT,
      client,
    });

    expect(mockFindBotTopicContextBounds).toHaveBeenCalledWith('topic_reused');
    expect(fetchConversationContext).toHaveBeenCalledTimes(1);
    const callArg = fetchConversationContext.mock.calls[0][0];
    expect(callArg.upToTimestampMs).toBe(1_700_000_011_000);
    expect(callArg.signal).toBeInstanceOf(AbortSignal);

    const excluded = callArg.excludedMessageIds as Set<string>;
    expect(excluded.has('om_turn2_a')).toBe(true);
    expect(excluded.has('om_turn2_b')).toBe(true);
    expect(excluded.has('om_quoted_ok')).toBe(true);
    // Failed quote hydration MUST NOT exclude parent_id so the window can still surface it
    expect(excluded.has('om_quoted_failed')).toBe(false);
    expect(excluded.has('om_turn1_a')).toBe(true);
    expect(excluded.has('om_turn1_b')).toBe(true);
    expect(excluded.has('om_reply_turn1')).toBe(true);

    const execCall = mockExecAgent.mock.calls[0][0];
    expect(execCall.botSender.platformMessageIds).toEqual(['om_turn2_a', 'om_turn2_b']);
  });

  it('sets historyReadDenied without flipping canReadHistory or injecting <recent_topics> on permission denial', async () => {
    const fetchConversationContext = vi.fn().mockResolvedValue({ hasHistoryAccess: false });
    const client = makeClient({ fetchConversationContext });
    const thread = makeThread(null, { id: GROUP_THREAD_ID, isDM: false });
    const message = makeMessage('hi', { id: 'om_denied' });

    const bridge = new AgentBridgeService(FAKE_DB, USER_ID);
    await bridge.handleMention(thread, message, {
      agentId: 'agt_1',
      botContext: BOT_CONTEXT,
      client,
    });

    expect(mockBuildRecentChannelHistory).not.toHaveBeenCalled();
    const execCall = mockExecAgent.mock.calls[0][0];
    expect(execCall.ephemeralUserMessage).toBeUndefined();
    expect(execCall.botPlatformContext).toEqual(
      expect.objectContaining({
        canReadHistory: true,
        historyReadDenied: true,
      }),
    );
    expect(execCall.botPlatformContext.recentChannelHistory).toBeUndefined();
  });

  it('skips fetchConversationContext in DMs', async () => {
    const fetchConversationContext = vi.fn();
    const client = makeClient({ fetchConversationContext });
    const thread = makeThread(null, { id: 'feishu:p2p:oc_dm_1', isDM: true });
    const message = makeMessage('private dm', { id: 'om_dm_1' });

    const bridge = new AgentBridgeService(FAKE_DB, USER_ID);
    await bridge.handleMention(thread, message, {
      agentId: 'agt_1',
      botContext: { ...BOT_CONTEXT, platformThreadId: 'feishu:p2p:oc_dm_1' },
      client,
    });

    expect(fetchConversationContext).not.toHaveBeenCalled();
  });

  it('fails closed on thread.state read failure: still delivers clean reply but skips fetchConversationContext so /new cannot be bypassed', async () => {
    const fetchConversationContext = vi.fn().mockResolvedValue({
      hasHistoryAccess: true,
      promptXml: '<group_conversation_context>PRE_RESET_LEAK</group_conversation_context>',
    });
    const client = makeClient({ fetchConversationContext });
    const failingThread = makeThread(null, {
      id: GROUP_THREAD_ID,
      isDM: false,
      state: Promise.reject(new Error('redis timeout')),
    });
    // Prevent Node unhandled rejection before executeWithCallback awaits it
    failingThread.state.catch(() => {});

    const message = makeMessage('fresh after /new', { id: 'om_after_reset' });
    const bridge = new AgentBridgeService(FAKE_DB, USER_ID);
    await bridge.handleMention(failingThread, message, {
      agentId: 'agt_1',
      botContext: BOT_CONTEXT,
      client,
    });

    expect(fetchConversationContext).not.toHaveBeenCalled();
    expect(mockExecAgent).toHaveBeenCalledTimes(1);
    const execCall = mockExecAgent.mock.calls[0][0];
    expect(execCall.prompt).toContain('fresh after /new');
    expect(execCall.ephemeralUserMessage).toBeUndefined();
  });

  it('records delivered local-mode outbound message IDs onto the assistant row for exact Turn-2 self-reply deduplication', async () => {
    mockIsQueueAgentRuntimeEnabled.mockReturnValue(false);
    const fetchConversationContext = vi.fn().mockResolvedValue({ hasHistoryAccess: true });
    const client = makeClient({ fetchConversationContext });
    const post = vi.fn().mockResolvedValue({ id: 'om_local_reply_1' });
    const thread = makeThread(null, { id: GROUP_THREAD_ID, isDM: false, post });
    const message = makeMessage('hello', { id: 'om_local_trigger_1' });

    mockExecAgent.mockImplementation(async (params: any) => {
      const onComplete = params.hooks.find((h: any) => h.id === 'bot-completion');
      setTimeout(() => {
        void onComplete.handler({
          lastAssistantContent: 'local reply',
          operationId: 'op_local_1',
          reason: 'done',
        });
      }, 0);
      return {
        assistantMessageId: 'asst_local_1',
        createdAt: new Date().toISOString(),
        operationId: 'op_local_1',
        success: true,
        topicId: 'topic_local_1',
      };
    });

    const bridge = new AgentBridgeService(FAKE_DB, USER_ID);
    await bridge.handleMention(thread, message, {
      agentId: 'agt_1',
      botContext: BOT_CONTEXT,
      client,
    });

    expect(mockRecordDeliveredBotMessageIds).toHaveBeenCalledWith({
      assistantMessageId: 'asst_local_1',
      messageIds: ['om_local_reply_1'],
      operationId: 'op_local_1',
      topicId: 'topic_local_1',
    });
  });

  it('skips local-mode recordDeliveredBotMessageIds when client does not implement fetchConversationContext', async () => {
    mockIsQueueAgentRuntimeEnabled.mockReturnValue(false);
    const client = makeClient({ fetchConversationContext: undefined, id: 'discord' });
    const post = vi.fn().mockResolvedValue({ id: 'discord_msg_1' });
    const thread = makeThread(null, { id: 'discord:g1:c1', isDM: false, post });
    const message = makeMessage('hello discord', { id: 'discord_trigger_1' });

    mockExecAgent.mockImplementation(async (params: any) => {
      const onComplete = params.hooks.find((h: any) => h.id === 'bot-completion');
      setTimeout(() => {
        void onComplete.handler({
          lastAssistantContent: 'discord reply',
          operationId: 'op_discord_1',
          reason: 'done',
        });
      }, 0);
      return {
        assistantMessageId: 'asst_discord_1',
        createdAt: new Date().toISOString(),
        operationId: 'op_discord_1',
        success: true,
        topicId: 'topic_discord_1',
      };
    });

    const bridge = new AgentBridgeService(FAKE_DB, USER_ID);
    await bridge.handleMention(thread, message, {
      agentId: 'agt_1',
      botContext: {
        applicationId: 'discord_app',
        platform: 'discord',
        platformThreadId: 'discord:g1:c1',
      },
      client,
    });

    expect(mockRecordDeliveredBotMessageIds).not.toHaveBeenCalled();
  });

  it('aborts loadInboundConversationContext within top-level timeoutMs when DB topic bounds lookup stalls', async () => {
    mockFindBotTopicContextBounds.mockImplementation(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve({ persistedPlatformMessageIds: ['om_late'] }), 150);
        }),
    );
    const fetchConversationContext = vi.fn().mockResolvedValue({
      hasHistoryAccess: true,
      promptXml: '<group_conversation_context>should-not-run</group_conversation_context>',
    });
    const client = makeClient({ fetchConversationContext });

    const startedAt = Date.now();
    const result = await loadInboundConversationContext({
      agentId: 'agt_1',
      client,
      db: FAKE_DB,
      platformThreadId: GROUP_THREAD_ID,
      thread: { isDM: false },
      timeoutMs: 25,
      topicId: 'topic_slow_db',
      userId: USER_ID,
      userMessage: makeMessage('ping', { id: 'om_ping' }) as any,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(result).toEqual({ hasHistoryAccess: true });
    expect(fetchConversationContext).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(80);
  });
});
