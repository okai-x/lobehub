import { describe, expect, it } from 'vitest';

import {
  applyEphemeralUserMessage,
  hasNonPersistedMessage,
  stripEphemeralAgentState,
} from './messagePersistence';

describe('hasNonPersistedMessage', () => {
  it('is false when every message has a DB id', () => {
    expect(
      hasNonPersistedMessage([
        { content: 'hi', id: 'm1', role: 'user' },
        { content: 'yo', id: 'm2', role: 'assistant' },
      ]),
    ).toBe(false);
  });

  it('is true when a message has no id (ephemeral / suppressed)', () => {
    expect(
      hasNonPersistedMessage([
        { content: 'persisted', id: 'm1', role: 'user' },
        // group-member supervisor instruction — never written to the DB
        { content: 'respond to the group', role: 'user' },
      ]),
    ).toBe(true);
  });

  it('is false for non-array / empty / nullish inputs', () => {
    expect(hasNonPersistedMessage(undefined)).toBe(false);
    expect(hasNonPersistedMessage(null)).toBe(false);
    expect(hasNonPersistedMessage([])).toBe(false);
    expect(hasNonPersistedMessage('nope')).toBe(false);
  });

  it('ignores malformed entries without a role', () => {
    expect(hasNonPersistedMessage([{ content: 'x' }, null, undefined])).toBe(false);
  });
});

describe('applyEphemeralUserMessage', () => {
  it('replaces content only on the matching persisted source user message without duplicating it', () => {
    const messages = [
      { content: 'earlier user turn', id: 'm1', role: 'user' },
      { content: 'earlier assistant reply', id: 'm2', role: 'assistant' },
      { content: 'clean persisted prompt', id: 'm3', role: 'user' },
    ];

    const result = applyEphemeralUserMessage(messages, {
      ephemeralUserMessage:
        '<group_conversation_context>...</group_conversation_context>\n\nclean persisted prompt',
      origin: { sourceMessageId: 'm3' },
    });

    expect(result).toHaveLength(3);
    expect(result[0].content).toBe('earlier user turn');
    expect(result[1].content).toBe('earlier assistant reply');
    expect(result[2].content).toBe(
      '<group_conversation_context>...</group_conversation_context>\n\nclean persisted prompt',
    );
    // Input array is not mutated in place
    expect(messages[2].content).toBe('clean persisted prompt');
  });

  it('returns the original array unchanged when ephemeralUserMessage or sourceMessageId is absent', () => {
    const messages = [{ content: 'clean', id: 'm1', role: 'user' }];

    expect(applyEphemeralUserMessage(messages, { origin: { sourceMessageId: 'm1' } })).toBe(
      messages,
    );
    expect(
      applyEphemeralUserMessage(messages, { ephemeralUserMessage: 'override', origin: {} }),
    ).toBe(messages);
  });
});

describe('stripEphemeralAgentState', () => {
  it('omits ephemeral fields and restores clean content in messages, initialContext, and request without mutating input', () => {
    const ephemeral = '<group_conversation_context>SECRET</group_conversation_context>\n\nclean';
    const state = {
      ephemeralUserMessage: ephemeral,
      ephemeralUserPromptCleanContent: 'clean',
      initialContext: { payload: { message: [{ content: ephemeral }] }, phase: 'user_input' },
      messages: [
        { content: ephemeral, id: 'u1', role: 'user' },
        { content: 'reply', id: 'a1', role: 'assistant' },
      ],
      origin: { sourceMessageId: 'u1' },
      request: { ephemeralUserMessage: ephemeral, prompt: 'clean' },
      status: 'done',
    };

    const projected = stripEphemeralAgentState(state)!;

    expect(JSON.stringify(projected)).not.toContain('SECRET');
    expect('ephemeralUserMessage' in projected).toBe(false);
    expect('ephemeralUserPromptCleanContent' in projected).toBe(false);
    expect(projected.messages[0].content).toBe('clean');
    expect(projected.initialContext.payload.message[0].content).toBe('clean');
    expect('ephemeralUserMessage' in projected.request).toBe(false);
    // Original state remains untouched for subsequent model steps
    expect(state.ephemeralUserMessage).toBe(ephemeral);
    expect(state.messages[0].content).toBe(ephemeral);
  });
});
