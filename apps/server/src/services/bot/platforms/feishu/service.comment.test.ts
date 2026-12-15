import { LarkApiClient } from '@lobechat/chat-adapter-feishu';
import { describe, expect, it, vi } from 'vitest';

import { FeishuMessageService } from './service';

describe('FeishuMessageService — doc-comment thread guards', () => {
  const docThreadId = 'feishu:doc:docx:doxcn123:comment:c_99';

  const makeService = (boundPlatformThreadId?: string) => {
    const api = new LarkApiClient('cli_app', 'sec', 'feishu');
    const spies = {
      addReaction: vi.spyOn(api, 'addReaction'),
      deleteMessage: vi.spyOn(api, 'deleteMessage'),
      editMessage: vi.spyOn(api, 'editMessage'),
      getChatInfo: vi.spyOn(api, 'getChatInfo'),
      listMessages: vi.spyOn(api, 'listMessages'),
      replyMessage: vi.spyOn(api, 'replyMessage'),
      sendMessage: vi.spyOn(api, 'sendMessage'),
    };
    const service = new FeishuMessageService(api, 'feishu', {
      boundPlatformThreadId,
    });
    return { service, spies };
  };

  it('rejects sendMessage, readMessages, getChannelInfo, replyToThread, editMessage, deleteMessage, and reactToMessage on a doc-comment thread without calling IM APIs', async () => {
    const { service, spies } = makeService(docThreadId);

    await expect(service.sendMessage({ channelId: docThreadId, content: 'hi' })).rejects.toThrow(
      /document comment thread/i,
    );
    await expect(service.sendMessage({ channelId: 'doxcn123', content: 'hi' })).rejects.toThrow(
      /document comment thread/i,
    );
    await expect(service.readMessages({ channelId: docThreadId })).rejects.toThrow(
      /document comment thread/i,
    );
    await expect(service.getChannelInfo({ channelId: docThreadId })).rejects.toThrow(
      /document comment thread/i,
    );
    await expect(service.replyToThread({ content: 'hi', threadId: docThreadId })).rejects.toThrow(
      /document comment thread/i,
    );
    await expect(
      service.editMessage({ channelId: docThreadId, content: 'updated', messageId: 'r_1' }),
    ).rejects.toThrow(/document comment thread/i);
    await expect(
      service.deleteMessage({ channelId: docThreadId, messageId: 'r_1' }),
    ).rejects.toThrow(/document comment thread/i);
    await expect(
      service.reactToMessage({ channelId: docThreadId, emoji: '👍', messageId: 'r_1' }),
    ).rejects.toThrow(/document comment thread/i);

    expect(spies.sendMessage).not.toHaveBeenCalled();
    expect(spies.replyMessage).not.toHaveBeenCalled();
    expect(spies.listMessages).not.toHaveBeenCalled();
    expect(spies.getChatInfo).not.toHaveBeenCalled();
    expect(spies.editMessage).not.toHaveBeenCalled();
    expect(spies.deleteMessage).not.toHaveBeenCalled();
    expect(spies.addReaction).not.toHaveBeenCalled();
  });

  it('rejects whole-comment synthetic reply IDs on editMessage, deleteMessage, and reactToMessage even without a bound thread', async () => {
    const { service, spies } = makeService(undefined);
    const wholeId = 'whole:c_new:r_new:ou_alice';

    await expect(
      service.editMessage({ channelId: 'oc_1', content: 'x', messageId: wholeId }),
    ).rejects.toThrow(/document comment thread/i);
    await expect(service.deleteMessage({ channelId: 'oc_1', messageId: wholeId })).rejects.toThrow(
      /document comment thread/i,
    );
    await expect(
      service.reactToMessage({ channelId: 'oc_1', emoji: '👍', messageId: wholeId }),
    ).rejects.toThrow(/document comment thread/i);

    expect(spies.editMessage).not.toHaveBeenCalled();
    expect(spies.deleteMessage).not.toHaveBeenCalled();
    expect(spies.addReaction).not.toHaveBeenCalled();
  });
});
