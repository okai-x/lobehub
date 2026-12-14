import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RECEIVED_REACTION_EMOJI } from '../platforms';

/**
 * Local (in-process) mode keeps a thread in `activeThreads` for the whole run.
 * A message that arrives meanwhile — another sender in the same group thread —
 * is parked and replayed when the run ends, instead of being dropped.
 *
 * The deferred store is an in-memory stand-in with the real replay contract:
 * a replay reads a snapshot, runs each turn to its end, then acknowledges.
 */

const mockExecAgent = vi.hoisted(() => vi.fn());
const mockQueueMode = vi.hoisted(() => vi.fn(() => false));
const mockRedisAvailable = vi.hoisted(() => vi.fn(() => true));
const mockDeferBotMessages = vi.hoisted(() => vi.fn());
const mockRunDeferredReplay = vi.hoisted(() => vi.fn());
const mockScheduleDeferredReplay = vi.hoisted(() => vi.fn());
const mockTopicFindById = vi.hoisted(() => vi.fn());

vi.mock('../deferredMessages', () => ({
  deferBotMessages: mockDeferBotMessages,
  isDeferredMessagesAvailable: mockRedisAvailable,
}));
vi.mock('../deferredReplay', () => ({
  runDeferredReplay: mockRunDeferredReplay,
  scheduleDeferredReplay: mockScheduleDeferredReplay,
}));

vi.mock('@/database/models/topic', () => ({
  TopicModel: vi.fn().mockImplementation(function () {
    return {
      findById: mockTopicFindById,
      isRunningOperationAlive: vi.fn().mockResolvedValue(false),
      update: vi.fn(),
    };
  }),
}));

vi.mock('@/database/models/user', () => ({
  UserModel: vi.fn().mockImplementation(function () {
    return { getUserSettings: vi.fn().mockResolvedValue({ general: { timezone: 'UTC' } }) };
  }),
}));

vi.mock('@/envs/app', () => ({ appEnv: { APP_URL: '', INTERNAL_APP_URL: '' } }));

vi.mock('@/server/services/aiAgent', () => ({
  AiAgentService: vi.fn().mockImplementation(function () {
    return { execAgent: mockExecAgent, interruptTask: vi.fn() };
  }),
}));

vi.mock('@/server/services/gateway/MessageGatewayClient', () => ({
  getMessageGatewayClient: vi.fn().mockReturnValue({ isConfigured: false, isEnabled: false }),
}));

vi.mock('@/server/services/queue/impls', () => ({
  isQueueAgentRuntimeEnabled: mockQueueMode,
}));

vi.mock('@/server/services/systemAgent', () => ({
  SystemAgentService: vi.fn().mockImplementation(function () {
    return { generateTopicTitle: vi.fn() };
  }),
}));

vi.mock('@/server/services/bot/formatPrompt', () => ({
  buildBotSender: vi.fn(),
  formatPrompt: vi.fn().mockReturnValue('formatted prompt'),
}));

vi.mock('@/server/services/bot/platforms', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    platformRegistry: {
      getPlatform: () => ({ id: 'lark', supportsMessageEdit: true }),
    },
  };
});

const { AgentBridgeService } = await import('./index');

const THREAD_ID = 'lark:chat-1:root-1';
const target = { applicationId: 'app-1', platform: 'lark', platformThreadId: THREAD_ID };

const createThread = (topicId?: string) => {
  const progress = { edit: vi.fn(), id: 'progress-msg' };
  progress.edit.mockResolvedValue(progress);
  return {
    adapter: { decodeThreadId: vi.fn().mockReturnValue({}), fetchThread: vi.fn() },
    id: THREAD_ID,
    post: vi.fn().mockResolvedValue(progress),
    setState: vi.fn().mockResolvedValue(undefined),
    startTyping: vi.fn().mockResolvedValue(undefined),
    state: Promise.resolve(topicId ? { topicId } : undefined),
    subscribe: vi.fn().mockResolvedValue(undefined),
  } as any;
};

const createMessage = (id: string, userId: string) =>
  ({ author: { userId, userName: userId }, id, text: `hello from ${userId}` }) as any;

