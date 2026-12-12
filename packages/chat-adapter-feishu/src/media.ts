import type { Attachment, Logger } from 'chat';

import type { LarkApiClient } from './api';
import { flattenLarkMessageContent } from './docLinks';
import type { LarkWireMessage } from './messageProjection';
import type { LarkRawMessage } from './types';

type WarnFn = (message: string, ...args: unknown[]) => void;

type MediaRawMessage = LarkRawMessage | LarkWireMessage;

function resolveMediaSource(raw: MediaRawMessage): {
  deleted: boolean;
  messageId: string;
  messageType?: string;
  rawContent: string;
} {
  const wire = raw as LarkWireMessage;
  return {
    deleted: wire.deleted === true,
    messageId: raw.message_id ?? '',
    messageType: raw.message_type ?? wire.msg_type,
    rawContent: raw.content ?? wire.body?.content ?? '',
  };
}

/**
 * Walk a raw Feishu/Lark message (webhook or REST shape) and produce
 * metadata-only attachments — no downloads. Used by `LarkAdapter.parseMessage`
 * and `parseRawEvent` so the inbound parse path stays cheap: media bytes are
 * downloaded later, on demand, by the server-side `Feishu*Client.extractFiles`.
 */
export function extractMediaMetadata(raw: MediaRawMessage): Attachment[] {
  const { deleted, messageType, rawContent } = resolveMediaSource(raw);
  if (deleted || !messageType || messageType === 'text') return [];

  if (messageType === 'post') {
    return flattenLarkMessageContent(messageType, rawContent).imageKeys.map(
      (imageKey, index) =>
        ({
          fetchMetadata: { imageKey },
          mimeType: 'image/jpeg',
          name: `image-${index + 1}.jpg`,
          type: 'image',
        }) as Attachment,
    );
  }

  let content: Record<string, string>;
  try {
    content = JSON.parse(rawContent);
  } catch {
    return [];
  }

  switch (messageType) {
    case 'image': {
      if (!content.image_key) return [];
      return [{ mimeType: 'image/jpeg', name: 'image.jpg', type: 'image' } as Attachment];
    }
    case 'file': {
      if (!content.file_key) return [];
      return [
        {
          mimeType: 'application/octet-stream',
          name: content.file_name || 'file',
          type: 'file',
        } as Attachment,
      ];
    }
    case 'audio': {
      if (!content.file_key) return [];
      return [{ mimeType: 'audio/ogg', name: 'audio.ogg', type: 'audio' } as Attachment];
    }
    case 'media': {
      if (!content.file_key) return [];
      return [{ mimeType: 'video/mp4', name: 'video.mp4', type: 'video' } as Attachment];
    }
    case 'sticker': {
      if (!content.file_key) return [];
      return [{ mimeType: 'image/png', name: 'sticker.png', type: 'image' } as Attachment];
    }
    default: {
      return [];
    }
  }
}

/**
 * Standalone helper that downloads media for a raw Feishu/Lark message,
 * returning attachments with `buffer` populated. This is the primary
 * download path used by the server-side `Feishu*Client.extractFiles` to
 * materialize media on demand after a chat-sdk Redis round-trip has
 * stripped any in-memory data.
 */
export async function downloadMediaFromRawMessage(
  api: LarkApiClient,
  raw: MediaRawMessage,
  logger?: Pick<Logger, 'warn'>,
): Promise<Attachment[]> {
  const warn: WarnFn = logger?.warn?.bind(logger) ?? (() => {});

  const { deleted, messageId, messageType, rawContent } = resolveMediaSource(raw);
  if (deleted || !messageType || messageType === 'text') return [];

  if (messageType === 'post') {
    const { imageKeys } = flattenLarkMessageContent(messageType, rawContent);
    const attachments: Attachment[] = [];

    for (const [index, imageKey] of imageKeys.entries()) {
      try {
        const buffer = await api.downloadResource(messageId, imageKey, 'image');
        attachments.push({
          buffer,
          mimeType: 'image/jpeg',
          name: `image-${index + 1}.jpg`,
          type: 'image',
        } as Attachment);
      } catch (error) {
        warn('Failed to download post image %s for message %s: %s', imageKey, messageId, error);
      }
    }

    return attachments;
  }

  let content: Record<string, string>;
  try {
    content = JSON.parse(rawContent);
  } catch {
    return [];
  }

  const attachments: Attachment[] = [];

  try {
    switch (messageType) {
      case 'image': {
        const imageKey = content.image_key;
        if (!imageKey) break;
        const buffer = await api.downloadResource(messageId, imageKey, 'image');
        attachments.push({
          buffer,
          mimeType: 'image/jpeg',
          name: 'image.jpg',
          type: 'image',
        } as Attachment);
        break;
      }
      case 'file': {
        const fileKey = content.file_key;
        if (!fileKey) break;
        const buffer = await api.downloadResource(messageId, fileKey, 'file');
        attachments.push({
          buffer,
          mimeType: 'application/octet-stream',
          name: content.file_name || 'file',
          type: 'file',
        } as Attachment);
        break;
      }
      case 'audio': {
        const fileKey = content.file_key;
        if (!fileKey) break;
        const buffer = await api.downloadResource(messageId, fileKey, 'file');
        attachments.push({
          buffer,
          mimeType: 'audio/ogg',
          name: 'audio.ogg',
          type: 'audio',
        } as Attachment);
        break;
      }
      case 'media': {
        // Video: has file_key (video) and image_key (thumbnail)
        const fileKey = content.file_key;
        if (!fileKey) break;
        const buffer = await api.downloadResource(messageId, fileKey, 'file');
        attachments.push({
          buffer,
          mimeType: 'video/mp4',
          name: 'video.mp4',
          type: 'video',
        } as Attachment);
        break;
      }
      case 'sticker': {
        const fileKey = content.file_key;
        if (!fileKey) break;
        const buffer = await api.downloadResource(messageId, fileKey, 'image');
        attachments.push({
          buffer,
          mimeType: 'image/png',
          name: 'sticker.png',
          type: 'image',
        } as Attachment);
        break;
      }
    }
  } catch (error) {
    warn('Failed to download %s media for message %s: %s', messageType, messageId, error);
  }

  return attachments;
}
