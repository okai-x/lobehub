import { describe, expect, it, vi } from 'vitest';

import { MessageLookupQueries } from './lookup';

const createMockDb = (rows: any[]) => {
  const limit = vi.fn().mockResolvedValue(rows);
  const orderBy = vi.fn(() => ({ limit }));
  const where = vi.fn(() => ({ orderBy }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn((cols: Record<string, unknown>) => ({ from, selectedCols: cols }));
  return { db: { select } as any, limit, orderBy, select, where };
};

describe('MessageLookupQueries.findBotTopicContextBounds', () => {
  it('uses a narrow SQL projection bounded to 120 stamped rows and returns exact user + assistant platform message IDs without a timestamp cutoff', async () => {
    const { db, limit, select } = createMockDb([
      {
        botSenderMessageId: null,
        botSenderMessageIds: null,
        deliveredMessageIds: ['om_reply_1', 'om_reply_2'],
      },
      {
        botSenderMessageId: 'om_legacy_user',
        botSenderMessageIds: ['om_user_1', 'om_user_2'],
        deliveredMessageIds: null,
      },
    ]);

    const queries = new MessageLookupQueries(db, 'user-1', 'ws-1');
    const result = await queries.findBotTopicContextBounds('topic-1');

    // Narrow SQL projection — full `metadata` column is never selected
    const projectedCols = select.mock.calls[0][0] as Record<string, unknown>;
    expect('metadata' in projectedCols).toBe(false);
    expect(Object.keys(projectedCols).toSorted()).toEqual([
      'botSenderMessageId',
      'botSenderMessageIds',
      'deliveredMessageIds',
    ]);
    expect(limit).toHaveBeenCalledWith(120);

    expect(result).toEqual({
      persistedPlatformMessageIds: [
        'om_reply_1',
        'om_reply_2',
        'om_user_1',
        'om_user_2',
        'om_legacy_user',
      ],
    });
  });
});