const replaceReaction = vi.fn();
const client = {
  extractChatId: vi.fn(),
  getMessenger: vi.fn().mockReturnValue({ replaceReaction, triggerTyping: vi.fn() }),
  id: 'lark',
  shouldSubscribe: vi.fn().mockReturnValue(true),
} as any;

const opts = () => ({
  agentId: 'agent-1',
  botContext: { ...target, isOwner: false },
  client,
  replyLocale: 'en-US' as const,
});

/** Run turns through `execAgent`; each completes when its returned `finish` is called. */
const heldRun = () => {
  const finish = Promise.withResolvers<void>();
  mockExecAgent.mockImplementationOnce(async (params: any) => {
    const completion = params.hooks.find((h: any) => h.id === 'bot-completion');
    void finish.promise.then(() =>
      completion.handler({ lastAssistantContent: 'done', reason: 'done' }),
    );
    return { operationId: 'op-held', success: true, topicId: 'topic-1' };
  });
  return finish;
};

const immediateRuns = () => {
  mockExecAgent.mockImplementation(async (params: any) => {
    const completion = params.hooks.find((h: any) => h.id === 'bot-completion');
    setTimeout(() => completion.handler({ lastAssistantContent: 'done', reason: 'done' }), 0);
    return { operationId: 'op-next', success: true, topicId: 'topic-1' };
  });
};

let parked: any[] = [];
let replayed: string[] = [];
let replayTurn: (message: any) => Promise<void> = async () => {};

/** Start A's run and wait until the thread is held by it. */
const startHeldRun = async () => {
  const finish = heldRun();
  const service = new AgentBridgeService({} as any, 'user-1');
  const run = service.handleMention(createThread(), createMessage('msg-a', 'alice'), opts());
  await vi.waitFor(() => expect(mockExecAgent).toHaveBeenCalledTimes(1));
  return { finish, run };
};

const bobReactions = () =>
  replaceReaction.mock.calls.filter(([messageId]) => String(messageId).startsWith('msg-b'));

