import type { Adapter, Message, StateAdapter } from 'chat';

import { safeSideEffect } from './AgentBridgeService/utils';
import { getOriginMessageId, isReplayMessage } from './mergeMessages';
import type { PlatformClient } from './platforms';
import { RECEIVED_REACTION_EMOJI } from './platforms/const';

/** What decides and addresses the 👀; a dequeued entry is the message's JSON, not a `Message`. */
type QueuedMessage = Pick<Message, 'id' | 'isMention' | 'threadId'>;

/**
 * Show 👀 on an addressed message for as long as the Chat SDK's `queue`
 * strategy holds it, so a mention that arrives while another turn holds the
 * thread lock looks the same as one the bridge parks (`parkWhileThreadActive`).
 *
 * The SDK has no "queued" callback, but under `queue` it calls
 * `StateAdapter.enqueue` only when the lock is taken, and every queued entry
 * leaves through `StateAdapter.dequeue` — including those it then discards as
 * expired or hands over only as `context.skipped`. So the 👀 goes on in
 * `enqueue` and comes off in `dequeue`, before the entry is dispatched: from
 * there the bridge owns the message's reactions and sets its own 👀 → 🤔 on the
 * turn it runs. Taking ours off first means the bridge never re-adds an emoji
 * that is already there, and no merged, skipped or expired message keeps one.
 * `burst`/`debounce` enqueue every message by design and must not be patched.
 *
 * Only messages addressed to the bot get one, by the test the SDK applies at
 * dispatch: a mention, or anything in a DM (thread ids lead with the adapter
 * name, which is how the SDK finds the adapter too). Replays of parked
 * messages are left alone: their 👀 belongs to the bridge.
 */
export function patchQueuedReaction(
  state: StateAdapter,
  client: PlatformClient,
  adapters: Record<string, Pick<Adapter, 'isDM'>>,
): void {
  const acknowledges = (message: QueuedMessage) =>
    !isReplayMessage(message) &&
    (message.isMention === true ||
      adapters[message.threadId.split(':')[0]]?.isDM?.(message.threadId) === true);

  const react = (message: QueuedMessage, emoji: string | null) => {
    const messageId = getOriginMessageId(message);
    const reactionThreadId =
      client.resolveReactionThreadId?.(message.threadId, messageId) ?? message.threadId;
    return safeSideEffect(
      () =>
        client
          .getMessenger(reactionThreadId)
          .replaceReaction?.(messageId, emoji ? null : RECEIVED_REACTION_EMOJI, emoji) ??
        Promise.resolve(),
      'queued reaction',
    );
  };

  const enqueue = state.enqueue.bind(state);
  const dequeue = state.dequeue.bind(state);

  state.enqueue = async (key, entry, maxSize) => {
    if (!acknowledges(entry.message)) return enqueue(key, entry, maxSize);
    // Before the push: once queued, the lock holder may dequeue (and clear) it at any moment.
    await react(entry.message, RECEIVED_REACTION_EMOJI);
    try {
      return await enqueue(key, entry, maxSize);
    } catch (error) {
      await react(entry.message, null);
      throw error;
    }
  };

  state.dequeue = async (key) => {
    const entry = await dequeue(key);
    if (entry && acknowledges(entry.message)) await react(entry.message, null);
    return entry;
  };
}
