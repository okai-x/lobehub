import { describe, expect, it, vi } from 'vitest';

import { LarkAdapter } from './adapter';
import { downloadMediaFromRawMessage, extractMediaMetadata } from './media';
import type { LarkRawMessage } from './types';

describe('REST raw media canonicalization & deleted attachment suppression', () => {
  const createAdapter = () =>
    new LarkAdapter({
      appId: 'cli_app',
      appSecret: 'sec',
      platform: 'feishu',
    });

  it('normalizes REST raw payloads so extractMediaMetadata(parsed.raw) and downloadMediaFromRawMessage work', async () => {
    const adapter = createAdapter();
    const restRow = {
      body: { content: JSON.stringify({ image_key: 'img_rest_1' }) },
      chat_id: 'oc_group',
      create_time: '1700000000000',
      message_id: 'om_rest_img',
      msg_type: 'image',
      sender: { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
    };

    const parsed = adapter.parseMessage(restRow, 'feishu:group:oc_group');

    expect(parsed.text).toBe('[image]');
    expect(parsed.attachments).toEqual([
      { mimeType: 'image/jpeg', name: 'image.jpg', type: 'image' },
    ]);
    expect(parsed.raw.message_type).toBe('image');
    expect(parsed.raw.content).toBe(restRow.body.content);
    expect(extractMediaMetadata(parsed.raw)).toEqual([
      { mimeType: 'image/jpeg', name: 'image.jpg', type: 'image' },
    ]);
    // Direct REST row extraction works too
    expect(extractMediaMetadata(restRow)).toEqual([
      { mimeType: 'image/jpeg', name: 'image.jpg', type: 'image' },
    ]);

    const downloadResource = vi.fn().mockResolvedValue(Buffer.from('img-bytes'));
    const downloaded = await downloadMediaFromRawMessage({ downloadResource } as any, parsed.raw);
    expect(downloadResource).toHaveBeenCalledWith('om_rest_img', 'img_rest_1', 'image');
    expect(downloaded).toHaveLength(1);
    expect(downloaded[0]).toMatchObject({ buffer: Buffer.from('img-bytes') });
  });

  it('preserves webhook raw payloads unchanged', () => {
    const adapter = createAdapter();
    const webhookRaw: LarkRawMessage = {
      chat_id: 'oc_group',
      chat_type: 'group',
      content: JSON.stringify({ image_key: 'img_wh_1' }),
      create_time: '1700000000000',
      message_id: 'om_wh_img',
      message_type: 'image',
    };

    const parsed = adapter.parseMessage(webhookRaw, 'feishu:group:oc_group');
    expect(parsed.raw).toBe(webhookRaw);
    expect(extractMediaMetadata(parsed.raw)).toEqual([
      { mimeType: 'image/jpeg', name: 'image.jpg', type: 'image' },
    ]);
  });

  it('suppresses attachments on deleted REST image rows', () => {
    const adapter = createAdapter();
    const deletedRestRow = {
      body: { content: JSON.stringify({ image_key: 'img_deleted' }) },
      chat_id: 'oc_group',
      create_time: '1700000000000',
      deleted: true,
      message_id: 'om_deleted_img',
      msg_type: 'image',
      sender: { id: 'ou_user', id_type: 'open_id', sender_type: 'user' },
    };

    const parsed = adapter.parseMessage(deletedRestRow, 'feishu:group:oc_group');

    expect(parsed.text).toBe('[recalled]');
    expect(parsed.attachments).toEqual([]);
    expect(extractMediaMetadata(parsed.raw)).toEqual([]);
    expect(extractMediaMetadata(deletedRestRow)).toEqual([]);
  });
});
