// @vitest-environment node
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { getTestDB } from '../../../core/getTestDB';
import { messages, topics, users } from '../../../schemas';
import type { LobeChatDatabase } from '../../../type';
import { MessageModel } from '../../message';

const serverDB: LobeChatDatabase = await getTestDB();

const userId = 'bot-context-bounds-user';
const topicId = 'bot-context-bounds-topic';
const messageModel = new MessageModel(serverDB, userId);

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 12, 4, 0, seconds));

beforeEach(async () => {
  await serverDB.delete(users).where(eq(users.id, userId));
  await serverDB.insert(users).values({ id: userId });
  await serverDB.insert(topics).values({ id: topicId, userId });
});

afterEach(async () => {
  await serverDB.delete(users).where(eq(users.id, userId));
});

describe('MessageModel bot context bounds & atomic receipt writes (PGlite)', () => {
  it('merges concurrent recordDeliveredBotMessageIds calls atomically without losing either receipt', async () => {
    await serverDB.insert(messages).values({
      content: 'Final reply',
      createdAt: at(10),
      id: 'asst-concurrent',
      metadata: { operationId: 'op-concurrent' },
      role: 'assistant',
      topicId,
      userId,
    });

    await Promise.all([
      messageModel.recordDeliveredBotMessageIds({
        assistantMessageId: 'asst-concurrent',
        messageIds: ['om_chunk_1'],
        topicId,
      }),
      messageModel.recordDeliveredBotMessageIds({
        assistantMessageId: 'asst-concurrent',
        messageIds: ['om_chunk_2'],
        topicId,
      }),
      messageModel.recordDeliveredBotMessageIds({
        assistantMessageId: 'asst-concurrent',
        messageIds: ['om_chunk_1', 'om_chunk_3'],
        topicId,
      }),
    ]);

    const row = await messageModel.findById('asst-concurrent');
    const delivered = (row?.metadata as { deliveredPlatformMessageIds?: string[] })
      ?.deliveredPlatformMessageIds;
    expect(delivered?.toSorted()).toEqual(['om_chunk_1', 'om_chunk_2', 'om_chunk_3']);
    // Existing metadata keys are preserved intact
    expect((row?.metadata as { operationId?: string })?.operationId).toBe('op-concurrent');
  });

  it('retains stamped Feishu IDs even after 130 ordinary Web UI messages are inserted into the same topic', async () => {
    await serverDB.insert(messages).values([
      {
        content: 'Feishu user prompt',
        createdAt: at(1),
        id: 'feishu-user-1',
        metadata: {
          botSender: {
            id: 'ou_kai',
            platform: 'feishu',
            platformMessageIds: ['om_feishu_user_1'],
          },
        },
        role: 'user',
        topicId,
        userId,
      },
      {
        content: 'Feishu bot reply',
        createdAt: at(2),
        id: 'feishu-asst-1',
        metadata: {
          deliveredPlatformMessageIds: ['om_feishu_reply_1'],
        },
        role: 'assistant',
        topicId,
        userId,
      },
    ]);

    // Insert 130 ordinary Web UI rows after the stamped Feishu rows (> 120 LIMIT)
    const webUiRows = Array.from({ length: 130 }, (_, index) => ({
      content: `Web UI message ${index}`,
      createdAt: at(10 + index),
      id: `webui-msg-${index}`,
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      topicId,
      userId,
    }));
    await serverDB.insert(messages).values(webUiRows);

    const bounds = await messageModel.findBotTopicContextBounds(topicId);
    expect(bounds.persistedPlatformMessageIds.toSorted()).toEqual([
      'om_feishu_reply_1',
      'om_feishu_user_1',
    ]);
  });

  it('returns only exact stamped IDs with no timestamp cutoff even when an intermediate tool-call assistant row is unstamped', async () => {
    await serverDB.insert(messages).values([
      {
        content: '',
        createdAt: at(200),
        id: 'asst-tool-step',
        role: 'assistant',
        topicId,
        userId,
      },
      {
        content: 'Final answer',
        createdAt: at(210),
        id: 'asst-final',
        metadata: { deliveredPlatformMessageIds: ['om_final'] },
        role: 'assistant',
        topicId,
        userId,
      },
    ]);

    const bounds = await messageModel.findBotTopicContextBounds(topicId);
    expect(bounds).toEqual({ persistedPlatformMessageIds: ['om_final'] });
  });
});