describe('AgentBridgeService local mode — concurrent mention', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecAgent.mockReset();
    mockQueueMode.mockReturnValue(false);
    mockRedisAvailable.mockReturnValue(true);
    mockTopicFindById.mockResolvedValue({
      agentId: 'agent-1',
      id: 'topic-1',
      title: 'Existing',
      updatedAt: new Date(),
    });
    replaceReaction.mockResolvedValue(undefined);
    parked = [];
    replayed = [];
    replayTurn = async () => {};
    mockDeferBotMessages.mockImplementation(async (_app, _thread, messages: any[]) => {
      parked.push(...messages);
      return true;
    });
    mockRunDeferredReplay.mockImplementation(async () => {
      const snapshot = [...parked];
      for (const message of snapshot) {
        replayed.push(message.id);
        await replayTurn(message);
      }
      parked = parked.filter((message) => !snapshot.includes(message));
    });
    AgentBridgeService.clearActiveThread(target);
  });

  it('parks a second sender while the first run is active and shows them 👀', async () => {
    const { finish, run } = await startHeldRun();

    await new AgentBridgeService({} as any, 'user-1').handleMention(
      createThread(),
      createMessage('msg-b', 'bob'),
      opts(),
    );

    expect(mockDeferBotMessages).toHaveBeenCalledWith('app-1', THREAD_ID, [
      expect.objectContaining({ id: 'msg-b' }),
    ]);
    expect(bobReactions()).toEqual([['msg-b', null, RECEIVED_REACTION_EMOJI]]);
    expect(mockRunDeferredReplay).not.toHaveBeenCalled();
    expect(mockExecAgent).toHaveBeenCalledTimes(1);

    finish.resolve();
    await run;
  });

  it('parks a follow-up in a subscribed thread before the stale-topic check', async () => {
    const { finish, run } = await startHeldRun();
    mockTopicFindById.mockClear();

    await new AgentBridgeService({} as any, 'user-1').handleSubscribedMessage(
      createThread('topic-1'),
      createMessage('msg-b', 'bob'),
      opts(),
    );

    expect(parked.map((message) => message.id)).toEqual(['msg-b']);
    expect(mockTopicFindById).not.toHaveBeenCalled();

    finish.resolve();
    await run;
  });

  it('replays the parked message once when the first run finishes', async () => {
    const { finish, run } = await startHeldRun();
    await new AgentBridgeService({} as any, 'user-1').handleMention(
      createThread(),
      createMessage('msg-b', 'bob'),
      opts(),
    );

    finish.resolve();
    await run;

    expect(mockRunDeferredReplay).toHaveBeenCalledTimes(1);
    expect(mockRunDeferredReplay).toHaveBeenCalledWith({
      applicationId: 'app-1',
      messengerInstallationKey: undefined,
      platform: 'lark',
      platformThreadId: THREAD_ID,
    });
    expect(replayed).toEqual(['msg-b']);
    expect(parked).toEqual([]);
  });

  it('replays exactly once when the run ends between the busy check and the park', async () => {
    const { finish, run } = await startHeldRun();
    mockDeferBotMessages.mockImplementationOnce(async (_app, _thread, messages: any[]) => {
      finish.resolve();
      await run;
      parked.push(...messages);
      return true;
    });

    await new AgentBridgeService({} as any, 'user-1').handleMention(
      createThread(),
      createMessage('msg-b', 'bob'),
      opts(),
    );

    expect(replayed).toEqual(['msg-b']);
    expect(parked).toEqual([]);
  });

  it('runs the replayed turn once and clears its 👀 when that turn ends', async () => {
    const { finish, run } = await startHeldRun();
    await new AgentBridgeService({} as any, 'user-1').handleMention(
      createThread(),
      createMessage('msg-b', 'bob'),
      opts(),
    );

    // The real replay re-delivers through the Chat SDK with a fresh id, and
    // the turn runs to its end before the snapshot is acknowledged.
    immediateRuns();
    replayTurn = (message) =>
      new AgentBridgeService({} as any, 'user-1').handleMention(
        createThread(),
        { ...message, id: `${message.id}:replay:1:0` },
        opts(),
      );
    finish.resolve();
    await run;

    expect(mockExecAgent).toHaveBeenCalledTimes(2);
    expect(replayed).toEqual(['msg-b']);
    expect(parked).toEqual([]);
    expect(bobReactions().filter(([messageId]) => messageId === 'msg-b')).toEqual([
      ['msg-b', null, RECEIVED_REACTION_EMOJI],
      ['msg-b', RECEIVED_REACTION_EMOJI, null],
    ]);
  });

  it('schedules a retry instead of throwing when the replay fails', async () => {
    const { finish, run } = await startHeldRun();
    mockRunDeferredReplay.mockRejectedValueOnce(new Error('adapter unavailable'));

    finish.resolve();
    await expect(run).resolves.toBeUndefined();

    expect(mockScheduleDeferredReplay).toHaveBeenCalledWith(
      expect.objectContaining({ applicationId: 'app-1', platformThreadId: THREAD_ID }),
      expect.any(String),
    );
  });

  it('keeps the old skip without Redis', async () => {
    mockRedisAvailable.mockReturnValue(false);
    const { finish, run } = await startHeldRun();

    await expect(
      new AgentBridgeService({} as any, 'user-1').handleMention(
        createThread(),
        createMessage('msg-b', 'bob'),
        opts(),
      ),
    ).resolves.toBeUndefined();

    expect(mockDeferBotMessages).not.toHaveBeenCalled();
    expect(bobReactions()).toEqual([]);
    expect(mockExecAgent).toHaveBeenCalledTimes(1);

    finish.resolve();
    await run;
    expect(mockRunDeferredReplay).not.toHaveBeenCalled();
  });

  it('keeps the queue-mode skip for a thread still marked active', async () => {
    const { finish, run } = await startHeldRun();
    mockQueueMode.mockReturnValue(true);

    await new AgentBridgeService({} as any, 'user-1').handleMention(
      createThread(),
      createMessage('msg-b', 'bob'),
      opts(),
    );

    expect(mockDeferBotMessages).not.toHaveBeenCalled();
    expect(bobReactions()).toEqual([]);

    mockQueueMode.mockReturnValue(false);
    finish.resolve();
    await run;
  });
});
