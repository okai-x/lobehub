/**
 * @vitest-environment node
 */
import type { AgentState } from '@lobechat/agent-runtime';
import { applyEphemeralUserMessage } from '@lobechat/agent-runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GatewayStreamNotifier } from '../GatewayStreamNotifier';
import { StreamEventManager } from '../StreamEventManager';
import { createMockInner } from '../testUtils';

const { getRedisMock } = vi.hoisted(() => ({ getRedisMock: vi.fn() }));

vi.mock('../redis', () => ({
  getAgentRuntimeRedisClient: getRedisMock,
}));

const SECRET_MARKER = 'SECRET_GROUP_MARKER_991';
const CLEAN_PROMPT = '<speaker id="ou_1" nickname="Kai" /> summarize this';
const EPHEMERAL_PROMPT = `<group_conversation_context boundary="a1b2c3d4e5f6">\n<channel_message id="om_secret" from="Bob" type="user" time="2026-12-12T04:10:00.000Z" boundary="a1b2c3d4e5f6">\n${SECRET_MARKER}\n</channel_message boundary="a1b2c3d4e5f6">\n</group_conversation_context boundary="a1b2c3d4e5f6">\n\n${CLEAN_PROMPT}`;

const buildBotFinalState = (): AgentState & {
  initialContext?: any;
  request?: any;
} =>
  ({
    ephemeralUserMessage: EPHEMERAL_PROMPT,
    ephemeralUserPromptCleanContent: CLEAN_PROMPT,
    initialContext: {
      payload: {
        message: [{ content: EPHEMERAL_PROMPT }],
      },
      phase: 'user_input',
    },
    messages: [
      { content: EPHEMERAL_PROMPT, id: 'msg_user_1', role: 'user' },
      { content: 'Summary reply', id: 'msg_asst_1', role: 'assistant' },
    ],
    operationId: 'op_bot_1',
    origin: {
      agentId: 'agt_1',
      sourceMessageId: 'msg_user_1',
      topicId: 'topic_1',
      trigger: 'bot',
    },
    request: {
      ephemeralUserMessage: EPHEMERAL_PROMPT,
      prompt: CLEAN_PROMPT,
    },
    status: 'done',
    stepCount: 1,
  }) as any;

describe('client/SSE/Gateway event scrubbing for ephemeralUserMessage', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('scrubs ephemeralUserMessage from StreamEventManager init and end events while keeping working AgentState intact for the next model step', async () => {
    const xaddCalls: unknown[][] = [];
    const fakeRedis = {
      expire: vi.fn().mockResolvedValue(1),
      xadd: vi.fn(async (...args: unknown[]) => {
        xaddCalls.push(args);
        return '1-0';
      }),
    };
    getRedisMock.mockReturnValue(fakeRedis);

    const streamManager = new StreamEventManager();
    const state = buildBotFinalState();

    await streamManager.publishAgentRuntimeInit('op_bot_1', state);
    await streamManager.publishAgentRuntimeEnd({
      finalState: state,
      operationId: 'op_bot_1',
      reason: 'completed',
      stepIndex: 1,
      uiMessages: [{ content: CLEAN_PROMPT, id: 'msg_user_1', role: 'user' } as any],
    });

    expect(xaddCalls).toHaveLength(2);
    for (const args of xaddCalls) {
      expect(JSON.stringify(args)).not.toContain(SECRET_MARKER);
      expect(JSON.stringify(args)).not.toContain('ephemeralUserMessage');
    }

    // Working in-memory state was NOT mutated — next model step still overlays the marker!
    const nextStepMessages = applyEphemeralUserMessage(
      [{ content: CLEAN_PROMPT, id: 'msg_user_1', role: 'user' }],
      state,
    );
    expect(nextStepMessages[0].content).toContain(SECRET_MARKER);
  });

  it('scrubs ephemeralUserMessage from GatewayStreamNotifier init and full-state completion pushes (no clientProtocol)', async () => {
    const pushedEvents: Array<{ body: string; url: string }> = [];
    globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (typeof init?.body === 'string') {
        pushedEvents.push({ body: init.body, url: String(url) });
      }
      return { ok: true, status: 200, text: async () => '' } as Response;
    }) as any;

    const notifier = new GatewayStreamNotifier(
      createMockInner(),
      'https://gateway.example.com',
      'svc-token',
    );

    const state = buildBotFinalState();
    await notifier.publishAgentRuntimeInit('op_bot_1', state);
    await notifier.publishAgentRuntimeEnd({
      finalState: state,
      // Bot turns omit clientProtocol / messagePatchMode → full-state completion path!
      messagePatchMode: false,
      operationId: 'op_bot_1',
      reason: 'completed',
      stepIndex: 1,
      uiMessages: [{ content: CLEAN_PROMPT, id: 'msg_user_1', role: 'user' } as any],
    });

    const pushEvents = pushedEvents.filter((e) => e.url.endsWith('/api/operations/push-event'));
    expect(pushEvents.length).toBeGreaterThanOrEqual(2);
    for (const pushed of pushEvents) {
      expect(pushed.body).not.toContain(SECRET_MARKER);
      expect(pushed.body).not.toContain('ephemeralUserMessage');
    }

    // Working state still intact for next model step
    expect(state.ephemeralUserMessage).toContain(SECRET_MARKER);
    const hydrated = applyEphemeralUserMessage(
      [{ content: CLEAN_PROMPT, id: 'msg_user_1', role: 'user' }],
      state,
    );
    expect(hydrated[0].content).toContain(SECRET_MARKER);
  });
});
