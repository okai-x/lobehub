import type { QueueEntry, StateAdapter } from 'chat';
import { describe, expect, it, vi } from 'vitest';

import { patchQueuedReaction } from '../queuedReaction';

const entry = (message: { id: string; isMention?: boolean; threadId: string }): QueueEntry =>
  ({ enqueuedAt: 0, expiresAt: Number.MAX_SAFE_INTEGER, message }) as unknown as QueueEntry;

const setup = (replaceReaction = vi.fn().mockResolvedValue(undefined)) => {
  const queue: QueueEntry[] = [];
  const state = {
    dequeue: vi.fn(async () => queue.shift() ?? null),
    enqueue: vi.fn(async (_key: string, item: QueueEntry) => queue.push(item)),
  } as unknown as StateAdapter;
  const getMessenger = vi.fn(() => ({ replaceReaction }));
  const client = {
    getMessenger,
    resolveReactionThreadId: (threadId: string, messageId: string) => `${threadId}#${messageId}`,
  };
  patchQueuedReaction(state, client as any, {
    lark: { isDM: (threadId: string) => threadId.startsWith('lark:p2p:') },
  });
  return { getMessenger, replaceReaction, state };
};

describe('patchQueuedReaction', () => {
  it('reacts on the reaction thread the platform resolves for the message', async () => {
    const { getMessenger, replaceReaction, state } = setup();

    await state.enqueue(
      'lock',
      entry({ id: 'om_b', isMention: true, threadId: 'lark:group:oc' }),
      10,
    );
    await state.dequeue('lock');

    expect(getMessenger).toHaveBeenCalledWith('lark:group:oc#om_b');
    expect(replaceReaction.mock.calls).toEqual([
      ['om_b', null, '👀'],
      ['om_b', '👀', null],
    ]);
  });

  it('acknowledges a queued DM even without a mention', async () => {
    const { replaceReaction, state } = setup();

    await state.enqueue('lock', entry({ id: 'om_dm', threadId: 'lark:p2p:oc' }), 10);

    expect(replaceReaction).toHaveBeenCalledWith('om_dm', null, '👀');
  });

  it('leaves group chatter not addressed to the bot alone', async () => {
    const { replaceReaction, state } = setup();

    await state.enqueue('lock', entry({ id: 'om_chat', threadId: 'lark:group:oc' }), 10);
    await state.dequeue('lock');

    expect(replaceReaction).not.toHaveBeenCalled();
  });

  it('leaves a replayed parked message to the bridge that owns its 👀', async () => {
    const { replaceReaction, state } = setup();

    await state.enqueue(
      'lock',
      entry({ id: 'om_b:replay:1:0', isMention: true, threadId: 'lark:group:oc' }),
      10,
    );
    await state.dequeue('lock');

    expect(replaceReaction).not.toHaveBeenCalled();
  });

  it('still queues and dequeues the message when the platform rejects the reaction', async () => {
    const { state } = setup(vi.fn().mockRejectedValue(new Error('231001')));
    const queued = entry({ id: 'om_b', isMention: true, threadId: 'lark:group:oc' });

    await expect(state.enqueue('lock', queued, 10)).resolves.toBe(1);
    await expect(state.dequeue('lock')).resolves.toBe(queued);
  });
});
