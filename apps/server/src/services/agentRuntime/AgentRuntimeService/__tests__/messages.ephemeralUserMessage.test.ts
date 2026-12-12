/**
 * @vitest-environment node
 */
import type { AgentState } from '@lobechat/agent-runtime';
import type { UIChatMessage } from '@lobechat/types';
import { describe, expect, it, vi } from 'vitest';

import {
  type MessagesDeps,
  queryMessagesFromDB,
  queryStepEntryMessages,
  refreshMessagesFromDB,
} from '../messages';

vi.mock('@/server/services/file', () => ({
  FileService: vi.fn().mockImplementation(function () {
    return {
      getFileAccessUrl: vi.fn(async (file: { id?: string | null }) => `https://app/f/${file.id}`),
    };
  }),
}));

vi.mock('@/server/services/workRegistration', () => ({
  resolveRunWorkAccessScope: vi.fn(),
}));

const EPHEMERAL =
  '<group_conversation_context boundary="a1b2c3d4e5f6">\n<channel_message id="om_bg" from="Bob" type="user" time="2026-12-12T04:10:00.000Z" boundary="a1b2c3d4e5f6">\nContext\n</channel_message boundary="a1b2c3d4e5f6">\n</group_conversation_context boundary="a1b2c3d4e5f6">\n\nclean prompt';

const persistedDbMessages = (): UIChatMessage[] =>
  [
    {
      content: 'prior user turn',
      createdAt: 1,
      id: 'msg_prior_user',
      role: 'user',
      updatedAt: 1,
    },
    {
      content: 'prior assistant reply',
      createdAt: 2,
      id: 'msg_prior_assistant',
      role: 'assistant',
      updatedAt: 2,
    },
    {
      content: 'clean prompt',
      createdAt: 3,
      id: 'msg_current_user',
      role: 'user',
      updatedAt: 3,
    },
  ] as UIChatMessage[];

const createState = (): AgentState =>
  ({
    ephemeralUserMessage: EPHEMERAL,
    messages: [],
    origin: {
      agentId: 'agent-1',
      sourceMessageId: 'msg_current_user',
      topicId: 'topic-1',
    },
  }) as unknown as AgentState;

describe('ephemeralUserMessage overlay across native agent runtime step hydration', () => {
  it('overlays ephemeralUserMessage once on sourceMessageId in queryStepEntryMessages while keeping uiMessages clean', async () => {
    const prepareUiMessages = vi.fn(async (msgs: UIChatMessage[]) => msgs);
    const deps = {
      messageModel: { query: vi.fn(async () => persistedDbMessages()) },
      messageService: { prepareUiMessages },
      serverDB: {},
      userId: 'user-1',
    } as unknown as MessagesDeps;

    const state = createState();
    const { uiMessages } = await queryStepEntryMessages(deps, state);

    // Step runtime messages carry the ephemeral group context on the single current user turn
    const userMessages = (state.messages as UIChatMessage[]).filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(2);
    expect(userMessages[0]).toEqual(
      expect.objectContaining({ content: 'prior user turn', id: 'msg_prior_user' }),
    );
    expect(userMessages[1]).toEqual(
      expect.objectContaining({ content: EPHEMERAL, id: 'msg_current_user' }),
    );

    // UI snapshot stays 100% clean (persisted prompt only)
    const uiCurrentUser = uiMessages?.find((m) => m.id === 'msg_current_user');
    expect(uiCurrentUser?.content).toBe('clean prompt');
  });

  it('preserves ephemeralUserMessage overlay on async-tool resume via refreshMessagesFromDB', async () => {
    const deps = {
      messageModel: { query: vi.fn(async () => persistedDbMessages()) },
      messageService: { prepareUiMessages: vi.fn(async (msgs: UIChatMessage[]) => msgs) },
      queryMessagesFromDB: (state: AgentState) => queryMessagesFromDB(deps, state),
      serverDB: {},
      userId: 'user-1',
    } as unknown as MessagesDeps;

    const refreshed = (await refreshMessagesFromDB(deps, createState())) as UIChatMessage[];
    const currentUser = refreshed.find((m) => m.id === 'msg_current_user');
    expect(currentUser?.content).toBe(EPHEMERAL);
    expect(refreshed.filter((m) => m.id === 'msg_current_user')).toHaveLength(1);
  });
});
