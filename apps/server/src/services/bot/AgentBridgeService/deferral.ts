import type { ChatTopicBotContext } from '@lobechat/types';
import type { Message, Thread } from 'chat';
import debug from 'debug';

import { deferBotMessages, isDeferredMessagesAvailable } from '../deferredMessages';
import { runDeferredReplay, scheduleDeferredReplay } from '../deferredReplay';
import { getSourceMessages } from '../mergeMessages';
import type { ThreadState } from './types';

const log = debug('lobe-server:bot:agent-bridge');

/**
 * Park an inbound message whose thread is still running so the run's end can
 * replay it: the completion callback in queue mode, the bridge itself in local
 * mode. `isTopicBusy` is the caller's notion of "still running", rechecked
 * after the write. Returns `false` when deferral is impossible (no bot
 * context, no Redis) — the caller then keeps the previous behavior.
 */
export async function deferWhileTopicBusy(
  thread: Thread<ThreadState>,
  message: Message,
  botContext: ChatTopicBotContext | undefined,
  isTopicBusy: () => Promise<boolean>,
): Promise<boolean> {
  if (!botContext?.applicationId) return false;
  if (!isDeferredMessagesAvailable()) return false;

  // Store the individual sources of a merged message so each keeps its own
  // `raw` (media descriptors) across the Redis round-trip.
  const deferred = await deferBotMessages(
    botContext.applicationId,
    thread.id,
    getSourceMessages(message),
  );
  if (!deferred) return false;

  // Completion may have drained the queue between the initial busy check and
  // this write. Recheck after enqueueing and initiate replay when the run is
  // gone; the run's end covers completion after this check.
  const target = {
    applicationId: botContext.applicationId,
    messengerInstallationKey: botContext.messengerInstallationKey,
    platform: botContext.platform,
    platformThreadId: thread.id,
  };
  try {
    if (!(await isTopicBusy())) await runDeferredReplay(target);
  } catch (error) {
    log('Post-enqueue replay failed for thread=%s: %O', thread.id, error);
    try {
      await scheduleDeferredReplay(target, `defer:${message.id}`);
    } catch (scheduleError) {
      log('Could not schedule deferred replay for thread=%s: %O', thread.id, scheduleError);
    }
  }

  log(
    'deferWhileTopicBusy: deferred message=%s on thread=%s until the running operation completes',
    message.id,
    thread.id,
  );
  return true;
}
